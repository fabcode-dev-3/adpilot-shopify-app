// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/review/route.ts` (Phase 7).
// Changed only where the conversion forces it (S3): `auth()` + `assertWorkspaceAccess(userId, id)`
// become `requireWorkspace(request)` as the first statement, `id` is the session's workspace id,
// and `params` no longer carries a workspace `id`. Every read, finding and field is the SaaS's.
import { listGoogleImages } from "@/lib/db/repo/google-images";
import type { LocalImageRole } from "@/lib/google-ads/local-campaign";
import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { findPipeline } from "@/lib/db/repo/pipelines";
import { findGoogleConnection } from "@/lib/db/repo/connections";
import { findCampaignForPipeline } from "@/lib/db/repo/campaigns";
import {
  listKeywords,
  listLaunchableKeywords,
  findAdCopy,
  keywordCounts,
} from "@/lib/db/repo/campaign-build";
import {
  listAdGroupPlan,
  listNegatives,
  listAdAssets,
} from "@/lib/db/repo/campaign-structure";
import { reviewLaunch, summarizeReadiness } from "@/lib/google-ads/launch-readiness";
import { buildLaunchSummary, launchState } from "@/lib/google-ads/launch-summary";
import { evaluateBudgetCheck, budgetCheckBlockers } from "@/lib/keywords/budget-check";
import { groupKeywordsForLaunch } from "@/lib/keywords/ad-group-plan";
import { isSendable } from "@/lib/copy/rsa";
import { listAdGroupCopy } from "@/lib/db/repo/ad-group-copy";
import { reviewFreshness, assetReviewFreshness } from "@/lib/copy/copy-fingerprint";
import { serializeDoc } from "@/lib/db/serialize";
import { findJobRun } from "@/lib/db/repo/job-runs";
import { launchJobKey } from "@/lib/google-ads/launch-retry";
import { workerNotPickingUp } from "@/lib/queue/worker-health";

/** The launch job is looked up under both keys a launch may have used (first run, or a retry after a failure). */
async function launchWorkerStalled(
  workspaceId: string,
  pipelineId: string,
  pipeline: { updatedAt?: Date | null; lastErrorAt?: Date | null },
): Promise<boolean> {
  const keys = new Set([pipelineId, launchJobKey(pipelineId, "launch_failed", pipeline.lastErrorAt)]);
  const rows = await Promise.all([...keys].map((key) => findJobRun(workspaceId, "campaign.launch", key)));
  const claimed = rows.reduce<Date | null>((latest, row) => {
    const at = row?.claimedAt ?? null;
    return at && (!latest || at > latest) ? at : latest;
  }, null);
  return workerNotPickingUp({ enqueuedAt: pipeline.updatedAt, claimedAt: claimed, now: new Date() });
}

// ─────────────────────────────────────────────────────────────────────────────
// THE PRE-LAUNCH REVIEW — everything worth knowing before committing.
//
// ── THIS IS NOT THE LAUNCH GATE, AND THE DISTINCTION IS THE DESIGN ──
//
// `GET /launch` asks GOOGLE whether the batch would be accepted: it costs a
// metered validate-only call and it answers a mechanical question. This asks
// whether a MERCHANT should press the button, and it costs nothing — no Google
// call, no model call, no third party. It is safe to render on page load, which
// is exactly why it is separate.
//
// The reference collapsed the two into one advisory endpoint whose "required"
// checks the launch route did not enforce, while the launch route blocked on
// things the check never mentioned. Two LISTS is the bug; two QUESTIONS is not.
//
// ── NOTHING HERE IS A GOOGLE READ ──
//
// Every figure comes from what this workspace already stored. A review screen
// that spent a merchant's metered allowance every time it rendered would be the
// "no API call on page load" rule broken in the most expensive place.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Whether a `reviewGroups` entry's own copy is complete — same rule
 * `AdGroupCopyWorkspace` already renders its "N of M written" badge from, so
 * the confirm screen and the ad copy step never disagree about which groups
 * are done.
 *
 * `reviewGroups` is a UNION across `pipeline.campaignType` — the shopping/pmax
 * branch carries no `copy` field at all — so this takes the loosest shape
 * that covers both rather than a cast, and reads it defensively.
 */
function groupCopyIsWritten(group: Record<string, unknown>): boolean {
  const copy = group.copy as { headlines?: readonly string[]; descriptions?: readonly string[] } | null | undefined;
  return Boolean(copy && (copy.headlines?.length ?? 0) > 0 && (copy.descriptions?.length ?? 0) > 0);
}

/**
 * Whether a `reviewGroups` entry's stored policy verdict still describes its
 * current copy — `groupCopyFor` already computed this per group with the same
 * `reviewFreshness` the ad copy step's own badges read.
 */
function groupReviewIsCurrent(group: Record<string, unknown>): boolean {
  return group.reviewFreshness === "current";
}

export async function GET(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;
  const { pipelineId } = await ctx.params;

  const pipeline = await findPipeline(id, pipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This campaign build was not found." }, { status: 404 });
  }

  const [connection, campaign, keywords, launchable, copy, groups, negatives, assets, counts, groupCopyRows] =
    await Promise.all([
      findGoogleConnection(id),
      findCampaignForPipeline(id, pipelineId),
      listKeywords(id, pipelineId, 5_000),
      listLaunchableKeywords(id, pipelineId),
      findAdCopy(id, pipelineId),
      listAdGroupPlan(id, pipelineId),
      listNegatives(id, pipelineId),
      listAdAssets(id, pipelineId),
      keywordCounts(id, pipelineId),
      listAdGroupCopy(id, pipelineId),
    ]);

  if (campaign) {
    return NextResponse.json({
      alreadyLaunched: true,
      campaign: serializeDoc(campaign),
      // A stored Campaign row is the ONLY evidence in this system that Google
      // actually created something, so it is what decides the state.
      state: "launched",
      summary: {
        blockers: 0,
        warnings: 0,
        notes: 0,
        headline:
          "This build has already been launched. Launching again would create a second " +
          "campaign spending the same budget.",
      },
      findings: [],
    });
  }

  // The grouping is resolved through the SHARED rule, so the ad groups this
  // review describes are the ad groups the launch will build. Reading the saved
  // plan alone would describe a structure that no longer matches the keywords.
  const grouped = groupKeywordsForLaunch(
    launchable.map((row) => ({ text: row.text, adGroupName: row.adGroupName ?? null })),
  );
  const savedByName = new Map(groups.map((group) => [group.name, group]));

  // ── WHICH COPY MODEL, derived exactly as `assembleLaunchPlan` derives it ──
  //
  // Same expression, same source of truth. A screen that decided this
  // differently from the launch would tell a merchant their campaign is ready
  // and then have the server refuse it — which is the drift this whole phase
  // exists to close.
  const groupBased = pipeline.campaignType === "rsa" && groupCopyRows.length > 0;
  const copyByGroupId = new Map(groupCopyRows.map((row) => [String(row.adGroupId), row]));

  /** This group's own ad, its verdict, and whether that verdict still applies. */
  const groupCopyFor = (name: string) => {
    const saved = savedByName.get(name);
    const own = saved ? copyByGroupId.get(String(saved._id)) : undefined;
    if (!own) return { copy: null };
    return {
      copy: { headlines: own.headlines, descriptions: own.descriptions },
      policyStatus: own.policyStatus,
      reviewFreshness: reviewFreshness(own),
    };
  };

  const reviewGroups =
    pipeline.campaignType === "rsa"
      ? grouped.map(([name, members]) => ({
          name,
          keywordCount: members.length,
          finalUrl: savedByName.get(name)?.finalUrl ?? null,
          ...(groupBased ? groupCopyFor(name) : {}),
        }))
      : pipeline.campaignType === "local" || pipeline.campaignType === "youtube"
        ? // Performance Max: one asset group; YouTube: AutoAds AI builds its one ad
          // group with the ad. Both are checked as their own assets below.
          []
        : pipeline.campaignType === "app"
        ? // The launch builds ONE ad group for an App campaign (assembleLaunchPlan).
          [{ name: "App ad group", keywordCount: 0, finalUrl: null }]
        : groups.map((group) => ({
            name: group.name,
            keywordCount: 0,
            finalUrl: group.finalUrl ?? null,
          }));

  const budgetSettings = {
    objective: pipeline.objective,
    currencyCode: connection?.currencyCode ?? null,
    budgetDailyMicros: pipeline.budgetDailyMicros,
    targetRoas: pipeline.targetRoas ?? null,
    aovMicros: pipeline.aovMicros ?? null,
    targetCplMicros: pipeline.targetCplMicros ?? null,
    bidCapMicros: pipeline.bidCapMicros ?? null,
  };
  const budgetRows = launchable.map((row) => ({
    topOfPageBidHighMicros: row.topOfPageBidHighMicros ?? null,
    avgMonthlySearches: row.avgMonthlySearches ?? null,
    funnelStage: row.funnelStage ?? null,
  }));
  const verdict = evaluateBudgetCheck(budgetSettings, budgetRows);

  // Local store visits: image METADATA only — the review reads no bytes.
  const localImages =
    pipeline.campaignType === "local" || pipeline.campaignType === "youtube"
      ? await listGoogleImages(pipeline.workspaceId, pipeline._id)
      : [];
  const imageMeta = localImages.map((row) => ({
    role: row.role as LocalImageRole,
    data: "",
    contentType: row.contentType,
    width: row.width,
    height: row.height,
    byteSize: row.byteSize,
  }));
  const findings = reviewLaunch({
    campaignType: pipeline.campaignType,
    objective: pipeline.objective,
    adGroups: reviewGroups,
    headlines: copy?.headlines ?? [],
    descriptions: copy?.descriptions ?? [],
    keywordCount: launchable.length,
    // Classified as worth having and held back. Not a problem — worth naming, so
    // a merchant knows the research found more than the campaign is starting with.
    reservedKeywordCount: keywords.filter(
      (row) => !row.isSeed && !row.enabled && row.verdict === "review",
    ).length,
    negativeCount: negatives.length,
    sitelinkCount: assets.filter((a) => a.kind === "sitelink" && a.approved).length,
    calloutCount: assets.filter((a) => a.kind === "callout" && a.approved).length,
    snippetCount: assets.filter((a) => a.kind === "structured_snippet" && a.approved).length,
    unapprovedAssetCount: assets.filter((a) => !a.approved).length,
    locationCodes: [
      ...(pipeline.locationCode != null ? [pipeline.locationCode] : []),
      ...(pipeline.additionalLocationCodes ?? []),
    ],
    languageCodes: pipeline.languageCodes ?? [],
    budgetDailyMicros: pipeline.budgetDailyMicros,
    budgetVerdict: verdict ? { severity: verdict.severity, message: verdict.message } : null,
    budgetBlockers: verdict ? [] : budgetCheckBlockers(budgetSettings, budgetRows),
    // THE COPY'S OWN VERDICT, not the pipeline's. `reviewLaunch`'s messages are
    // about ad copy ("this copy has not been through a policy review"), and the
    // ad copy parity batch is what finally gives that field somewhere real to
    // come from. Falls back to the pipeline's value when no copy exists yet, so
    // a build with nothing written still reads `unknown` rather than throwing.
    policyStatus: copy?.policyStatus ?? pipeline.policyStatus,
    // GROUP-BASED CAMPAIGNS READ THEIR GROUPS, not the line above. The campaign
    // status is left in place for the legacy path and ignored by `reviewLaunch`
    // when `groupBased` is set.
    groupBased,
    // The extensions, judged on their own. Passed only for a group-based
    // campaign, so a legacy build's readiness is unchanged to the letter.
    assetReview: groupBased
      ? {
          status: copy?.assetPolicyStatus ?? "unknown",
          freshness: assetReviewFreshness(
            assets.filter((asset) => asset.approved),
            copy?.assetReviewFingerprint ?? null,
          ),
        }
      : undefined,
    // The account this would be created on. Checked HERE rather than only at
    // the worker, so a missing connection disables the launch button instead of
    // stranding a submitted job.
    merchantCenterId: pipeline.merchantCenterId ?? connection?.merchantCenterId ?? null,
    // The account this would be created on, as two scalars. Checked HERE rather
    // than only at the worker, so a missing connection DISABLES the launch
    // button instead of stranding a submitted job nothing can recover.
    connectionStatus: connection?.status ?? null,
    connectionCustomerId: connection?.customerId ?? null,
    createdPaused: true,
    local:
      pipeline.campaignType === "local"
        ? {
            headlines: copy?.headlines ?? [],
            longHeadlines: copy?.longHeadlines ?? [],
            descriptions: copy?.descriptions ?? [],
            businessName: pipeline.businessName ?? null,
            images: imageMeta,
          }
        : null,
    youtube:
      pipeline.campaignType === "youtube"
        ? {
            headlines: copy?.headlines ?? [],
            longHeadlines: copy?.longHeadlines ?? [],
            descriptions: copy?.descriptions ?? [],
            businessName: pipeline.businessName ?? null,
            videoId: pipeline.youtubeVideoId ?? null,
            images: imageMeta,
          }
        : null,
  });

  const summary = summarizeReadiness(findings);

  return NextResponse.json({
    alreadyLaunched: false,
    // WHAT WILL BE CREATED, from what is already stored. Built here rather than
    // in the browser so the confirmation screen and the launch builder read the
    // same pipeline — a summary assembled client-side could describe a campaign
    // the server is not about to send.
    configuration: buildLaunchSummary({
      name: pipeline.name,
      campaignType: pipeline.campaignType,
      objective: pipeline.objective,
      budgetDailyMicros: pipeline.budgetDailyMicros,
      currencyCode: connection?.currencyCode ?? null,
      locationCode: pipeline.locationCode ?? null,
      additionalLocationCodes: pipeline.additionalLocationCodes ?? [],
      languageCodes: pipeline.languageCodes ?? [],
      adGroups: reviewGroups.map((group) => ({
        name: group.name,
        keywordCount: group.keywordCount,
      })),
      keywordCount: launchable.length,
      headlineCount: copy?.headlines?.length ?? 0,
      descriptionCount: copy?.descriptions?.length ?? 0,
      copySendable: copy ? isSendable(copy) : false,
      // GROUP-BASED CAMPAIGNS DESCRIBE THEMSELVES BY GROUP, not by the legacy
      // `AdCopy` row above — same `groupBased` derivation the readiness check
      // just used, and `reviewGroups` was already computed for it, so this is
      // display over data this route already has rather than a new read.
      adGroupCopy:
        groupBased && pipeline.campaignType === "rsa"
          ? reviewGroups.map((group) => ({ name: group.name, written: groupCopyIsWritten(group) }))
          : undefined,
      // APPROVED ONLY, matching what the launch builder actually sends.
      approvedSitelinks: assets.filter((a) => a.kind === "sitelink" && a.approved).length,
      approvedCallouts: assets.filter((a) => a.kind === "callout" && a.approved).length,
      approvedSnippets: assets.filter((a) => a.kind === "structured_snippet" && a.approved).length,
      unapprovedAssets: assets.filter((a) => !a.approved).length,
      policyStatus: copy?.policyStatus ?? pipeline.policyStatus,
      // THE SAME REPLACEMENT, for the policy row — a group-based campaign's
      // real reviews live on its `AdGroupCopy` rows and its extensions'
      // verdict, not on the legacy `AdCopy.policyStatus` line above. Built
      // from data this route already loaded: no new read.
      adGroupPolicy:
        groupBased && pipeline.campaignType === "rsa"
          ? {
              reviewedCount: reviewGroups.filter(
                (group) => groupCopyIsWritten(group) && groupReviewIsCurrent(group),
              ).length,
              totalCount: reviewGroups.filter((group) => groupCopyIsWritten(group)).length,
              assetStatus:
                assets.filter((a) => a.approved).length > 0
                  ? (copy?.assetPolicyStatus ?? "unknown")
                  : null,
              assetFreshness:
                assets.filter((a) => a.approved).length > 0
                  ? assetReviewFreshness(
                      assets.filter((a) => a.approved),
                      copy?.assetReviewFingerprint ?? null,
                    )
                  : null,
            }
          : undefined,
    }),
    state: launchState({
      hasCampaign: false,
      stage: pipeline.stage,
      blockers: summary.blockers,
      // The server cannot know whether THIS session just pressed the button;
      // only the stage can tell it a launch is already in flight.
      awaitingWorker: false,
    }),
    /** Why a failed launch failed, when one did. Our own classified code. */
    lastErrorCode: pipeline.lastErrorCode ?? null,
    lastErrorMessage: pipeline.lastErrorMessage ?? null,
    // Submitted, still unclaimed after the grace period → no worker is running.
    workerStalled: pipeline.stage === "launch_pending" ? await launchWorkerStalled(id, pipelineId, pipeline) : false,
    summary,
    findings,
    counts,
    // Not a Google verdict. The client asks `GET /launch` for that, explicitly,
    // and that one costs a metered call — so the difference is stated rather
    // than left for a component to assume.
    googleValidated: false,
  });
}
