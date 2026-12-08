import { buildImagePrompt, briefProblems, type CreativeBriefInput } from "./brief";
import { aspectRatioForPlacement, ratioValue, unfilledFraction, findPlacement } from "./placements";
import { generateImage, IMAGE_MODEL } from "../images/replicate";
import { putCreativeAsset } from "./asset-storage";
import { markAssetReady, markAssetFailed, findCreativeAsset } from "../db/repo/creative";
import { appendAuditLog } from "../db/repo/audit";
import type { AiFailure } from "../ai/anthropic";
import type { CreativeAssetAttrs } from "../db/models";

// ─────────────────────────────────────────────────────────────────────────────
// GENERATE ONE IMAGE, STORE IT, RECORD IT. In that order, and no other.
//
// ── THE ORDER IS THE WHOLE DESIGN ──
//
//   1. The row already exists (`queued`) — the route wrote it, and its id is
//      this job's key. So the request is durable before anything is spent.
//   2. Generate. Metered per workspace by `lib/images/replicate.ts`.
//   3. STORE THE BYTES, then mark the row `ready`. Never the other way round: a
//      row claiming `ready` with a key that holds nothing is a broken image in
//      a merchant's ad; a stored object with a still-`queued` row is a few
//      kilobytes the cascade will delete anyway.
//   4. On failure, the row becomes `failed` with a CLASSIFIED code. A merchant
//      who was charged an operation always has a reason to read.
//
// ── WHAT IS NOT DONE, DELIBERATELY ──
//
// **Nothing is uploaded to Meta here.** Attaching an image to a merchant's ad
// account is a mutation of that account, so it happens on an explicit user
// action (the select route), not as the tail of a generation job. And nothing
// is selected automatically: a freshly generated image is an option, not a
// decision.
//
// **Nothing is resized, cropped or padded.** There is no `sharp` in this
// project. If the model returns a shape that does not exactly fill the chosen
// placement, that is REPORTED (`unfilledFraction`) rather than silently fixed —
// the reference's own crop tolerance exists because a cover-crop sliced a
// "Shop Now" button in half, and reporting a mismatch we cannot fix is the
// honest version of that.
// ─────────────────────────────────────────────────────────────────────────────

export interface AssetGenerationRequest {
  brief: CreativeBriefInput;
  metaPipelineId: string;
  /** The `creative_assets` row written by the route. Also the job key. */
  assetId: string;
  actorUserId: string | null;
}

export interface AssetGenerationPorts {
  findAsset: typeof findCreativeAsset;
  generate: typeof generateImage;
  store: typeof putCreativeAsset;
  markReady: typeof markAssetReady;
  markFailed: typeof markAssetFailed;
  appendAudit: typeof appendAuditLog;
}

export function defaultAssetGenerationPorts(): AssetGenerationPorts {
  return {
    findAsset: findCreativeAsset,
    generate: generateImage,
    store: putCreativeAsset,
    markReady: markAssetReady,
    markFailed: markAssetFailed,
    appendAudit: appendAuditLog,
  };
}

export type AssetGenerationRefusal =
  | { code: "asset_missing"; message: string }
  | { code: "already_generated"; message: string }
  | { code: "brief_invalid"; message: string; problems: string[] }
  | { code: "provider"; message: string; failure: AiFailure["code"]; retryable: boolean }
  | { code: "storage"; message: string };

export interface AssetGenerationOutcome {
  ok: boolean;
  asset?: CreativeAssetAttrs;
  /** Share of the placement's frame the generated shape does not fill. */
  unfilled?: number;
  refusal?: AssetGenerationRefusal;
}

export async function generateCreativeAsset(
  request: AssetGenerationRequest,
  ports: AssetGenerationPorts = defaultAssetGenerationPorts(),
): Promise<AssetGenerationOutcome> {
  const { brief } = request;

  const existing = await ports.findAsset(brief.workspaceId, request.assetId);
  if (!existing) {
    return {
      ok: false,
      refusal: {
        code: "asset_missing",
        message: "This image request no longer exists, so nothing was generated.",
      },
    };
  }

  // IDEMPOTENT BY STATE, not only by job id. A retry after the bytes were
  // stored must not pay for a second generation — and must not overwrite an
  // image the merchant may already have attached to Meta.
  if (existing.status !== "queued") {
    return {
      ok: false,
      asset: existing,
      refusal: {
        code: "already_generated",
        message: "This image has already been generated. Nothing was charged again.",
      },
    };
  }

  const problems = briefProblems(brief);
  if (problems.length > 0) {
    await ports.markFailed(brief.workspaceId, request.assetId, "generation_failed");
    await ports.appendAudit({
      workspaceId: brief.workspaceId,
      userId: request.actorUserId,
      action: "creative.generation_refused",
      outcome: "refused",
      platform: "meta",
      detail: {
        metaPipelineId: request.metaPipelineId,
        assetId: request.assetId,
        target: "image",
        reason: "brief_invalid",
        kinds: problems.map((p) => p.kind),
      },
    });
    return {
      ok: false,
      refusal: {
        code: "brief_invalid",
        message: problems[0].message,
        problems: problems.map((p) => p.message),
      },
    };
  }

  const aspectRatio = aspectRatioForPlacement(brief.placement);

  const generated = await ports.generate({
    workspaceId: brief.workspaceId,
    prompt: buildImagePrompt(brief),
    aspectRatio,
    // THE CARD'S OWN PHOTOGRAPH, when it has one. Its presence is what picks
    // the image-to-image model, so a generated picture shows the merchant's
    // real product rather than an invented one.
    productImageUrl: brief.productImageUrl ?? null,
  });

  if (!generated.ok) {
    await ports.markFailed(brief.workspaceId, request.assetId, "generation_failed");
    await ports.appendAudit({
      workspaceId: brief.workspaceId,
      userId: request.actorUserId,
      action: "creative.generation_refused",
      outcome: generated.code === "cost_ceiling" ? "refused" : "failure",
      platform: "meta",
      detail: {
        metaPipelineId: request.metaPipelineId,
        assetId: request.assetId,
        target: "image",
        reason: generated.code,
      },
    });
    return {
      ok: false,
      refusal: {
        code: "provider",
        message: generated.message,
        failure: generated.code,
        retryable: generated.retryable,
      },
    };
  }

  // ── store the bytes BEFORE the row claims they exist ────────────────────
  let stored: { key: string; byteSize: number };
  try {
    stored = await ports.store({
      workspaceId: brief.workspaceId,
      assetId: request.assetId,
      bytes: generated.value.bytes,
      contentType: generated.value.contentType,
    });
  } catch {
    // The generation was already paid for and counted; say so rather than
    // implying nothing happened.
    await ports.markFailed(brief.workspaceId, request.assetId, "generation_failed");
    return {
      ok: false,
      refusal: {
        code: "storage",
        message:
          "The image was generated but could not be stored, so it was lost. The generation " +
          "has already been counted against this workspace's usage. Try again.",
      },
    };
  }

  const asset = await ports.markReady(brief.workspaceId, request.assetId, {
    s3Key: stored.key,
    contentType: generated.value.contentType,
    byteSize: stored.byteSize,
  });

  const placement = findPlacement(brief.placement);
  const unfilled = placement
    ? unfilledFraction(ratioValue(aspectRatio), placement.width, placement.height)
    : 0;

  await ports.appendAudit({
    workspaceId: brief.workspaceId,
    userId: request.actorUserId,
    action: "creative.generated",
    outcome: "success",
    platform: "meta",
    detail: {
      metaPipelineId: request.metaPipelineId,
      assetId: request.assetId,
      target: "image",
      model: IMAGE_MODEL,
      aspectRatio,
      placement: brief.placement,
      byteSize: stored.byteSize,
      briefFingerprint: existing.briefFingerprint,
    },
  });

  return { ok: true, asset: asset ?? existing, unfilled };
}
