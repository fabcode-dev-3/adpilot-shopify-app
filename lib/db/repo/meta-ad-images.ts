import { connectMongo } from "../mongo";
import { MetaAdImage, type MetaAdImageAttrs } from "../models/MetaAdImage";

// ─────────────────────────────────────────────────────────────────────────────
// THE LOGICAL AD IMAGE — the only caller of its model.
//
// Every function takes `workspaceId` FIRST and every query filters on it, so a
// row belonging to another tenant reads as missing rather than as forbidden
// (tenancy invariants 1 and 3). The `creative_assets` rows these point at are
// read through their own repository, with the same scoping.
// ─────────────────────────────────────────────────────────────────────────────

export interface CreateAdImageInput {
  metaPipelineId: string;
  /** The card this image is for. Null is the ad's own single slot. */
  shopifyProductRef: string | null;
  /** `product_photo` — the store's own photo, copied in when the merchant chose it. */
  source: "generated" | "upload" | "product_photo";
  requestedByUserId: string | null;
}

/**
 * Open a new version.
 *
 * WRITTEN BEFORE ANY PROVIDER IS CALLED, and with NO ratios yet. That is the
 * same rule the creative asset itself follows: the request record has to exist
 * before the bytes do, so a generation that fails leaves something on screen
 * carrying its own reason instead of nothing at all. The ratios are attached one
 * at a time as each asset row is created.
 */
export async function createAdImage(
  workspaceId: string,
  input: CreateAdImageInput,
): Promise<MetaAdImageAttrs> {
  await connectMongo();
  const now = new Date();
  const doc = await MetaAdImage.create({
    workspaceId,
    metaPipelineId: input.metaPipelineId,
    shopifyProductRef: input.shopifyProductRef,
    source: input.source,
    ratios: [],
    approvedAt: null,
    requestedByUserId: input.requestedByUserId,
    createdAt: now,
    updatedAt: now,
  });
  return doc.toObject() as MetaAdImageAttrs;
}

/**
 * Point one ratio slot at the asset holding its bytes.
 *
 * REPLACES the slot rather than appending, so re-uploading a shape a merchant
 * already filled leaves one entry for it instead of two the readers would have
 * to choose between. `$pull` then `$push` in one update would be two conflicting
 * operators on one path, so it is two updates — and the pull is harmless when
 * the slot was empty.
 */
export async function attachAdImageRatio(
  workspaceId: string,
  adImageId: string,
  placement: string,
  assetId: string,
): Promise<MetaAdImageAttrs | null> {
  await connectMongo();
  await MetaAdImage.updateOne(
    { _id: adImageId, workspaceId },
    { $pull: { ratios: { placement } } },
  );
  return MetaAdImage.findOneAndUpdate(
    { _id: adImageId, workspaceId },
    {
      $push: { ratios: { placement, assetId } },
      $set: { updatedAt: new Date() },
    },
    { new: true },
  ).lean<MetaAdImageAttrs>();
}

export async function findAdImage(
  workspaceId: string,
  adImageId: string,
): Promise<MetaAdImageAttrs | null> {
  await connectMongo();
  return MetaAdImage.findOne({ _id: adImageId, workspaceId }).lean<MetaAdImageAttrs>();
}

export async function listAdImages(
  workspaceId: string,
  metaPipelineId: string,
): Promise<MetaAdImageAttrs[]> {
  await connectMongo();
  return MetaAdImage.find({ workspaceId, metaPipelineId })
    .sort({ createdAt: -1 })
    .lean<MetaAdImageAttrs[]>();
}

/**
 * Approve one version — "use this image".
 *
 * CLEAR THEN SET, SCOPED TO ONE CARD. Approving a picture for one carousel card
 * must not touch any other card's, which is why the clear is filtered on the
 * same `shopifyProductRef` rather than on the pipeline. Two approved images in
 * one scope would leave the ad's own resolution picking arbitrarily.
 *
 * The same shape `selectCreativeAsset` already uses, and for the same reason: a
 * partial unique index on a nullable field behaves differently across Mongo
 * versions, and this is checkable from a test.
 */
export async function approveAdImage(
  workspaceId: string,
  metaPipelineId: string,
  adImageId: string,
): Promise<MetaAdImageAttrs | null> {
  await connectMongo();
  const target = await MetaAdImage.findOne({
    _id: adImageId,
    workspaceId,
    metaPipelineId,
  }).lean<MetaAdImageAttrs>();
  if (!target) return null;

  const now = new Date();
  await MetaAdImage.updateMany(
    {
      workspaceId,
      metaPipelineId,
      shopifyProductRef: target.shopifyProductRef ?? null,
      _id: { $ne: adImageId },
    },
    { $set: { approvedAt: null, updatedAt: now } },
  );

  return MetaAdImage.findOneAndUpdate(
    { _id: adImageId, workspaceId },
    { $set: { approvedAt: now, updatedAt: now } },
    { new: true },
  ).lean<MetaAdImageAttrs>();
}

/** Un-approve, which drops this scope back to the product's own photo. */
export async function unapproveAdImage(
  workspaceId: string,
  adImageId: string,
): Promise<MetaAdImageAttrs | null> {
  await connectMongo();
  return MetaAdImage.findOneAndUpdate(
    { _id: adImageId, workspaceId },
    { $set: { approvedAt: null, updatedAt: new Date() } },
    { new: true },
  ).lean<MetaAdImageAttrs>();
}

/**
 * Remove one version.
 *
 * THE STORED OBJECTS ARE LEFT IN PLACE, and the `creative_assets` rows with
 * them. Both are removed by the pipeline and workspace cascades, which is where
 * this project deletes storage from — and an asset may already have been
 * uploaded to Meta and be referenced by a live ad, so reaching into S3 from a
 * per-card tidy-up would be the one delete that could affect something running.
 * An orphaned object costs a fraction of a cent; the cascade still collects it.
 */
export async function deleteAdImage(
  workspaceId: string,
  adImageId: string,
): Promise<boolean> {
  await connectMongo();
  const result = await MetaAdImage.deleteOne({ _id: adImageId, workspaceId });
  return (result.deletedCount ?? 0) > 0;
}

// ── the cascades ────────────────────────────────────────────────────────────

export async function deleteAdImagesForPipeline(
  workspaceId: string,
  metaPipelineId: string,
): Promise<number> {
  await connectMongo();
  const result = await MetaAdImage.deleteMany({ workspaceId, metaPipelineId });
  return result.deletedCount ?? 0;
}

export async function deleteAdImagesForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const result = await MetaAdImage.deleteMany({ workspaceId });
  return result.deletedCount ?? 0;
}
