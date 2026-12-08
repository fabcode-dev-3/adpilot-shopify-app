// Ported from the SaaS `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/creative/variants/route.ts` (Phase 8).
// Changed only where the conversion forces it:
//   · S3/S6: `currentUserId()` + `assertWorkspaceAccess(userId, id)` become
//     `requireWorkspace(request)` as the first statement; the workspace is the session's, `id` is
//     its own `_id` (never a URL segment) and the actor id is the Shopify staff `sub`.
//   · S8: the link the text is validated against falls back to `storeWebsiteUrl(workspace)`.
//   · S6: a variant decision records the staff `sub`, or "" when the session carries none
//     (the repo requires a string; Phase 7 routes do the same).
// Validation, refusals, repos, statuses and messages are the SaaS's unchanged.
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { findMetaPipeline, setMetaCreative, advanceMetaPipelineStage } from "@/lib/db/repo/meta-pipelines";
import { findJobRun } from "@/lib/db/repo/job-runs";
import { describeGenerationStatus } from "@/lib/creative/generation-status";
import {
  findLatestVariantBatchId,
  listCreativeVariantsForBatch,
} from "@/lib/db/repo/creative";
import { findMetaAdPlan, setMetaAdCarouselCreative } from "@/lib/db/repo/meta-ad-plans";
import { adPlanFromRow } from "@/lib/meta-ads/ad-plan";
import { adFormatFromRow, validateAdFormat } from "@/lib/meta-ads/ad-format";
import {
  findCreativeVariant,
  decideCreativeVariant,
  unselectOtherVariants,
} from "@/lib/db/repo/creative";
import { appendAuditLog } from "@/lib/db/repo/audit";
import {
  validateCreative,
  describeCreativeProblem,
  collapseWhitespace,
  charLength,
  MAX_PRIMARY_TEXT_CHARS,
} from "@/lib/meta-ads/ad-creative";
import { serializeDocs, serializeDoc } from "@/lib/db/serialize";

// ─────────────────────────────────────────────────────────────────────────────
// GENERATED COPY VARIANTS: read them, or choose one.
//
// GET MAKES NO PROVIDER CALL. §3.6.5: "GET never spending money; no API call on
// page load." Everything here is already stored, including the reason each
// blocked variant was refused — so opening the screen costs nothing and cannot
// be throttled by another workspace's activity.
//
// ── CHOOSING ONE IS THE ONLY THING THAT CHANGES THE AD ──
//
// Generation proposes; this is where a human decides. The chosen text is
// written to `MetaPipeline` through the SAME `setMetaCreative` the merchant's
// own editor uses — one implementation, so the text on the pipeline is always
// the text that will be sent, whoever wrote it, and the launch has exactly one
// place to read it from.
//
// ── A BLOCKED VARIANT CANNOT BE SELECTED, AND THE GATE IS NOT IN THE UI ──
//
// `decideCreativeVariant` will not move a `blocked` row, and this route
// re-validates the text with `validateCreative` before writing it. Both,
// deliberately: the deterministic refusal is the app's, and a UI bug — or a
// direct POST — must not be able to route around it.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ metaPipelineId: string }> };

const selectSchema = z.object({
  variantId: z.string().trim().min(1).max(100),
  decision: z.enum(["selected", "rejected"]).optional(),
});

export async function GET(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const { metaPipelineId } = await ctx.params;

  const pipeline = await findMetaPipeline(workspace._id, metaPipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This Meta ad build was not found." }, { status: 404 });
  }

  const url = new URL(request.url);
  const requestedBatchId = url.searchParams.get("batchId");

  // ── ONE BATCH, NOT EVERY BATCH EVER ─────────────────────────────────────
  //
  // This used to list every variant for the pipeline, so each regeneration
  // added three more to the same screen: 3 → 6 → 9 → 12, and a merchant was
  // asked to choose one of a dozen — most from briefs they had already
  // rejected. A generation offers THREE, and three is what is shown.
  //
  // The client's batch id wins when it has one (it is tracking the run it just
  // started); otherwise the newest batch is the one a merchant last asked for.
  // Older batches are not deleted — they are the record of what was proposed
  // and why, and `blocked` rows in them carry their reason (D60).
  const batchId =
    requestedBatchId && requestedBatchId.length > 0
      ? requestedBatchId
      : await findLatestVariantBatchId(workspace._id, metaPipelineId);

  const variants = batchId
    ? await listCreativeVariantsForBatch(workspace._id, metaPipelineId, batchId)
    : [];

  const counts = {
    proposed: variants.filter((v) => v.status === "proposed").length,
    blocked: variants.filter((v) => v.status === "blocked").length,
    selected: variants.filter((v) => v.status === "selected").length,
  };

  // ── WHAT HAPPENED TO THE RUN, not just what it produced ─────────────────
  //
  // This endpoint used to return the rows and nothing else, so an empty list
  // meant "queued", "nothing is consuming the queue", "it failed" and "nothing
  // was ever asked for" — all with the same bytes. The screen could only say
  // "refresh in a moment", forever.
  //
  // For a copy generation the job key IS the batch id, so the claim row is
  // addressable. NO ROW IS ITSELF AN ANSWER: a job nothing has claimed leaves
  // none, which is exactly what a deployment with no running worker looks like.
  //
  // The batch id comes from the client because `JobRun` carries no pipeline
  // link — it is what the enqueue returned, so the caller already has it. With
  // none, the status is derived from the rows alone, which is the honest
  // answer for a page that is not tracking a run.
  const enqueuedAtRaw = url.searchParams.get("enqueuedAt");
  const enqueuedAt = enqueuedAtRaw ? new Date(enqueuedAtRaw) : null;

  // The RUN is looked up by the batch the client asked about — a job it has not
  // enqueued has no claim row to read, and the newest stored batch is one that
  // already finished.
  const run = requestedBatchId
    ? await findJobRun(workspace._id, "creative.generate", requestedBatchId)
    : null;

  const generation = describeGenerationStatus({
    run,
    counts,
    enqueuedAt: enqueuedAt && !Number.isNaN(enqueuedAt.getTime()) ? enqueuedAt : null,
    now: new Date(),
  });

  return NextResponse.json({
    /** Exactly one batch's variants — what a merchant is choosing between. */
    variants: serializeDocs(variants),
    /** Which batch these are, so a regenerate can tell them apart. */
    batchId,
    counts,
    generation,
    note:
      "Blocked variants are kept with the reason against each one. They were refused by " +
      "this app, not by Meta — a claim it could not trace to a fact you supplied.",
  });
}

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

  const parsed = selectSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Name the variant to use." }, { status: 400 });
  }
  const decision = parsed.data.decision ?? "selected";

  const variant = await findCreativeVariant(workspace._id, parsed.data.variantId);
  // `{ _id, workspaceId }` is not enough on its own here: a variant belonging
  // to ANOTHER pipeline in the same Workspace must not be applied to this one.
  if (!variant || variant.metaPipelineId !== metaPipelineId) {
    return NextResponse.json({ error: "That variant was not found." }, { status: 404 });
  }

  if (variant.status === "blocked") {
    return NextResponse.json(
      {
        error:
          "This variant was blocked because it makes a claim this app cannot support from " +
          "the facts you gave it. Add the missing facts and generate again, or write the " +
          "line yourself.",
        problems: [
          ...(variant.sendabilityProblems ?? []),
          ...(variant.issues ?? []).map((issue) => issue.message),
        ],
      },
      { status: 409 },
    );
  }

  if (decision === "rejected") {
    const rejected = await decideCreativeVariant(workspace._id, variant._id, "rejected", userId ?? "");
    return NextResponse.json({
      variant: rejected ? serializeDoc(rejected) : null,
      message: "Variant dismissed. Your ad text is unchanged.",
    });
  }

  // THE CTA IS THE AD'S (Step 6g), not the campaign's. Selecting a variant
  // replaces the WORDS and must keep the call to action the merchant chose —
  // reading it from the campaign's frozen legacy field would silently reset it
  // to `LEARN_MORE` for anyone who had changed it on the Ad screen.
  const adRow = await findMetaAdPlan(workspace._id, metaPipelineId);
  const currentAd = adPlanFromRow(adRow, pipeline);
  const adFormat = adFormatFromRow(adRow);

  // ─────────────────────────────────────────────────────────────────────────
  // A CAROUSEL VARIANT IS APPLIED CARD BY CARD, ATOMICALLY, NEVER PARTIALLY.
  //
  // The flat single-image path below writes the ad-level headline/description
  // Meta never reads on a carousel, so it cannot be reused here. This branch
  // never touches product selection, order, the chosen picture, or a card's
  // Shopify URL — those come from the stored ad row untouched; the only thing
  // this may change is the shared primary text and each card's own words.
  // ─────────────────────────────────────────────────────────────────────────
  if (adFormat.format === "carousel") {
    if (!variant.cards || variant.cards.length === 0) {
      return NextResponse.json(
        {
          error:
            "This suggestion has no carousel cards, so it cannot be applied to a carousel " +
            "ad. Generate again.",
        },
        { status: 409 },
      );
    }

    // THE PRODUCT SET MUST MATCH EXACTLY — not a subset, not a superset. A
    // partial match would mean applying copy for a product no longer on this
    // ad, or leaving a current card with nothing the suggestion wrote for it,
    // which is exactly the "partially applied" outcome this refuses rather
    // than attempts.
    const variantRefs = new Set(variant.cards.map((card) => card.shopifyProductRef));
    const currentRefs = new Set(adFormat.cards.map((card) => card.shopifyProductRef));
    const sameSet =
      variantRefs.size === currentRefs.size &&
      [...currentRefs].every((ref) => variantRefs.has(ref));
    if (!sameSet) {
      return NextResponse.json(
        {
          error:
            "The products on this ad have changed since this suggestion was generated, so " +
            "it cannot be safely applied. Generate again.",
        },
        { status: 409 },
      );
    }

    // NEW COPY, THE AD'S OWN ORDER, PRODUCT REFERENCE AND PICTURE. The
    // suggestion supplies only a headline and a description per ref — never a
    // position, an image, or which product a card is for.
    const variantByRef = new Map(variant.cards.map((card) => [card.shopifyProductRef, card]));
    const nextCards = adFormat.cards.map((card) => {
      const proposed = variantByRef.get(card.shopifyProductRef)!;
      return {
        shopifyProductRef: card.shopifyProductRef,
        headline: proposed.headline,
        description: proposed.description,
        imageUrl: card.imageUrl,
      };
    });

    // ── RE-ENFORCED BEFORE IT IS WRITTEN, NOT TRUSTED FROM THE STORED ROW ──
    // Meta's 45/18-character card limits, through the SAME `validateAdFormat`
    // the ad's own save and the launch use — one implementation, so a
    // suggestion and a hand-typed card are held to the same rule.
    const cardProblems = validateAdFormat({ format: "carousel", cards: nextCards });
    const primaryText = collapseWhitespace(variant.primaryText);
    const primaryProblems: string[] = [];
    if (primaryText.length === 0) {
      primaryProblems.push("Primary text is blank.");
    } else if (charLength(primaryText) > MAX_PRIMARY_TEXT_CHARS) {
      primaryProblems.push(
        `Primary text is ${charLength(primaryText)} characters, which is beyond what this ` +
          `app will send (${MAX_PRIMARY_TEXT_CHARS}).`,
      );
    }
    const problems = [...primaryProblems, ...cardProblems.map((problem) => problem.message)];
    if (problems.length > 0) {
      return NextResponse.json(
        { error: "Meta would refuse this ad text, so it was not applied.", problems },
        { status: 409 },
      );
    }

    // ── ONE ATOMIC WRITE: the shared text and every card, together ─────────
    const updated = await setMetaAdCarouselCreative(workspace._id, metaPipelineId, {
      primaryText: variant.primaryText,
      cards: nextCards,
    });
    await advanceMetaPipelineStage(workspace._id, metaPipelineId, "creative_ready");

    const selected = await decideCreativeVariant(workspace._id, variant._id, "selected", userId ?? "");
    await unselectOtherVariants(workspace._id, metaPipelineId, variant._id);

    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "creative.variant_selected",
      outcome: "success",
      platform: "meta",
      detail: {
        metaPipelineId,
        variantId: variant._id,
        batchId: variant.batchId,
        model: variant.model,
        briefFingerprint: variant.briefFingerprint,
        format: "carousel",
        cardCount: nextCards.length,
      },
    });

    return NextResponse.json({
      pipeline: updated ? serializeDoc(updated) : null,
      variant: selected ? serializeDoc(selected) : null,
      warnings: [],
      message:
        "This ad now uses the chosen text, on every card. It is still PAUSED and nothing " +
        "is spending — launching is a separate step.",
    });
  }

  // ── re-validated before it is written, not trusted from the row ─────────
  const check = validateCreative({
    primaryText: variant.primaryText,
    headline: variant.headline,
    description: variant.description,
    callToAction: currentAd.callToAction,
    linkUrl: pipeline.landingPageUrl ?? storeWebsiteUrl(workspace),
    // The image is a separate decision; its absence must not block a text
    // selection, and `validateCreative` treats it as a warning anyway.
    imageHash: "not-checked-here",
  });

  if (check.problems.length > 0) {
    return NextResponse.json(
      {
        error: "Meta would refuse this ad text, so it was not applied.",
        problems: check.problems.map(describeCreativeProblem),
      },
      { status: 409 },
    );
  }

  const updated = await setMetaCreative(workspace._id, metaPipelineId, {
    primaryText: variant.primaryText,
    headline: variant.headline,
    description: variant.description,
    callToAction: currentAd.callToAction,
  });
  await advanceMetaPipelineStage(workspace._id, metaPipelineId, "creative_ready");

  const selected = await decideCreativeVariant(workspace._id, variant._id, "selected", userId ?? "");
  await unselectOtherVariants(workspace._id, metaPipelineId, variant._id);

  await appendAuditLog({
    workspaceId: workspace._id,
    userId,
    action: "creative.variant_selected",
    outcome: "success",
    platform: "meta",
    detail: {
      metaPipelineId,
      variantId: variant._id,
      batchId: variant.batchId,
      model: variant.model,
      briefFingerprint: variant.briefFingerprint,
    },
  });

  return NextResponse.json({
    pipeline: updated ? serializeDoc(updated) : null,
    variant: selected ? serializeDoc(selected) : null,
    // Warnings are returned on success, never hidden.
    warnings: check.warnings.map((warning) => warning.message),
    message:
      "This ad now uses the chosen text. It is still PAUSED and nothing is spending — " +
      "launching is a separate step.",
  });
}
