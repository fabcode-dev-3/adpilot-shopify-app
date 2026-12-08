import mongoose, { Schema, type InferSchemaType } from "mongoose";

// ─────────────────────────────────────────────────────────────────────────────
// ONE IMAGE FOR A GOOGLE PERFORMANCE MAX ASSET GROUP (`google_image_assets`).
//
// Local store visits campaigns are Performance Max, which needs a landscape
// image (1.91:1), a square image (1:1) and a logo (1:1). This row records one
// of them for one Google campaign draft (`pipelineId`), and the bytes live in
// the workspace's own storage folder under the same key scheme the Meta
// creative layer uses (`creativeAssetKey`).
//
// A SEPARATE COLLECTION, not a widened `creative_assets`: that model is bound
// to a Meta pipeline (`metaPipelineId` is required), its lifecycle carries
// Meta's `image_hash`, and widening it would make every Meta reader handle a
// row that is not Meta's. Same reasoning as D46.
//
// Only a row whose bytes are STORED and whose shape PASSED `localImageProblem`
// is written — there is no "queued" state, so a launch never reads a row that
// claims an image it does not have. The merchant's own data (an image they
// uploaded, generated or chose); nothing here is platform-authored.
// Life-of-the-Workspace, removed by the pipeline and workspace cascades.
// ─────────────────────────────────────────────────────────────────────────────

export const GOOGLE_IMAGE_SOURCE_VALUES = ["upload", "generated", "product_photo"] as const;

const googleImageAssetSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },
  workspaceId: { type: String, required: true, ref: "Workspace" },
  pipelineId: { type: String, required: true, ref: "Pipeline" },

  role: { type: String, enum: ["landscape", "square", "logo"], required: true },
  source: { type: String, enum: GOOGLE_IMAGE_SOURCE_VALUES, required: true },
  /** A Shopify product photo's own URL, when that is where it came from. */
  sourceImageUrl: { type: String, default: null },

  storageKey: { type: String, required: true },
  contentType: { type: String, required: true },
  byteSize: { type: Number, required: true },
  width: { type: Number, required: true },
  height: { type: Number, required: true },

  createdByUserId: { type: String, ref: "User", default: null },
  createdAt: { type: Date, required: true, default: Date.now },
});

googleImageAssetSchema.index({ workspaceId: 1, pipelineId: 1, createdAt: 1 });

export type GoogleImageAssetAttrs = InferSchemaType<typeof googleImageAssetSchema>;

export const GoogleImageAsset =
  (mongoose.models.GoogleImageAsset as mongoose.Model<GoogleImageAssetAttrs>) ||
  mongoose.model<GoogleImageAssetAttrs>("GoogleImageAsset", googleImageAssetSchema, "google_image_assets");
