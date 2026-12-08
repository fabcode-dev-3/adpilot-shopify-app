// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/copy/policy-review/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3): the workspace comes from the verified Shopify session
// (`requireWorkspace`, called first inside `guardCopyRoute` / `guardAdGroupCopyRoute`), so the
// route takes the `request` and `params` no longer carries a workspace `id`.
import { NextResponse } from "next/server";
import { guardCopyRoute, providerStatus } from "@/lib/copy/route-helpers";
import { loadCopyContext, loadAdGroupCopyContext } from "@/lib/copy/load-context";
import { findAdCopy, saveAdCopyPolicy, saveAdCopyAssetPolicy } from "@/lib/db/repo/campaign-build";
import { listAdGroupCopy, saveAdGroupCopyPolicy } from "@/lib/db/repo/ad-group-copy";
import { listAdAssets } from "@/lib/db/repo/campaign-structure";
import { reviewAdCopyPolicy } from "@/lib/copy/policy-review";
import { findGroundingDefects } from "@/lib/copy/generate";
import { buildPersistedPolicy, toHistoryEntry } from "@/lib/copy/outcome";
import { adCopyFingerprint, assetPolicyFingerprint } from "@/lib/copy/copy-fingerprint";
import { boundedFanOut, flattenCampaignAssets } from "@/lib/copy/policy-fanout";
import { serializeDoc } from "@/lib/db/serialize";

// ─────────────────────────────────────────────────────────────────────────────
// RE-REVIEW THIS CAMPAIGN'S COPY — the explicit "Run review" button.
//
// A review-only pass over SAVED text. It writes no headlines and no
// descriptions, which is the whole point: a merchant who has edited their copy
// by hand needs to know whether the edit still passes, and must be able to find
// that out without the text changing underneath them.
//
// ── TWO SHAPES, THE SAME REVIEWER ──
//
// GROUP-BASED — one model call per launch-ready ad group, bounded-parallel
// (`boundedFanOut`), each judged against ITS OWN scoped context so
// `message_match` is measured against that group's keywords rather than the
// campaign's. Each verdict is stored on that group's own row with the
// fingerprint of the text it judged. There is NO campaign-level RSA review on
// this path and no fallback to one: a group-based campaign's ads are its
// groups' ads.
//
// LEGACY — exactly what it did before: one call over the campaign's `AdCopy`.
//
// ── THE EXTENSIONS ARE REVIEWED SEPARATELY, IN BOTH SHAPES ──
//
// Sitelinks, callouts and snippets are campaign-wide, so they get ONE call of
// their own and their verdict lands in its own `asset*` namespace. Separate
// because a merchant who edits a sitelink has stale extensions and perfectly
// current ad copy, and one combined verdict would send them re-reading fifteen
// headlines nothing touched.
//
// ── IT REVIEWS WHAT IS SAVED, AND ONLY WHAT IS SAVED ──
//
// Nothing here generates. A group with no saved copy is REPORTED as skipped
// rather than reviewed empty — a verdict about an ad that does not exist is
// not a finding, and the readiness screen already blocks on the missing copy.
// ─────────────────────────────────────────────────────────────────────────────

/** One call per ad group plus one for the assets, four at a time. */
export const maxDuration = 300;

interface GroupOutcome {
  adGroupId: string;
  name: string;
  status: string;
}

export async function POST(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const guard = await guardCopyRoute(request, ctx.params);
  if (!guard.ok) return guard.response;
  const { workspaceId, pipelineId } = guard.ctx;

  const [existing, groupCopyRows, assets] = await Promise.all([
    findAdCopy(workspaceId, pipelineId),
    listAdGroupCopy(workspaceId, pipelineId),
    listAdAssets(workspaceId, pipelineId),
  ]);

  // Derived exactly as `assembleLaunchPlan` and the readiness screen derive it.
  const groupBased = groupCopyRows.length > 0;
  const approved = assets.filter((asset) => asset.approved);

  const reviewedGroups: GroupOutcome[] = [];
  const skipped: string[] = [];
  const failures: string[] = [];

  if (groupBased) {
    // ── ONE CALL PER AD GROUP ────────────────────────────────────────────
    const targets = groupCopyRows.filter(
      (row) => row.headlines.length > 0 && row.descriptions.length > 0,
    );
    for (const row of groupCopyRows) {
      if (!targets.includes(row)) skipped.push(String(row.adGroupId));
    }

    const outcome = await boundedFanOut(targets, async (row) => {
      const adGroupId = String(row.adGroupId);
      // THE GROUP'S OWN CONTEXT, so the reviewer judges this ad against this
      // ad group's keywords and landing page — the same context the drafter
      // was given. Judging it against the campaign's would fail
      // `message_match` for a perfectly targeted ad.
      const loaded = await loadAdGroupCopyContext(workspaceId, pipelineId, adGroupId);
      if (!loaded.ok) {
        failures.push(adGroupId);
        return null;
      }

      const { context, group } = loaded.loaded;
      const headlines = row.headlines;
      const descriptions = row.descriptions;

      const reviewed = await reviewAdCopyPolicy({ workspaceId, headlines, descriptions, context });
      if (!reviewed.ok) {
        // NOTHING IS WRITTEN. "We could not look" must not be stored as a
        // verdict — the group keeps whatever status it already had.
        failures.push(group.name);
        return null;
      }

      const attempt = (row.policyAttempts ?? 0) + 1;
      const policy = buildPersistedPolicy({
        attempt,
        headlines,
        descriptions,
        lineIssues: [],
        // The DETERMINISTIC half runs here too. Without it a re-review could
        // flip copy that generation correctly held for a fabricated claim back
        // to `passed`, because the AI reviewer alone does not reliably catch an
        // upgraded claim — which is exactly what the deterministic checker is
        // for.
        groundingIssues: findGroundingDefects({ headlines, descriptions }, context),
        shortfall: [],
        review: reviewed.value,
      });

      await saveAdGroupCopyPolicy(workspaceId, pipelineId, adGroupId, {
        policyStatus: policy.policyStatus,
        policyIssues: policy.policyIssues,
        policyAttempts: attempt,
        policySummary: policy.policySummary,
        policyQualityRating: policy.policyQualityRating,
        policyQualityReasoning: policy.policyQualityReasoning,
        policyPerformanceChecks: policy.policyPerformanceChecks,
        policyHistory: [
          ...(Array.isArray(row.policyHistory) ? row.policyHistory : []),
          toHistoryEntry(attempt, reviewed.value),
        ],
        policyCheckedAt: new Date(),
        // The text this verdict describes. The review read the SAVED copy, so
        // this matches it — and the next edit is what makes it stop matching.
        reviewFingerprint: adCopyFingerprint(headlines, descriptions),
      });

      return { adGroupId, name: group.name, status: policy.policyStatus };
    });

    for (const result of outcome.results) {
      if (result) reviewedGroups.push(result);
    }
  } else {
    // ── LEGACY: the campaign's own RSA, exactly as before ────────────────
    if (!existing || existing.headlines.length === 0) {
      return NextResponse.json(
        { error: "There is no ad copy saved for this campaign yet, so there is nothing to review." },
        { status: 404 },
      );
    }

    const loaded = await loadCopyContext(workspaceId, pipelineId);
    if (!loaded.ok) {
      return NextResponse.json(
        {
          error:
            "This copy cannot be reviewed yet — a review judges claims against your own site, " +
            "and that evidence is missing.",
          blockers: loaded.blockers,
        },
        { status: 409 },
      );
    }

    const { context } = loaded.loaded;
    const headlines = existing.headlines;
    const descriptions = existing.descriptions;

    const reviewed = await reviewAdCopyPolicy({ workspaceId, headlines, descriptions, context });
    if (!reviewed.ok) {
      return NextResponse.json(
        { error: reviewed.message, retryable: reviewed.retryable },
        { status: providerStatus(reviewed.code) },
      );
    }

    const attempt = (existing.policyAttempts ?? 0) + 1;
    const policy = buildPersistedPolicy({
      attempt,
      headlines,
      descriptions,
      lineIssues: [],
      groundingIssues: findGroundingDefects({ headlines, descriptions }, context),
      shortfall: [],
      review: reviewed.value,
    });

    await saveAdCopyPolicy(workspaceId, pipelineId, {
      policyStatus: policy.policyStatus,
      policyIssues: policy.policyIssues,
      policyAttempts: attempt,
      policySummary: policy.policySummary,
      policyQualityRating: policy.policyQualityRating,
      policyQualityReasoning: policy.policyQualityReasoning,
      policyPerformanceChecks: policy.policyPerformanceChecks,
      policyHistory: [
        ...(Array.isArray(existing.policyHistory) ? existing.policyHistory : []),
        toHistoryEntry(attempt, reviewed.value),
      ],
      policyCheckedAt: new Date(),
    });
  }

  // ── THE CAMPAIGN'S EXTENSIONS, one call, its own verdict ────────────────
  let assetStatus: string | null = null;
  if (approved.length > 0) {
    const flat = flattenCampaignAssets(approved);
    const loaded = await loadCopyContext(workspaceId, pipelineId);
    if (loaded.ok && flat.headlines.length + flat.descriptions.length > 0) {
      const reviewed = await reviewAdCopyPolicy({
        workspaceId,
        headlines: flat.headlines,
        descriptions: flat.descriptions,
        context: loaded.loaded.context,
      });
      if (reviewed.ok) {
        const policy = buildPersistedPolicy({
          attempt: 1,
          headlines: flat.headlines,
          descriptions: flat.descriptions,
          lineIssues: [],
          groundingIssues: findGroundingDefects(flat, loaded.loaded.context),
          shortfall: [],
          review: reviewed.value,
        });
        await saveAdCopyAssetPolicy(workspaceId, pipelineId, {
          assetPolicyStatus: policy.policyStatus,
          assetPolicyIssues: policy.policyIssues,
          assetPolicySummary: policy.policySummary,
          assetPolicyCheckedAt: new Date(),
          assetReviewFingerprint: assetPolicyFingerprint(approved),
        });
        assetStatus = policy.policyStatus;
      } else {
        failures.push("campaign extensions");
      }
    }
  }

  const copy = await findAdCopy(workspaceId, pipelineId);

  return NextResponse.json({
    groupBased,
    copy: copy ? serializeDoc(copy) : null,
    // What was reviewed, what was not, and what could not be — never collapsed
    // into one number. A partial run is a real outcome and the merchant has to
    // be able to tell it from a clean one.
    reviewed: reviewedGroups,
    skipped,
    failed: failures,
    assetPolicyStatus: assetStatus,
  });
}
