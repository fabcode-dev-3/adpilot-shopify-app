// Ported from the SaaS `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad/policy-review/route.ts` (Phase 8).
// Changed only where the conversion forces it:
//   · S3/S6: `currentUserId()` + `assertWorkspaceAccess(userId, id)` become
//     `requireWorkspace(request)` as the first statement; the workspace is the session's, `id` is
//     its own `_id` (never a URL segment) and the actor id is the Shopify staff `sub`.
//   · S8: the fallback link is `storeWebsiteUrl(workspace)` and the business name is
//     `storeDisplayName(workspace)` (the shop's own name / primary domain) instead of the editable
//     `workspace.websiteUrl` / `workspace.name`.
// Validation, refusals, repos, statuses and messages are the SaaS's unchanged.
import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { storeDisplayName, storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { findMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import { findMetaAdPlan, saveMetaAdPolicy } from "@/lib/db/repo/meta-ad-plans";
import { findMetaAdSetPlan } from "@/lib/db/repo/meta-ad-set-plans";
import { findSelectedCreativeAsset } from "@/lib/db/repo/creative";
import { metaBuildLock } from "@/lib/db/cascade";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { loadStoreContext } from "@/lib/store/knowledge";
import { callAnthropicJson, parseJsonReply, isAnthropicConfigured } from "@/lib/ai/anthropic";
import { buildStoreGrounding } from "@/lib/creative/store-grounding";
import { metaCreativeFingerprint } from "@/lib/copy/copy-fingerprint";
import {
  reviewMetaCreative,
  summariseFindings,
  type MetaCreativeUnderReview,
} from "@/lib/creative/meta-policy";
import {
  META_REVIEW_MAX_OUTPUT_TOKENS,
  buildMetaReviewPrompt,
  deriveStatus,
  describeVerdict,
  mergeReview,
  parseMetaReviewReply,
  type MetaReviewReply,
} from "@/lib/creative/meta-policy-review";
import { adPlanFromRow, adReviewFromRow, isAdWritten, validateAd } from "@/lib/meta-ads/ad-plan";
import { checkAdMedia, suggestedAspectRatio } from "@/lib/meta-ads/ad-media";
import { suggestFixes } from "@/lib/creative/meta-policy-fix";
import { adSetPlanFromRow } from "@/lib/meta-ads/ad-set-plan";
import { describeCreativeProblem, validateCreative } from "@/lib/meta-ads/ad-creative";

// ─────────────────────────────────────────────────────────────────────────────
// REVIEW THIS AD. **EXPLICIT, AND SEPARATE FROM GENERATION.**
//
// ── WHY THIS IS A ROUTE OF ITS OWN ──
//
// Generation proposes copy. Saving stores a draft. NEITHER is a review, and
// neither writes a verdict — a check that ran as the tail of a generation would
// be judging text the merchant had not yet chosen, and one that ran on save
// would mean every keystroke-and-save produced an "approved" ad. So a review is
// a thing somebody asks for, and `Generate → Edit/Save → Review → Fix →
// Re-check → Ready` is a sequence of deliberate acts.
//
// The same shape the Google side settled on after shipping the other version
// first: generation there persisted its own internal verdict, which made a
// freshly generated ad read `current` with nothing having reviewed the text
// that was actually saved.
//
// ── TWO HALVES, AND ONLY ONE OF THEM GATES ──
//
// `reviewMetaCreative` is deterministic and produces every BLOCKING finding —
// it reuses `checkGrounding` wholesale and adds the shape checks that layer
// does not make. The model is asked afterwards for the judgements a word list
// cannot make, and `mergeReview` forces everything it returns to `warn`.
//
// So a failed, refused or unreadable model call DEGRADES the review rather than
// voiding it: the checks that actually stop a launch all ran, and the status
// says `manual_review` rather than `passed` because "nothing blocking was found"
// and "nothing blocking was found AND a reviewer read it" are different claims.
//
// ── IT NEVER FIXES ANYTHING ──
//
// No writer for the creative is imported here. The only write is the verdict,
// and `saveMetaAdPolicy` deliberately does not upsert — a verdict must not be
// able to create an ad row, because a row holding a review and no creative
// would read as "this ad was checked" about text that does not exist.
//
// ── IT IS A POST, BECAUSE IT SPENDS ──
//
// One metered Anthropic call against this workspace's own rate limit and cost
// ceiling. A GET that spends is what §3.6.5 forbids, and a page load must never
// be able to trigger a review.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ metaPipelineId: string }> };

export async function POST(request: Request, { params }: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const userId = auth.session.staffUserId;
  const id = workspace._id;
  const { metaPipelineId } = await params;

  const pipeline = await findMetaPipeline(id, metaPipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This Meta campaign was not found." }, { status: 404 });
  }

  // A launched ad cannot be changed, so a review of it could not be acted on —
  // and would spend a merchant's allowance to tell them about copy they cannot
  // edit. The verdict already stored is still readable on the screen.
  if ((await metaBuildLock(id, metaPipelineId, pipeline.stage)) === "locked") {
    return NextResponse.json(
      {
        error:
          "This ad has already been created on Meta and can no longer be edited here, so " +
          "a new review could not be acted on.",
      },
      { status: 409 },
    );
  }

  const adRow = await findMetaAdPlan(id, metaPipelineId);
  const plan = adPlanFromRow(adRow, pipeline);

  // ── nothing to review is a refusal, BEFORE anything is spent ────────────
  if (!isAdWritten(plan)) {
    return NextResponse.json(
      {
        error:
          "This ad has no copy yet, so there is nothing to review. Write or generate the " +
          "text first.",
        code: "no_creative",
      },
      { status: 409 },
    );
  }
  if (!adRow) {
    // The creative exists only as the campaign's pre-6g fallback, so there is
    // no row to write a verdict onto. Saving once is what creates it, and
    // upserting here would produce a reviewed ad nobody had saved.
    return NextResponse.json(
      {
        error:
          "Save this ad once before reviewing it, so the review has something to attach to.",
        code: "not_saved",
      },
      { status: 409 },
    );
  }

  const [adSetRow, asset, store] = await Promise.all([
    findMetaAdSetPlan(id, metaPipelineId),
    findSelectedCreativeAsset(id, metaPipelineId),
    loadStoreContext(id),
  ]);

  const adSet = adSetPlanFromRow(adSetRow, pipeline.locationCode);
  const linkUrl = pipeline.landingPageUrl ?? storeWebsiteUrl(workspace);

  const creative: MetaCreativeUnderReview = {
    primaryText: plan.primaryText,
    headline: plan.headline,
    description: plan.description,
    callToAction: plan.callToAction,
    linkUrl,
  };

  // The SAME grounded fact pools the generator writes from (Step 6g), so an ad
  // is reviewed against the evidence it was written against rather than
  // against a second, differently-built set.
  const grounding = store
    ? buildStoreGrounding({
        niche: store.niche,
        storeName: store.storeName,
        targetAudience: store.targetAudience,
        // §1's permitted use: it decides the WORDS of a fact, never a gate.
        businessKind: workspace.businessKind ?? null,
        seeds: store.seeds,
        products: (store.snapshot?.extractedProducts ?? []).map((product) => ({
          name: product.name,
          price: product.price,
        })),
        policies: [],
      })
    : null;

  const media = asset
    ? {
        status: asset.status,
        aspectRatio: asset.aspectRatio ?? null,
        width: asset.width ?? null,
        height: asset.height ?? null,
        contentType: asset.contentType ?? null,
        byteSize: asset.byteSize ?? null,
        metaImageHash: asset.metaImageHash ?? null,
      }
    : null;

  // ── the deterministic half: this is the gate ────────────────────────────
  const sendability = validateCreative({
    primaryText: plan.primaryText,
    headline: plan.headline,
    description: plan.description,
    callToAction: plan.callToAction,
    linkUrl,
    imageHash: media?.metaImageHash ?? undefined,
  });

  const facts = {
    product: grounding?.productFacts ?? [],
    policy: grounding?.policyFacts ?? [],
  };
  const mediaWarnings = checkAdMedia(media, adSet.placements).warnings;

  const deterministic = reviewMetaCreative({
    creative,
    facts,
    sendabilityProblems: sendability.problems.map(describeCreativeProblem),
    mediaWarnings: mediaWarnings.map((warning) => warning.message),
  });

  // ── the model's half: judgement only, and only ever a warning ───────────
  let reply: MetaReviewReply | null = null;
  let reviewerError: string | null = null;

  if (isAnthropicConfigured()) {
    const result = await callAnthropicJson(
      {
        workspaceId: id,
        subject: "ad",
        maxOutputTokens: META_REVIEW_MAX_OUTPUT_TOKENS,
      },
      buildMetaReviewPrompt({
        creative,
        businessSummary: grounding
          ? `${store?.storeName ?? storeDisplayName(workspace)}: ${store?.niche ?? ""}`.trim()
          : `${storeDisplayName(workspace)}. AutoAds AI has not read this business's website, so nothing is known about it beyond its name.`,
        productFacts: grounding?.productFacts ?? [],
        policyFacts: grounding?.policyFacts ?? [],
        objective: pipeline.objective,
      }),
      (text) => parseMetaReviewReply(parseJsonReply(text)),
    );

    if (result.ok) reply = result.value;
    // THE FAILURE IS REPORTED, NOT SWALLOWED, and it does not void the review:
    // the deterministic half is complete on its own and is the half that gates.
    else reviewerError = result.message;
  } else {
    reviewerError =
      "AI review is not configured on this deployment, so only the automatic checks ran.";
  }

  const verdict = reply ? mergeReview(deterministic, reply) : summariseFindings(deterministic);
  const status = deriveStatus(verdict, reply !== null);
  const summary = describeVerdict(verdict, reply);

  // ── what to do about each finding, grounded in THIS ad and THIS store ────
  //
  // Adds a suggestion to every finding and a replacement only where one was
  // verified to clear it. Changes no severity and no count — `verdict` above is
  // the verdict, and `status` was derived from it before this ran.
  const findings = suggestFixes(verdict.findings, {
    creative,
    facts,
    storeName: store?.storeName ?? null,
    mediaWarnings,
    suggestedRatio: suggestedAspectRatio(adSet.placements),
  });

  const saved = await saveMetaAdPolicy(id, metaPipelineId, {
    status,
    summary,
    findings,
    // THE FINGERPRINT OF WHAT THE REVIEWER SAW, which is what makes a later
    // edit self-invalidating. Computed from the plan this review actually read,
    // never from whatever is in the database by the time this write lands.
    reviewFingerprint: metaCreativeFingerprint(plan),
    checkedAt: new Date(),
  });

  if (!saved) {
    return NextResponse.json(
      { error: "This ad was removed while it was being reviewed, so nothing was stored." },
      { status: 409 },
    );
  }

  // §3.6.4 asks for authorization events and mutating platform operations; a
  // review is neither. It IS worth one line, because it spends a merchant's
  // allowance and produces a verdict they will act on.
  await appendAuditLog({
    workspaceId: id,
    userId,
    action: "creative.reviewed",
    outcome: "success",
    platform: "meta",
    detail: {
      metaPipelineId,
      status,
      blocking: verdict.blockingCount,
      warnings: verdict.warningCount,
      reviewerRan: reply !== null,
    },
  });

  const view = adReviewFromRow(saved);
  const full = validateAd({ plan, linkUrl, media, placements: adSet.placements });

  return NextResponse.json({
    review: {
      ...view,
      checkedAt: view.checkedAt ? view.checkedAt.toISOString() : null,
    },
    byField: verdict.byField,
    blockingCount: verdict.blockingCount,
    warningCount: verdict.warningCount,
    /** Null when the written review ran. A sentence when it could not. */
    reviewerError,
    /** The ad's own sendability, unchanged by the review. */
    sendable: full.problems.length === 0,
  });
}
