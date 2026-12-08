import { connectMongo } from "../mongo";
import {
  CreativeAsset,
  type CreativeAssetAttrs,
  MetaCreativeVariant,
  type MetaCreativeVariantAttrs,
} from "../models";
import type {
  CreativeAssetStatus,
  CreativeVariantStatus,
} from "../../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// Step 6d's data layer. `workspaceId` is the first argument of every function
// (D9), and every read is `{ _id, workspaceId }` rather than `_id` alone
// (tenancy invariant 3).
//
// TWO PROPERTIES ARE ENFORCED HERE RATHER THAN HOPED FOR:
//
//   · **at most one selected asset per pipeline.** `selectCreativeAsset`
//     clears the others in the same call, so a pipeline can never have two
//     images both claiming to be the one that will be sent. It is done here,
//     not with a partial unique index, because a unique index on a nullable
//     field behaves differently across Mongo versions and this is checkable.
//   · **a status never runs backwards through a lie.** `markAssetReady` only
//     matches a row that is still `queued`, and `markAssetAttached` only one
//     that is `ready` or already `attached` — so a late-finishing retry cannot
//     overwrite an asset the merchant has since attached to Meta.
// ─────────────────────────────────────────────────────────────────────────────

// ── assets ──────────────────────────────────────────────────────────────────

export interface CreateCreativeAssetInput {
  metaPipelineId: string;
  placement: string;
  aspectRatio: string;
  concept: string | null;
  style: string | null;
  briefFingerprint: string;
  model: string;
  requestedByUserId: string | null;
}

/**
 * The request record, written BEFORE the job runs. Its `_id` is the job key.
 */
export async function createCreativeAsset(
  workspaceId: string,
  input: CreateCreativeAssetInput,
): Promise<CreativeAssetAttrs> {
  await connectMongo();
  const now = new Date();
  const doc = await CreativeAsset.create({
    workspaceId,
    metaPipelineId: input.metaPipelineId,
    status: "queued",
    placement: input.placement,
    aspectRatio: input.aspectRatio,
    concept: input.concept,
    style: input.style,
    briefFingerprint: input.briefFingerprint,
    provider: "replicate",
    model: input.model,
    requestedByUserId: input.requestedByUserId,
    createdAt: now,
    updatedAt: now,
  });
  return doc.toObject() as CreativeAssetAttrs;
}

export interface CreateImportedCreativeAssetInput {
  metaPipelineId: string;
  /** A `ShopifyProduct._id` — OURS, workspace-scoped, never Shopify's `gid://`. */
  sourceProductId: string;
  /** The exact image on that row the merchant picked. */
  sourceImageUrl: string;
  briefFingerprint: string;
  requestedByUserId: string | null;
}

/**
 * The request record for an IMPORTED image — the merchant's own product photo.
 *
 * WRITTEN `queued`, EXACTLY LIKE A GENERATION, and for the same reason: the row
 * has to exist before the bytes do, so a failure leaves a `failed` row carrying
 * a classified code rather than nothing at all. The caller then stores the bytes
 * and calls `markAssetReady`, which is the SAME transition the generation job
 * makes — one lifecycle, not two.
 *
 * `placement`, `aspectRatio` and `model` are left null on purpose. Nothing asked
 * for a shape and no model made it; filling those in would make the row describe
 * a generation that never happened.
 */
export async function createImportedCreativeAsset(
  workspaceId: string,
  input: CreateImportedCreativeAssetInput,
): Promise<CreativeAssetAttrs> {
  await connectMongo();
  const now = new Date();
  const doc = await CreativeAsset.create({
    workspaceId,
    metaPipelineId: input.metaPipelineId,
    status: "queued",
    source: "shopify_product",
    sourceProductId: input.sourceProductId,
    sourceImageUrl: input.sourceImageUrl,
    placement: null,
    aspectRatio: null,
    concept: null,
    style: null,
    briefFingerprint: input.briefFingerprint,
    provider: "shopify",
    model: null,
    requestedByUserId: input.requestedByUserId,
    createdAt: now,
    updatedAt: now,
  });
  return doc.toObject() as CreativeAssetAttrs;
}

export interface CreateUploadedCreativeAssetInput {
  metaPipelineId: string;
  /** The slot the merchant chose to fill — they named this shape. */
  placement: string;
  aspectRatio: string;
  briefFingerprint: string;
  requestedByUserId: string | null;
}

/**
 * The request record for an UPLOADED image — the merchant's own artwork.
 *
 * `queued`, like every other kind, so the row exists before the bytes do and a
 * failed store leaves a row carrying a classified code rather than nothing.
 *
 * `placement` and `aspectRatio` ARE set here, unlike an imported product photo:
 * the merchant uploaded this file for a named slot, so the shape was asked for.
 * `model` stays null and `provider` says where the bytes came from — claiming
 * "replicate" on a file a person made would be a fabricated provenance.
 */
export async function createUploadedCreativeAsset(
  workspaceId: string,
  input: CreateUploadedCreativeAssetInput,
): Promise<CreativeAssetAttrs> {
  await connectMongo();
  const now = new Date();
  const doc = await CreativeAsset.create({
    workspaceId,
    metaPipelineId: input.metaPipelineId,
    status: "queued",
    source: "upload",
    placement: input.placement,
    aspectRatio: input.aspectRatio,
    concept: null,
    style: null,
    briefFingerprint: input.briefFingerprint,
    provider: "merchant_upload",
    model: null,
    requestedByUserId: input.requestedByUserId,
    createdAt: now,
    updatedAt: now,
  });
  return doc.toObject() as CreativeAssetAttrs;
}

export async function findCreativeAsset(
  workspaceId: string,
  assetId: string,
): Promise<CreativeAssetAttrs | null> {
  await connectMongo();
  return CreativeAsset.findOne({ _id: assetId, workspaceId }).lean<CreativeAssetAttrs>();
}

export async function listCreativeAssets(
  workspaceId: string,
  metaPipelineId: string,
  limit = 50,
): Promise<CreativeAssetAttrs[]> {
  await connectMongo();
  return CreativeAsset.find({ workspaceId, metaPipelineId })
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(limit, 1), 200))
    .lean<CreativeAssetAttrs[]>();
}

/**
 * Specific assets by id, workspace- AND pipeline-scoped.
 *
 * For callers that already hold the ids they need — the launch resolver reading
 * each card's approved image. `listCreativeAssets` returns only the newest 50,
 * so an approved image older than that silently read as "no picture stored"; a
 * lookup by id cannot lose one to a page size.
 */
export async function findCreativeAssetsByIds(
  workspaceId: string,
  metaPipelineId: string,
  ids: readonly string[],
): Promise<CreativeAssetAttrs[]> {
  if (ids.length === 0) return [];
  await connectMongo();
  return CreativeAsset.find({ workspaceId, metaPipelineId, _id: { $in: [...ids] } }).lean<
    CreativeAssetAttrs[]
  >();
}

/** The one asset that will be sent with this pipeline's ad, if any. */
export async function findSelectedCreativeAsset(
  workspaceId: string,
  metaPipelineId: string,
): Promise<CreativeAssetAttrs | null> {
  await connectMongo();
  return CreativeAsset.findOne({
    workspaceId,
    metaPipelineId,
    selectedAt: { $ne: null },
  })
    .sort({ selectedAt: -1 })
    .lean<CreativeAssetAttrs>();
}

/**
 * The bytes are stored. Only a still-`queued` row matches — see the header.
 */
export async function markAssetReady(
  workspaceId: string,
  assetId: string,
  input: {
    s3Key: string;
    contentType: string;
    byteSize: number;
    /**
     * The measured pixels, when the caller could read them. OPTIONAL, and
     * absent is written as NULL rather than left off: `$set: { width: undefined }`
     * is silently dropped by Mongo, so an omitted value would leave whatever
     * happened to be on the row instead of saying "not measured".
     */
    width?: number | null;
    height?: number | null;
  },
): Promise<CreativeAssetAttrs | null> {
  await connectMongo();
  return CreativeAsset.findOneAndUpdate(
    { _id: assetId, workspaceId, status: "queued" },
    {
      $set: {
        status: "ready" satisfies CreativeAssetStatus,
        s3Key: input.s3Key,
        contentType: input.contentType,
        byteSize: input.byteSize,
        width: input.width ?? null,
        height: input.height ?? null,
        lastErrorCode: null,
        lastErrorAt: null,
        updatedAt: new Date(),
      },
    },
    { new: true },
  ).lean<CreativeAssetAttrs>();
}

export async function markAssetFailed(
  workspaceId: string,
  assetId: string,
  errorCode: string,
): Promise<CreativeAssetAttrs | null> {
  await connectMongo();
  const now = new Date();
  return CreativeAsset.findOneAndUpdate(
    { _id: assetId, workspaceId, status: "queued" },
    {
      $set: {
        status: "failed" satisfies CreativeAssetStatus,
        lastErrorCode: errorCode,
        lastErrorAt: now,
        updatedAt: now,
      },
    },
    { new: true },
  ).lean<CreativeAssetAttrs>();
}

/**
 * Meta has an `image_hash` for these bytes.
 *
 * WRITTEN ONLY AFTER THE UPLOAD SUCCEEDED — the same discipline as
 * `setMetaCampaignLocalStatus`'s required `confirmedAt` (D1): a local record of
 * a platform fact must never precede the call that established it.
 */
export async function markAssetAttached(
  workspaceId: string,
  assetId: string,
  metaImageHash: string,
  confirmedAt: Date,
): Promise<CreativeAssetAttrs | null> {
  await connectMongo();
  return CreativeAsset.findOneAndUpdate(
    { _id: assetId, workspaceId, status: { $in: ["ready", "attached"] } },
    {
      $set: {
        status: "attached" satisfies CreativeAssetStatus,
        metaImageHash,
        metaUploadedAt: confirmedAt,
        updatedAt: confirmedAt,
      },
    },
    { new: true },
  ).lean<CreativeAssetAttrs>();
}

/**
 * Choose the asset for this pipeline's ad, and unselect every other one.
 *
 * Two writes rather than one because they touch different documents; the
 * clear runs FIRST, so the worst interleaving leaves nothing selected (a
 * stated "no image chosen") rather than two things selected (an ad built from
 * whichever the sort happened to return).
 */
export async function selectCreativeAsset(
  workspaceId: string,
  metaPipelineId: string,
  assetId: string,
): Promise<CreativeAssetAttrs | null> {
  await connectMongo();
  const now = new Date();

  await CreativeAsset.updateMany(
    { workspaceId, metaPipelineId, _id: { $ne: assetId }, selectedAt: { $ne: null } },
    { $set: { selectedAt: null, updatedAt: now } },
  );

  return CreativeAsset.findOneAndUpdate(
    { _id: assetId, workspaceId, metaPipelineId, status: { $in: ["ready", "attached"] } },
    { $set: { selectedAt: now, updatedAt: now } },
    { new: true },
  ).lean<CreativeAssetAttrs>();
}

/**
 * Take the image off this ad, leaving the asset itself alone.
 *
 * ── WHAT THIS DOES NOT DO, AND WHY ──
 *
 * It does not delete the row, the S3 object or Meta's copy. `selectedAt` is the
 * only thing that says "this is the image the ad will send", so clearing it is
 * exactly "this ad has no image" and nothing more. Deleting the asset would
 * throw away bytes the merchant may want back one press later — and Meta's own
 * copy, behind an `image_hash` we already paid to upload, cannot be deleted from
 * here anyway, so a row that claimed to have removed it would be lying.
 *
 * An `attached` asset therefore stays `attached`: it IS still uploaded to that
 * ad account. Only its selection is gone.
 */
export async function clearSelectedCreativeAsset(
  workspaceId: string,
  metaPipelineId: string,
): Promise<number> {
  await connectMongo();
  const result = await CreativeAsset.updateMany(
    { workspaceId, metaPipelineId, selectedAt: { $ne: null } },
    { $set: { selectedAt: null, updatedAt: new Date() } },
  );
  return result.modifiedCount ?? 0;
}

// ── variants ────────────────────────────────────────────────────────────────

export interface RecordVariantInput {
  metaPipelineId: string;
  batchId: string;
  status: CreativeVariantStatus;
  primaryText: string;
  headline: string;
  description: string;
  /** Defaults to `single_image` when omitted — every pre-carousel row's shape. */
  format?: "single_image" | "carousel";
  /** Set only for a carousel variant. One entry per selected product. */
  cards?: { shopifyProductRef: string; headline: string; description: string }[];
  concept: string | null;
  style: string | null;
  briefFingerprint: string;
  model: string;
  issueKind: string | null;
  issues?: { kind: string; field: string; phrase: string; message: string }[];
  sendabilityProblems?: string[];
  warnings?: string[];
}

/**
 * Store one variant WITH its verdict. Blocked variants are stored too — see
 * `MetaCreativeVariant`'s own header for why that is the interesting row.
 */
export async function recordCreativeVariants(
  workspaceId: string,
  variants: readonly RecordVariantInput[],
): Promise<MetaCreativeVariantAttrs[]> {
  await connectMongo();
  if (variants.length === 0) return [];
  const now = new Date();
  const docs = await MetaCreativeVariant.insertMany(
    variants.map((variant) => ({
      workspaceId,
      metaPipelineId: variant.metaPipelineId,
      batchId: variant.batchId,
      status: variant.status,
      primaryText: variant.primaryText,
      headline: variant.headline,
      description: variant.description,
      format: variant.format ?? "single_image",
      cards: variant.cards,
      concept: variant.concept,
      style: variant.style,
      briefFingerprint: variant.briefFingerprint,
      provider: "anthropic",
      model: variant.model,
      issueKind: variant.issueKind,
      issues: variant.issues,
      sendabilityProblems: variant.sendabilityProblems,
      warnings: variant.warnings,
      createdAt: now,
      updatedAt: now,
    })),
  );
  return docs.map((doc) => doc.toObject() as MetaCreativeVariantAttrs);
}

export async function listCreativeVariants(
  workspaceId: string,
  metaPipelineId: string,
  limit = 50,
): Promise<MetaCreativeVariantAttrs[]> {
  await connectMongo();
  return MetaCreativeVariant.find({ workspaceId, metaPipelineId })
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(limit, 1), 200))
    .lean<MetaCreativeVariantAttrs[]>();
}

/**
 * The most recent generation batch for one campaign, or null.
 *
 * ── WHY THIS EXISTS ──
 *
 * `listCreativeVariants` returns EVERY variant for the pipeline, across every
 * batch, up to its limit. That is right for an audit and wrong for a chooser:
 * each regeneration writes another three, so the screen grew 3 → 6 → 9 → 12
 * and a merchant was asked to pick one of a dozen, most of them from briefs
 * they had already rejected.
 *
 * The newest row's batch id IS the latest batch — the rows of one batch are
 * written in a single call, so there is no interleaving to worry about — and
 * the existing `{workspaceId, metaPipelineId, createdAt: -1}` index serves it.
 */
export async function findLatestVariantBatchId(
  workspaceId: string,
  metaPipelineId: string,
): Promise<string | null> {
  await connectMongo();
  const newest = await MetaCreativeVariant.findOne({ workspaceId, metaPipelineId })
    .sort({ createdAt: -1 })
    .select({ batchId: 1 })
    .lean<{ batchId: string }>();
  return newest?.batchId ?? null;
}

/**
 * One batch's variants — what a merchant is actually choosing between.
 *
 * Scoped by `workspaceId` first like every read here, so a batch id from
 * another tenant matches nothing rather than being caught by a comparison.
 */
export async function listCreativeVariantsForBatch(
  workspaceId: string,
  metaPipelineId: string,
  batchId: string,
  limit = 10,
): Promise<MetaCreativeVariantAttrs[]> {
  await connectMongo();
  return MetaCreativeVariant.find({ workspaceId, metaPipelineId, batchId })
    .sort({ createdAt: 1 })
    .limit(Math.min(Math.max(limit, 1), 50))
    .lean<MetaCreativeVariantAttrs[]>();
}

export async function findCreativeVariant(
  workspaceId: string,
  variantId: string,
): Promise<MetaCreativeVariantAttrs | null> {
  await connectMongo();
  return MetaCreativeVariant.findOne({
    _id: variantId,
    workspaceId,
  }).lean<MetaCreativeVariantAttrs>();
}

/**
 * Record a human decision on a variant.
 *
 * A `blocked` row is NOT selectable, and that is enforced in the filter rather
 * than in the route: the deterministic refusal is the app's, and a UI bug must
 * not be able to route around it.
 */
export async function decideCreativeVariant(
  workspaceId: string,
  variantId: string,
  decision: Extract<CreativeVariantStatus, "selected" | "rejected">,
  decidedByUserId: string,
): Promise<MetaCreativeVariantAttrs | null> {
  await connectMongo();
  const now = new Date();
  return MetaCreativeVariant.findOneAndUpdate(
    { _id: variantId, workspaceId, status: { $in: ["proposed", "selected", "rejected"] } },
    { $set: { status: decision, decidedAt: now, decidedByUserId, updatedAt: now } },
    { new: true },
  ).lean<MetaCreativeVariantAttrs>();
}

/** Only one variant is `selected` per pipeline; the rest go back to proposed. */
export async function unselectOtherVariants(
  workspaceId: string,
  metaPipelineId: string,
  keepVariantId: string,
): Promise<number> {
  await connectMongo();
  const result = await MetaCreativeVariant.updateMany(
    { workspaceId, metaPipelineId, _id: { $ne: keepVariantId }, status: "selected" },
    { $set: { status: "proposed", updatedAt: new Date() } },
  );
  return result.modifiedCount ?? 0;
}

// ── the cascade ─────────────────────────────────────────────────────────────

export async function deleteCreativeDataForWorkspace(
  workspaceId: string,
): Promise<{ assets: number; variants: number }> {
  await connectMongo();
  const [assets, variants] = await Promise.all([
    CreativeAsset.deleteMany({ workspaceId }),
    MetaCreativeVariant.deleteMany({ workspaceId }),
  ]);
  return { assets: assets.deletedCount ?? 0, variants: variants.deletedCount ?? 0 };
}

/**
 * The S3 keys this build's generated images occupy, resolved BEFORE the rows
 * that address them are deleted.
 *
 * After the rows are gone there is nothing left to look the objects up by, so a
 * per-build delete has to read them first or leak them until the Workspace
 * itself is deleted. A row whose bytes were never stored has no key and
 * contributes nothing.
 */
export async function listCreativeAssetStorageKeys(
  workspaceId: string,
  metaPipelineId: string,
): Promise<string[]> {
  await connectMongo();
  const rows = await CreativeAsset.find({ workspaceId, metaPipelineId })
    .select({ s3Key: 1 })
    .lean<{ s3Key: string | null }[]>();
  return rows
    .map((row) => row.s3Key)
    .filter((key): key is string => typeof key === "string" && key.length > 0);
}

/** The creative rows for ONE build. Called by `deleteMetaPipelineCascade`. */
export async function deleteCreativeDataForPipeline(
  workspaceId: string,
  metaPipelineId: string,
): Promise<{ assets: number; variants: number }> {
  await connectMongo();
  const [assets, variants] = await Promise.all([
    CreativeAsset.deleteMany({ workspaceId, metaPipelineId }),
    MetaCreativeVariant.deleteMany({ workspaceId, metaPipelineId }),
  ]);
  return { assets: assets.deletedCount ?? 0, variants: variants.deletedCount ?? 0 };
}
