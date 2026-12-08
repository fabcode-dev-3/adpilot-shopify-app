// Ported from the SaaS `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad-images/generate/route.ts`
// (Phase 8). Changed only where the conversion forces it (S3/S6): it runs `requireWorkspace(request)`
// as the first statement (the verified session token, never a URL id), `params` no longer carries a
// workspace `id`, and audit/provenance user ids are the Shopify staff `sub`. S8: the brief's business
// name and fallback landing page are `storeDisplayName` / `storeWebsiteUrl` (the shop's own, read at
// install; the SaaS Workspace required both). Validation, refusals, repos, enqueue, audit, status
// codes and messages are the SaaS's.
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { storeDisplayName, storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { findMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import { findMetaAdPlan } from "@/lib/db/repo/meta-ad-plans";
import { findShopifyProductForWorkspace } from "@/lib/db/repo/shopify-products";
import { createCreativeAsset } from "@/lib/db/repo/creative";
import { createAdImage, attachAdImageRatio } from "@/lib/db/repo/meta-ad-images";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { enqueueWorkspaceJob } from "@/lib/queue/enqueue";
import { isQueueConfigured, RedisNotConfiguredError } from "@/lib/queue/redis";
import { briefProblems, briefFingerprint, DEFAULT_VARIANTS } from "@/lib/creative/brief";
import { aspectRatioForPlacement } from "@/lib/creative/placements";
import {
  IMAGE_MODEL,
  IMAGE_EDIT_MODEL,
  isConditionableImageUrl,
  isImageGenerationConfigured,
} from "@/lib/images/replicate";
import { loadStoreContext } from "@/lib/store/knowledge";
import { storeGroundingFromContext } from "@/lib/creative/store-grounding";
import { subjectGrounding } from "@/lib/shopify/ad-subject";
import { adPlanFromRow } from "@/lib/meta-ads/ad-plan";
import { AD_IMAGE_SLOTS } from "@/lib/meta-ads/ad-images";
import { adFormatFromRow } from "@/lib/meta-ads/ad-format";
import { assertScopeOfAd } from "@/lib/meta-ads/ad-image-view";
import type { CreativeBriefInput } from "@/lib/creative/brief";

// ─────────────────────────────────────────────────────────────────────────────
// MAKE ONE LOGICAL IMAGE — three shapes, one decision. **ENQUEUES; NEVER
// GENERATES INLINE.**
//
// ── THREE RENDERS, NOT ONE RENDER CUT THREE WAYS ──
//
// D55: this project does no image processing and has no `sharp`. So each ratio
// is asked of the provider AT ITS OWN RATIO — three `creative.generate` jobs on
// the queue this project already has, one per placement, each keyed on its own
// asset id. Nothing is cropped, nothing is letterboxed, and no route sits
// waiting on a provider for minutes: the reference's 300-second generation route
// is exactly the shape D54 and D62 exist to avoid.
//
// A merchant sees ONE card with three tabs, because the three jobs share a
// `MetaAdImage` row and that row is what they approve.
//
// ── THE PICTURE IS GROUNDED IN THE CARD'S OWN PRODUCT ──
//
// One scope, one product, one set of facts read from THAT product's row. A
// carousel generates per card, so card three's picture is never made from card
// one's facts — the thing that would otherwise make a carousel look like ten ads
// for the same item.
//
// ── THE ANGLE AND THE CONCEPT ARE THE AD'S OWN ──
//
// Read from the stored ad, not from this request, so the words and the picture
// are made under the same instruction.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ metaPipelineId: string }> };

const bodySchema = z.object({
  /** The card this picture is for. Null is the ad's own single slot. */
  shopifyProductRef: z.string().trim().min(1).max(200).nullable().optional(),
});

export async function POST(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const userId = auth.session.staffUserId;
  const { metaPipelineId } = await ctx.params;

  const pipeline = await findMetaPipeline(workspace._id, metaPipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This Meta campaign was not found." }, { status: 404 });
  }

  const parsed = bodySchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "Say which product this picture is for." }, { status: 400 });
  }
  const productRef = parsed.data.shopifyProductRef ?? null;

  // ── THE SCOPE MUST BE ONE OF THIS AD'S OWN ──────────────────────────────
  const scope = await assertScopeOfAd(workspace._id, metaPipelineId, productRef);
  if (!scope.ok) {
    return NextResponse.json({ error: scope.message }, { status: 400 });
  }

  if (!isImageGenerationConfigured()) {
    return NextResponse.json(
      {
        error:
          "Image generation is not configured for this deployment, so nothing was " +
          "requested. You can still upload your own picture or use a product photo.",
      },
      { status: 503 },
    );
  }

  const adRow = await findMetaAdPlan(workspace._id, metaPipelineId);
  const ad = adPlanFromRow(adRow, pipeline);

  // ── WHAT THE PICTURE MAY BE ABOUT ───────────────────────────────────────
  //
  // This product's own facts, plus what the crawl established about the shop.
  // Both are the merchant's own material; neither is invented. A scope whose
  // product has left the catalogue has nothing to picture, and is refused rather
  // than generated from the shop's niche alone — which is how a card ends up
  // showing something that is not the product it advertises.
  const product = productRef
    ? await findShopifyProductForWorkspace(workspace._id, productRef)
    : null;

  if (productRef && !product) {
    return NextResponse.json(
      {
        error:
          "That product is no longer in your synced catalogue, so there is nothing to " +
          "picture. Sync your store, or choose its products again on the Ad step.",
      },
      { status: 409 },
    );
  }

  const chosen = product
    ? subjectGrounding(
        { kind: "shopify_product", shopifyProductRef: product._id, label: null },
        product,
      )
    : null;

  const storeContext = await loadStoreContext(workspace._id);
  // The SAME adapter the per-card copy generator uses, so the picture and the
  // words are grounded in one reading of the shop rather than two.
  const store = storeContext ? storeGroundingFromContext(storeContext) : null;

  // ── THE CARD'S OWN PRODUCT PHOTOGRAPH ───────────────────────────────────
  //
  // THE CHOICE FIRST, THE PRODUCT'S FIRST PHOTO SECOND — the same precedence
  // `resolveScopeImage` uses, so the picture is conditioned on the photograph
  // the card actually shows rather than whichever one happened to be first.
  //
  // Its presence is what selects the image-to-image model (the reference's own
  // rule), which is what makes the result show THIS product. Carousel-safe by
  // construction: `product` is this scope's own row, so card three is never
  // conditioned on card one's photograph.
  const cardImageUrl = productRef
    ? (adFormatFromRow(adRow).cards.find((card) => card.shopifyProductRef === productRef)
        ?.imageUrl ?? null)
    : null;
  const productPhoto = isConditionableImageUrl(cardImageUrl)
    ? cardImageUrl
    : (product?.images ?? []).map((image) => image.url).find(isConditionableImageUrl) ?? null;

  const brief: CreativeBriefInput = {
    workspaceId: workspace._id,
    // S8: the shop's name and primary domain come from the Admin API and are optional on the
    // Workspace, so they are read through the shared store-identity helpers (as the launch is).
    businessName: storeDisplayName(workspace),
    landingPageUrl: pipeline.landingPageUrl ?? storeWebsiteUrl(workspace),
    subject: chosen?.subject ?? store?.subject ?? (ad.headline || null),
    facts: {
      // THE PRODUCT'S OWN FACTS FIRST, and the shop's added rather than swapped
      // in — a claim may trace to either, and the checker gets more real
      // evidence rather than a narrower pool.
      product: [...(chosen?.productFacts ?? []), ...(store?.productFacts ?? [])],
      policy: store?.policyFacts ?? [],
    },
    // THE AD'S OWN INPUTS. One instruction for the words and the picture.
    concept: ad.concept,
    style: ad.copyAngle,
    callToAction: ad.callToAction,
    // Overwritten per slot below; the gate only needs a valid one to check.
    placement: AD_IMAGE_SLOTS[0].placement,
    variantCount: DEFAULT_VARIANTS,
    productImageUrl: productPhoto,
    // THE WORDS THIS PICTURE WILL RUN BESIDE. Context only — nothing is drawn.
    adCopy: { primaryText: ad.primaryText, headline: ad.headline },
  };

  // ── THE BRIEF GATE: NOTHING IS SPENT AND NOTHING IS ENQUEUED ────────────
  const problems = briefProblems(brief);
  if (problems.length > 0) {
    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "creative.generation_refused",
      outcome: "refused",
      platform: "meta",
      detail: {
        metaPipelineId,
        target: "image",
        reason: "brief_invalid",
        kinds: problems.map((problem) => problem.kind),
      },
    });
    return NextResponse.json(
      { error: problems[0].message, problems: problems.map((problem) => problem.message) },
      { status: 400 },
    );
  }

  if (!isQueueConfigured()) {
    return NextResponse.json({ error: new RedisNotConfiguredError().message }, { status: 503 });
  }

  // ── THE ROW BEFORE THE JOBS ─────────────────────────────────────────────
  //
  // The logical image exists before anything is spent, so a run that fails
  // halfway leaves a card on screen carrying its own reason — and each ratio's
  // own row carries its own, which is what makes a partial set recoverable one
  // shape at a time rather than all or nothing.
  const adImage = await createAdImage(workspace._id, {
    metaPipelineId,
    shopifyProductRef: productRef,
    source: "generated",
    requestedByUserId: userId,
  });

  const queued: string[] = [];
  for (const slot of AD_IMAGE_SLOTS) {
    const slotBrief: CreativeBriefInput = { ...brief, placement: slot.placement };
    const asset = await createCreativeAsset(workspace._id, {
      metaPipelineId,
      placement: slot.placement,
      aspectRatio: aspectRatioForPlacement(slot.placement),
      concept: slotBrief.concept,
      style: slotBrief.style,
      briefFingerprint: briefFingerprint(slotBrief, "image"),
      model: productPhoto ? IMAGE_EDIT_MODEL : IMAGE_MODEL,
      requestedByUserId: userId,
    });

    await attachAdImageRatio(workspace._id, adImage._id, slot.placement, asset._id);

    const enqueued = await enqueueWorkspaceJob("creative.generate", {
      workspaceId: workspace._id,
      // THE ASSET ID IS THE JOB KEY, unchanged — so a double-pressed Generate is
      // one job per shape and a regenerate is a NEW row rather than a second job
      // on a taken key.
      jobKey: asset._id,
      enqueuedAt: new Date().toISOString(),
      enqueuedByUserId: userId,
      target: "image",
      metaPipelineId,
      assetId: asset._id,
      batchId: null,
      brief: {
        businessName: slotBrief.businessName,
        landingPageUrl: slotBrief.landingPageUrl,
        subject: slotBrief.subject,
        productFacts: [...slotBrief.facts.product],
        policyFacts: [...slotBrief.facts.policy],
        concept: slotBrief.concept,
        style: slotBrief.style,
        callToAction: slotBrief.callToAction,
        placement: slotBrief.placement,
        variantCount: slotBrief.variantCount,
        productImageUrl: slotBrief.productImageUrl ?? null,
        adCopy: slotBrief.adCopy ?? null,
      },
    });

    if (enqueued.enqueued) queued.push(slot.placement);
  }

  await appendAuditLog({
    workspaceId: workspace._id,
    userId,
    action: "creative.generation_requested",
    outcome: "success",
    platform: "meta",
    detail: {
      metaPipelineId,
      target: "image",
      adImageId: adImage._id,
      shopifyProductRef: productRef,
      placements: queued,
      model: productPhoto ? IMAGE_EDIT_MODEL : IMAGE_MODEL,
      conditionedOnProductPhoto: productPhoto !== null,
    },
  });

  if (queued.length === 0) {
    return NextResponse.json(
      {
        error:
          "The picture could not be requested. Nothing has been spent and nothing about " +
          "your ad has changed — try again in a moment.",
        adImageId: adImage._id,
      },
      { status: 503 },
    );
  }

  return NextResponse.json({ adImageId: adImage._id, placements: queued }, { status: 202 });
}
