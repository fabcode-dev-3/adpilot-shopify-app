import { generateMetaCopy } from "../../creative/copy-generation";
import { generateCreativeAsset } from "../../creative/asset-generation";
import type { CreativeBriefInput } from "../../creative/brief";
import type { CreativeBriefPayload } from "../payload";
import type { CtaType, CreativeConceptValue, CreativeStyleValue } from "../../creative/concepts";
import type { JobHandler } from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// Generate creative, from the worker. Thin — every decision is in
// `lib/creative/copy-generation.ts` and `lib/creative/asset-generation.ts`,
// both of which take injectable ports and are fixture-tested.
//
// THE TRANSLATION IS THE JUDGEMENT THIS FILE MAKES, and there are two:
//
//   · **A REFUSAL IS NOT A FAILURE.** A brief with no subject, or a run where
//     every variant was blocked for an unsupported claim, is the app working
//     correctly. It returns `ok: false` with a `not_authorized` failure so the
//     queue does not retry it — retrying would call a paid provider again and
//     get the same verdict — and the reason is already recorded on the rows and
//     in the audit log.
//   · **A PROVIDER FAILURE IS RETRYABLE ONLY WHEN THE PROVIDER SAID SO.** A
//     cost-ceiling breach and a refused request are terminal: spending a
//     merchant's allowance twice to be told the same thing is worse than
//     stopping.
// ─────────────────────────────────────────────────────────────────────────────

function briefFrom(
  workspaceId: string,
  payload: CreativeBriefPayload,
): CreativeBriefInput {
  return {
    workspaceId,
    businessName: payload.businessName,
    landingPageUrl: payload.landingPageUrl,
    subject: payload.subject,
    facts: { product: payload.productFacts, policy: payload.policyFacts },
    // A job enqueued before this field existed carries none, and its prompt is
    // then exactly what it would have been.
    offering: payload.offering ?? null,
    // The route validated these against the shared vocabulary before enqueuing,
    // and `briefProblems` re-checks them here — so a value that survived a
    // stale build is refused rather than sent to the model.
    concept: payload.concept as CreativeConceptValue | null,
    style: payload.style as CreativeStyleValue | null,
    callToAction: payload.callToAction as CtaType,
    placement: payload.placement,
    variantCount: payload.variantCount,
    cards: payload.cards,
    productImageUrl: payload.productImageUrl ?? null,
    adCopy: payload.adCopy ?? null,
  };
}

export const creativeGenerateHandler: JobHandler<"creative.generate"> = async (ctx) => {
  const brief = briefFrom(ctx.payload.workspaceId, ctx.payload.brief);
  const common = {
    metaPipelineId: ctx.payload.metaPipelineId,
    target: ctx.payload.target,
  };

  if (ctx.payload.target === "image") {
    const assetId = ctx.payload.assetId ?? "";
    const outcome = await generateCreativeAsset({
      brief,
      metaPipelineId: ctx.payload.metaPipelineId,
      assetId,
      actorUserId: ctx.payload.enqueuedByUserId,
    });

    if (outcome.ok) {
      return {
        ok: true,
        detail: {
          ...common,
          assetId,
          byteSize: outcome.asset?.byteSize ?? null,
          // Reported, not fixed: nothing in this project resizes an image.
          unfilledFraction: outcome.unfilled ?? 0,
          attachedToMeta: false,
        },
      };
    }

    const refusal = outcome.refusal;
    if (refusal?.code === "already_generated") {
      // The work is done and this job asked twice. Success, like the launch
      // handler's `already_launched`.
      return { ok: true, detail: { ...common, assetId, alreadyGenerated: true } };
    }

    if (refusal?.code === "provider" && refusal.retryable) {
      return {
        ok: false,
        failure: { kind: "provider_unavailable" },
        detail: { ...common, assetId, refusal: refusal.code, reason: refusal.failure },
      };
    }

    return {
      ok: false,
      failure:
        refusal?.code === "provider" && refusal.failure === "cost_ceiling"
          ? { kind: "cost_ceiling" }
          : { kind: "not_authorized" },
      detail: {
        ...common,
        assetId,
        refusal: refusal?.code ?? "internal",
        reason: refusal?.code === "provider" ? refusal.failure : undefined,
      },
    };
  }

  const batchId = ctx.payload.batchId ?? "";
  const outcome = await generateMetaCopy({
    brief,
    metaPipelineId: ctx.payload.metaPipelineId,
    batchId,
    actorUserId: ctx.payload.enqueuedByUserId,
  });

  if (outcome.ok) {
    return {
      ok: true,
      detail: {
        ...common,
        batchId,
        proposed: outcome.proposed,
        // Counted here as well as on the rows, so a run where the model was
        // mostly blocked is visible without reading every variant.
        blocked: outcome.blocked,
      },
    };
  }

  const refusal = outcome.refusal;
  if (refusal?.code === "provider" && refusal.retryable) {
    return {
      ok: false,
      failure: { kind: "provider_unavailable" },
      detail: { ...common, batchId, refusal: refusal.code, reason: refusal.failure },
    };
  }

  return {
    ok: false,
    failure:
      refusal?.code === "provider" && refusal.failure === "cost_ceiling"
        ? { kind: "cost_ceiling" }
        : { kind: "not_authorized" },
    detail: {
      ...common,
      batchId,
      refusal: refusal?.code ?? "internal",
      blocked: outcome.blocked,
    },
  };
};
