// Ported from the SaaS `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/creative/generate/route.ts` (Phase 8).
// Changed only where the conversion forces it:
//   · S3/S6: `currentUserId()` + `assertWorkspaceAccess(userId, id)` become
//     `requireWorkspace(request)` as the first statement; the workspace is the session's, `id` is
//     its own `_id` (never a URL segment) and the actor id is the Shopify staff `sub`.
//   · S8: `businessName` is `storeDisplayName(workspace)` and the landing-page fallback is
//     `storeWebsiteUrl(workspace)` (the shop's own name / primary domain).
// Validation, refusals, repos, statuses and messages are the SaaS's unchanged.
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { storeDisplayName, storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { findMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import { createCreativeAsset } from "@/lib/db/repo/creative";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { enqueueWorkspaceJob } from "@/lib/queue/enqueue";
import { isQueueConfigured, RedisNotConfiguredError } from "@/lib/queue/redis";
import { briefProblems, briefFingerprint, DEFAULT_VARIANTS, MIN_VARIANTS, MAX_VARIANTS } from "@/lib/creative/brief";
import { MAX_FACTS, MAX_FACT_LENGTH } from "@/lib/creative/copy-generation";
import {
  META_PLACEMENTS,
  DEFAULT_META_PLACEMENT,
  aspectRatioForPlacement,
} from "@/lib/creative/placements";
import {
  CTA_VALUES,
  CREATIVE_CONCEPT_VALUES,
  CREATIVE_STYLE_VALUES,
} from "@/lib/creative/concepts";
import { isAnthropicConfigured } from "@/lib/ai/anthropic";
import { loadStoreContext } from "@/lib/store/knowledge";
import { buildStoreGrounding } from "@/lib/creative/store-grounding";
import { findMetaAdPlan } from "@/lib/db/repo/meta-ad-plans";
import { adPlanFromRow } from "@/lib/meta-ads/ad-plan";
import { subjectFromRow, subjectGrounding, carouselGrounding } from "@/lib/shopify/ad-subject";
import { findShopifyProductForWorkspace } from "@/lib/db/repo/shopify-products";
import { adFormatFromRow } from "@/lib/meta-ads/ad-format";
import { resolveAnthropicModel } from "@/lib/ai/model";
import { isImageGenerationConfigured, IMAGE_MODEL } from "@/lib/images/replicate";
import { CREATIVE_TARGET_VALUES } from "@/lib/domain/vocabulary";
import { serializeDoc } from "@/lib/db/serialize";
import type { CreativeBriefInput } from "@/lib/creative/brief";

// ─────────────────────────────────────────────────────────────────────────────
// ASK FOR AI CREATIVE. **ENQUEUES; NEVER GENERATES INLINE.**
//
// A generation is tens of seconds and it SPENDS a per-workspace allowance on a
// shared third-party key, so the queue is what gives it the two properties a
// request cannot: an atomic claim (a double-clicked Generate is one job) and a
// durable record that survives the merchant closing the tab.
//
// ── THE BRIEF IS VALIDATED HERE, BEFORE ANYTHING IS SPENT ──
//
// `briefProblems` runs in this route AND again in the job. Not belt-and-braces
// for its own sake: the route's copy is what gives a merchant an immediate,
// specific answer ("there is nothing to write an ad about yet"), and the job's
// is the guarantee, because a payload can be written by anything holding the
// Redis connection.
//
// ── FOR AN IMAGE, THE ROW IS WRITTEN FIRST ──
//
// The `creative_assets` row exists (`queued`) before the job is enqueued, and
// its id IS the job key. So the request is durable before a provider is called,
// a failure has somewhere to record its reason, and a REGENERATE is a new row
// rather than a second job on a taken key.
//
// ── WHAT THIS ROUTE DOES NOT DO ──
//
// It applies nothing. Generation proposes; a human selects. Nothing here
// touches `MetaPipeline`'s copy, nothing selects an image, nothing uploads to
// Meta, and nothing anywhere in Step 6d changes a campaign's status (D1).
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ metaPipelineId: string }> };

const factSchema = z.string().trim().min(1).max(MAX_FACT_LENGTH);

const bodySchema = z.object({
  target: z.enum(CREATIVE_TARGET_VALUES),
  /** What the ad is about. Defaults to the pipeline's own headline. */
  subject: z.string().trim().max(400).optional(),
  productFacts: z.array(factSchema).max(MAX_FACTS).optional(),
  policyFacts: z.array(factSchema).max(MAX_FACTS).optional(),
  concept: z.enum(CREATIVE_CONCEPT_VALUES).nullish(),
  style: z.enum(CREATIVE_STYLE_VALUES).nullish(),
  callToAction: z.enum(CTA_VALUES).optional(),
  placement: z.enum(META_PLACEMENTS.map((p) => p.value) as [string, ...string[]]).optional(),
  variantCount: z.number().int().min(MIN_VARIANTS).max(MAX_VARIANTS).optional(),
});

export async function POST(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const userId = auth.session.staffUserId;
  const { metaPipelineId } = await ctx.params;

  const pipeline = await findMetaPipeline(workspace._id, metaPipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This Meta ad build was not found." }, { status: 404 });
  }

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Check the creative brief and try again.", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  const input = parsed.data;

  // The provider gate, stated rather than discovered at the worker: a missing
  // key is a deployment fact, and enqueuing a job that can only fail would
  // burn a claim and tell the merchant nothing.
  const configured = input.target === "copy" ? isAnthropicConfigured() : isImageGenerationConfigured();
  if (!configured) {
    return NextResponse.json(
      {
        error:
          input.target === "copy"
            ? "AI copy generation is not configured on this deployment. You can still write " +
              "and launch your own ad text."
            : "Image generation is not configured on this deployment. You can still launch " +
              "without a generated image.",
      },
      { status: 503 },
    );
  }

  // ── THE FACTS COME FROM THE CRAWL WHEN THE CALLER SUPPLIES NONE (6g) ────
  //
  // `lib/creative/grounding.ts` blocks any claim that does not trace to a
  // supplied fact, and until now nothing supplied any: a merchant who typed no
  // facts got an empty evidence pool, so every specific thing the model wrote
  // was blocked and the generator worked best for someone willing to retype
  // what the crawler had already read.
  //
  // The merchant's OWN facts still win outright. This fills the pool only when
  // they passed none — it is evidence, not an override, and the grounding check
  // is unchanged and still the gate.
  // The ad's current copy, for the two places this brief falls back to it.
  // Read through the adapter so it is the AD's headline and CTA, not the
  // campaign's frozen legacy ones (Step 6g).
  const adRow = await findMetaAdPlan(workspace._id, metaPipelineId);
  const currentAd = adPlanFromRow(adRow, pipeline);

  const store = await loadStoreContext(workspace._id);
  const grounding = store
    ? buildStoreGrounding({
        niche: store.niche,
        storeName: store.storeName,
        targetAudience: store.targetAudience,
        // §1's permitted use: a hint that decides COPY and never a feature.
        businessKind: workspace.businessKind ?? null,
        seeds: store.seeds,
        products: (store.snapshot?.extractedProducts ?? []).map((product) => ({
          name: product.name,
          price: product.price,
        })),
        // The crawl extracts no policies yet, so this pool is empty and every
        // policy claim stays blocked. D60's rule, working as designed.
        policies: [],
      })
    : null;

  // ── WHAT THE MERCHANT SAID THIS AD IS ABOUT ──────────────────────────────
  //
  // A NAMED SUBJECT BEATS A DERIVED ONE, and it is the reason this field
  // exists: deriving the subject from the crawl's niche works for a business
  // that sells one thing and is a guess for a shop with four hundred products —
  // and the grounding layer then blocks every specific claim, because nothing
  // traces to a particular item. A chosen product contributes ITS OWN facts,
  // read from the merchant's own store, so the checker has something real to
  // trace to.
  //
  // RETURNS NULL WHEN NOTHING WAS CHOSEN, which is what keeps every ad written
  // before this phase byte-identical.
  const subject = subjectFromRow(adRow);

  // ── A CAROUSEL IS EVERY SELECTED PRODUCT, NOT JUST THE FIRST ─────────────
  //
  // The primary text runs above ALL the cards, so it has to be true of the set.
  // The subject is the first card, so grounding on it alone gave the model one
  // product's facts — and anything it wrote about the others traced to nothing:
  // blocked by `checkGrounding`, or true of card one and wrong above the rest.
  //
  // Every product is read with a WORKSPACE-SCOPED lookup, the same one the
  // single-product path uses, so a reference from a stored row is still turned
  // into a row rather than trusted (invariant 3).
  const adFormat = adFormatFromRow(adRow);
  const cardProducts =
    adFormat.cards.length > 0
      ? await Promise.all(
          adFormat.cards.map((card) =>
            findShopifyProductForWorkspace(workspace._id, card.shopifyProductRef),
          ),
        )
      : [];

  const subjectProduct = subject.shopifyProductRef
    ? await findShopifyProductForWorkspace(workspace._id, subject.shopifyProductRef)
    : null;

  // ── ANY SELECTED PRODUCT THAT CANNOT BE READ IS A REFUSAL, NOT A GAP ─────
  //
  // Grounding what CAN be read and silently dropping the rest would write a
  // carousel that is missing a card's worth of evidence — the model then has
  // nothing to write that product's card from but the shop's general niche,
  // which is exactly the generic, unrelated copy this exists to prevent. So
  // every selected product must resolve, not merely one of them, before
  // anything is spent.
  const unresolvedCount = cardProducts.filter((product) => product === null).length;
  if (adFormat.cards.length > 0 && unresolvedCount > 0) {
    return NextResponse.json(
      {
        error:
          unresolvedCount === adFormat.cards.length
            ? "The products chosen for this ad are not in your synced catalogue any more, so " +
              "there is nothing to write from. Sync your store, or choose products again."
            : "One of the products chosen for this ad is not in your synced catalogue any " +
              "more, so this app cannot write a card for it. Sync your store, or remove that " +
              "product, before generating.",
      },
      { status: 409 },
    );
  }

  const chosen =
    adFormat.cards.length > 0
      ? carouselGrounding(cardProducts)
      : subjectGrounding(subject, subjectProduct);

  // ── EACH CARD'S OWN FACTS, KEPT SEPARATE — never merged into a shared pool
  // that a different card's copy could trace a claim to. `subjectGrounding`
  // is the SAME function the single-product path uses, so a product
  // contributes the same facts whichever path reads it.
  const cardBriefs =
    adFormat.cards.length > 0
      ? adFormat.cards
          .map((card, index) => {
            const product = cardProducts[index];
            if (!product) return null;
            const g = subjectGrounding(
              { kind: "shopify_product", shopifyProductRef: product._id, label: null },
              product,
            );
            return {
              shopifyProductRef: card.shopifyProductRef,
              title: product.title,
              facts: g?.productFacts ?? [],
            };
          })
          .filter((card): card is { shopifyProductRef: string; title: string; facts: string[] } =>
            card !== null,
          )
      : undefined;

  const brief: CreativeBriefInput = {
    workspaceId: workspace._id,
    businessName: storeDisplayName(workspace),
    // The pipeline's own landing page, or the Workspace's site. Context for the
    // model only — the LAUNCH re-validates the real URL before it reaches Meta.
    landingPageUrl: pipeline.landingPageUrl ?? storeWebsiteUrl(workspace),
    // The explicit request wins, then the merchant's chosen subject, then the
    // derived one — the order of how much somebody actually said.
    subject: input.subject ?? chosen?.subject ?? grounding?.subject ?? (currentAd.headline || null),
    facts: {
      // A CAROUSEL'S SHARED POOL IS THE STORE'S OWN, NOT EVERY CARD MERGED IN.
      // Each card's own facts already travel with it in `brief.cards`, and
      // grounding the PRIMARY TEXT still reaches every one of them there
      // (`generateMetaCopy` unions the per-card pools for that check) — so
      // duplicating the same sentences into this flat pool would only grow the
      // job payload for a run whose card count can reach ten.
      //
      // The single-subject path is unchanged: the chosen product's facts come
      // first and do not replace the store's, so a claim may trace to either.
      product: input.productFacts?.length
        ? input.productFacts
        : adFormat.cards.length > 0
          ? (grounding?.productFacts ?? [])
          : [...(chosen?.productFacts ?? []), ...(grounding?.productFacts ?? [])],
      policy: input.policyFacts?.length ? input.policyFacts : (grounding?.policyFacts ?? []),
    },
    // ── THE MERCHANT'S OWN CREATIVE INPUTS ────────────────────────────────
    //
    // Stored on the ad and read here, so a generation runs under the angle and
    // the concept a merchant actually chose. Both were already threaded into the
    // brief and both were always null, because the only way to set one was a
    // request body no screen ever sent.
    //
    // An EXPLICIT request still wins — the Studio names its own concept — and a
    // stored null leaves the brief exactly as it was.
    // WHAT THIS BUSINESS OFFERS, as the sentence `buildStoreGrounding` worded
    // from the hint — so the brief carries words, never the business type.
    offering: grounding?.offering ?? null,
    concept: input.concept ?? currentAd.concept ?? null,
    style: input.style ?? currentAd.copyAngle ?? null,
    callToAction: input.callToAction ?? currentAd.callToAction,
    placement: input.placement ?? DEFAULT_META_PLACEMENT,
    variantCount: input.variantCount ?? DEFAULT_VARIANTS,
    cards: cardBriefs,
  };

  // ── the brief gate: nothing is spent, and nothing is enqueued ───────────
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
        target: input.target,
        reason: "brief_invalid",
        kinds: problems.map((p) => p.kind),
      },
    });
    return NextResponse.json(
      { error: problems[0].message, problems: problems.map((p) => p.message) },
      { status: 400 },
    );
  }

  if (!isQueueConfigured()) {
    return NextResponse.json({ error: new RedisNotConfiguredError().message }, { status: 503 });
  }

  const briefPayload = {
    businessName: brief.businessName,
    landingPageUrl: brief.landingPageUrl,
    subject: brief.subject,
    productFacts: [...brief.facts.product],
    policyFacts: [...brief.facts.policy],
    concept: brief.concept,
    style: brief.style,
    callToAction: brief.callToAction,
    placement: brief.placement,
    variantCount: brief.variantCount,
    // Omitted rather than sent as `undefined`, for the same reason as the cards.
    ...(brief.offering ? { offering: brief.offering } : {}),
    // OMITTED ENTIRELY, not sent as `undefined` — `assertJobPayloadSafe` refuses
    // an explicit `undefined` member, and a single-image request carries no cards.
    ...(brief.cards && brief.cards.length > 0 ? { cards: brief.cards } : {}),
  };

  // ── IMAGE: the row first, then the job keyed on it ──────────────────────
  if (input.target === "image") {
    const asset = await createCreativeAsset(workspace._id, {
      metaPipelineId,
      placement: brief.placement,
      aspectRatio: aspectRatioForPlacement(brief.placement),
      concept: brief.concept,
      style: brief.style,
      briefFingerprint: briefFingerprint(brief, "image"),
      model: IMAGE_MODEL,
      requestedByUserId: userId,
    });

    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "creative.generation_requested",
      outcome: "success",
      platform: "meta",
      detail: {
        metaPipelineId,
        target: "image",
        assetId: asset._id,
        placement: brief.placement,
        model: IMAGE_MODEL,
      },
    });

    const enqueued = await enqueueWorkspaceJob("creative.generate", {
      workspaceId: workspace._id,
      jobKey: asset._id,
      enqueuedAt: new Date().toISOString(),
      enqueuedByUserId: userId,
      target: "image",
      metaPipelineId,
      assetId: asset._id,
      batchId: null,
      brief: briefPayload,
    });

    if (!enqueued.enqueued && enqueued.reason !== "duplicate") {
      return NextResponse.json({ error: enqueued.message }, { status: 503 });
    }

    return NextResponse.json(
      {
        queued: true,
        asset: serializeDoc(asset),
        message:
          "Image generation queued. Nothing is attached to your ad until you choose an " +
          "image, and nothing is spending — the ad itself is unchanged.",
      },
      { status: 202 },
    );
  }

  // ── COPY: the batch id is the key; rows are written by the job ──────────
  const batchId = crypto.randomUUID();

  await appendAuditLog({
    workspaceId: workspace._id,
    userId,
    action: "creative.generation_requested",
    outcome: "success",
    platform: "meta",
    detail: {
      metaPipelineId,
      target: "copy",
      batchId,
      variantCount: brief.variantCount,
      model: resolveAnthropicModel(),
      // Countable provenance without storing the prompt.
      briefFingerprint: briefFingerprint(brief, "copy"),
    },
  });

  const enqueued = await enqueueWorkspaceJob("creative.generate", {
    workspaceId: workspace._id,
    jobKey: batchId,
    enqueuedAt: new Date().toISOString(),
    enqueuedByUserId: userId,
    target: "copy",
    metaPipelineId,
    assetId: null,
    batchId,
    brief: briefPayload,
  });

  if (!enqueued.enqueued && enqueued.reason !== "duplicate") {
    return NextResponse.json({ error: enqueued.message }, { status: 503 });
  }

  return NextResponse.json(
    {
      queued: true,
      batchId,
      message:
        "Copy generation queued. Variants are proposals — your ad text does not change " +
        "until you choose one. Anything the app cannot support from the facts you gave " +
        "will be blocked with the reason shown.",
    },
    { status: 202 },
  );
}
