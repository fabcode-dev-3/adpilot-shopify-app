import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { AD_IMAGE_SOURCE_VALUES } from "../../meta-ads/ad-images";

// ─────────────────────────────────────────────────────────────────────────────
// ONE LOGICAL AD IMAGE — the thing a merchant approves.
//
// ── WHY THIS IS A ROW AND NOT THREE ──
//
// Meta runs the same ad in three shapes. A merchant makes ONE creative decision
// and it has to hold in all of them, so approval belongs to the set. Three
// separate rows would let a carousel card be half-approved, and nothing on
// screen could say what the ad would actually send.
//
// The BYTES are not here. Each ratio is an ordinary `creative_assets` row —
// same lifecycle (`queued → ready`), same S3 key shape, same authenticated
// serving route (D56), same cascade. This row only says which of them belong
// together, which scope they are for, and whether the merchant approved them.
//
// ── SCOPE IS A CARD, NOT A CAMPAIGN ──
//
// `shopifyProductRef` is the card this image is for; NULL is the ad's own slot,
// used when the ad has no product cards at all (a service, or a custom product).
// A carousel therefore has one of these rows per card, which is what lets each
// card's picture stay grounded to its own product.
//
// ── MANY VERSIONS PER SCOPE, ONE APPROVED ──
//
// Generating again writes a NEW row rather than overwriting: the old one is what
// the merchant is comparing against, and a regenerate that destroyed it would
// make "redo" a one-way door. `approvedAt` is set on at most one row per scope,
// enforced by the repository's clear-then-set (the same shape `selectCreativeAsset`
// already uses) rather than by a partial unique index on a nullable field.
//
// ── NO PRODUCT PHOTO ROW ──
//
// Choosing the merchant's own product photo writes NOTHING here. That choice is
// already stored as `AdCard.imageUrl` and validated against the `ShopifyProduct`
// row on the ad's save, and a second copy of it would be a second answer to the
// same question. "Using product photo" is the absence of an approved row here.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One ratio of this image.
 *
 * `_id: false` — a ratio is a value inside the set, addressed by its placement,
 * and the row it points at is where that shape's own lifecycle lives.
 */
const adImageRatioSchema = new Schema(
  {
    /** A `META_PLACEMENTS` value: `feed_square` | `feed_portrait` | `story`. */
    placement: { type: String, required: true },
    /** The `creative_assets` row holding this shape's bytes. */
    assetId: { type: String, required: true, ref: "CreativeAsset" },
  },
  { _id: false },
);

const metaAdImageSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  /** Tenancy invariant 1. */
  workspaceId: { type: String, required: true, ref: "Workspace", index: true },
  metaPipelineId: { type: String, required: true, ref: "MetaPipeline", index: true },

  /**
   * THE CARD THIS IMAGE IS FOR. A `ShopifyProduct._id` — OURS, workspace-scoped,
   * never Shopify's `gid://`. Null is the ad's own single slot.
   */
  shopifyProductRef: { type: String, ref: "ShopifyProduct", default: null },

  /** How the bytes came to exist. Provenance, never a capability. */
  source: { type: String, enum: AD_IMAGE_SOURCE_VALUES, required: true },

  ratios: { type: [adImageRatioSchema], default: [] },

  /**
   * WHEN THE MERCHANT SAID "USE THIS" — the whole point of the row.
   *
   * Null is first-class: a generated set nobody has approved is a proposal, and
   * the ad falls back to the product's own photo until somebody chooses. D59's
   * rule, at the level of a picture.
   */
  approvedAt: { type: Date, default: null },

  /** Who asked for it. Our own `User._id`, never a platform identity. */
  requestedByUserId: { type: String, ref: "User", default: null },

  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

// The list this screen renders: one scope's versions, newest first.
metaAdImageSchema.index({ workspaceId: 1, metaPipelineId: 1, createdAt: -1 });

export type MetaAdImageAttrs = InferSchemaType<typeof metaAdImageSchema>;

export const MetaAdImage =
  (mongoose.models.MetaAdImage as mongoose.Model<MetaAdImageAttrs>) ||
  mongoose.model<MetaAdImageAttrs>("MetaAdImage", metaAdImageSchema, "meta_ad_images");
