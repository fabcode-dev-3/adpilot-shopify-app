import mongoose, { Schema, type InferSchemaType } from "mongoose";
import {
  CREATIVE_ASSET_STATUS_VALUES,
  CREATIVE_ASSET_SOURCE_VALUES,
  CONNECTION_ERROR_CODE_VALUES,
} from "../../domain/vocabulary";
import { CREATIVE_CONCEPT_VALUES, CREATIVE_STYLE_VALUES } from "../../creative/concepts";

// ─────────────────────────────────────────────────────────────────────────────
// ONE GENERATED IMAGE, for one Workspace. Step 6d.
//
// ── THE ROW IS THE REQUEST RECORD, AND THAT IS THE DESIGN ──
//
// The route writes this document with `status: "queued"` BEFORE the job runs,
// and its `_id` is the job's idempotency key. Three things follow:
//
//   · a double-clicked Generate produces one job, because the second click
//     creates a new row and therefore a different key — deliberate: a
//     regenerate is a new asset, not a duplicate of an old one;
//   · a FAILED generation leaves a `failed` row carrying a classified code,
//     rather than nothing at all. A merchant who clicked Generate, had an
//     operation counted against their ceiling and sees no explanation is the
//     silent-failure class this project keeps refusing;
//   · nothing here is ever written before the thing it describes exists —
//     `s3Key` is null until the bytes are stored, and `metaImageHash` is null
//     until Meta confirms it.
//
// ── WHAT IT HOLDS, AND WHAT IT DELIBERATELY DOES NOT ──
//
// **Not the prompt.** `briefFingerprint` records what the image was made from
// without keeping a second at-rest copy of the merchant's own facts, which
// §3.5.2's minimum-collection rule would not justify. **Not the bytes** — those
// are in S3 under `adpilot-shopify/workspaces/{workspaceId}/creative/…` (D39), and
// this row holds only the key.
//
// `metaImageHash` IS a platform resource id, and it is PERSIST (plaintext
// config) for the same reason every other platform id here is: it is the
// address of something we created on the merchant's account, and without it the
// ad cannot reference the image we already paid to generate and upload.
//
// NO `ad_strength`, no Meta quality score, no impression or click data. Those
// are Meta's judgements and metrics, which are AVOID/TRANSIENT.
// ─────────────────────────────────────────────────────────────────────────────

const creativeAssetSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  /** Tenancy invariant 1. */
  workspaceId: { type: String, required: true, ref: "Workspace", index: true },

  /**
   * The Meta ad build this was generated for.
   *
   * REQUIRED. An asset with no pipeline would be a workspace-level media
   * library, which is a product this project has not designed — and an
   * unowned row is one nothing ever cleans up except the cascade.
   */
  metaPipelineId: { type: String, required: true, ref: "MetaPipeline", index: true },

  status: {
    type: String,
    enum: CREATIVE_ASSET_STATUS_VALUES,
    required: true,
    default: "queued",
  },

  /**
   * WHERE THE BYTES CAME FROM.
   *
   * ── AN OLDER ROW HAS NO VALUE HERE AT ALL, AND READERS MUST EXPECT THAT ──
   *
   * The default covers a row this schema writes. It does NOT retro-fill a row
   * written before the field existed: every repository read is `.lean()`, which
   * returns the raw BSON, so such a row comes back with `source` ABSENT while
   * TypeScript still infers a `string` — the same trap `WorkspaceUsage.operations`
   * sprang when it was a Map in the schema and a plain object under `.lean()`.
   *
   * So every reader tests for `"shopify_product"` EXPLICITLY rather than for
   * "not generated". Absence then means what it should — an image nothing
   * imported — instead of quietly becoming a claim about a product.
   */
  source: {
    type: String,
    enum: CREATIVE_ASSET_SOURCE_VALUES,
    required: true,
    default: "generated",
  },
  /**
   * PROVENANCE FOR AN IMPORTED IMAGE, and both halves are OUR OWN references:
   * `sourceProductId` is a `ShopifyProduct._id` (workspace-scoped, ours — never
   * Shopify's `gid://`), and `sourceImageUrl` is the exact image on that row the
   * merchant picked. Kept so "which product photo is in this ad" is answerable
   * from the row, and so choosing the same photo twice is visible as such.
   *
   * Null on a generated asset. Neither is ever read back to FETCH anything: the
   * bytes live in S3 under our own key from the moment the import succeeds.
   */
  sourceProductId: { type: String, default: null },
  sourceImageUrl: { type: String, default: null },

  /**
   * A `META_PLACEMENTS` value — what shape this was generated for.
   *
   * NULL FOR AN IMPORTED IMAGE, because nothing asked for a shape. Filling it
   * in with the placement the merchant happens to be targeting would make the
   * row claim the photograph was made for it.
   */
  placement: { type: String, default: null },
  /**
   * The ratio ASKED FOR. Never presented as a measurement of the pixels — which
   * is exactly why an imported image leaves it NULL: nobody asked for a ratio,
   * and this app does not read the dimensions out of the bytes. `checkAdMedia`
   * turns that absence into a stated "the shape is unknown" rather than letting
   * a placement check quietly not apply.
   */
  aspectRatio: { type: String, default: null },

  /** Provenance: the angle and tone it was generated under (D10 vocabulary). */
  concept: { type: String, enum: CREATIVE_CONCEPT_VALUES, default: null },
  style: { type: String, enum: CREATIVE_STYLE_VALUES, default: null },

  /**
   * Provenance, not content. The workspace id is hashed INTO it (§3.6.3), so
   * the digest alone is tenant-scoped and two Workspaces with identical facts
   * still get different fingerprints.
   */
  briefFingerprint: { type: String, required: true },
  /**
   * Which provider and model made it. An operational fact, not a secret.
   *
   * An IMPORTED image was not made by a model, so `model` is null and `provider`
   * names where the bytes came from instead. "replicate" on a row nothing
   * generated would be a fabricated provenance.
   */
  provider: { type: String, required: true, default: "replicate" },
  model: { type: String, default: null },

  /** Null until the bytes are stored. Always inside this Workspace's prefix. */
  s3Key: { type: String, default: null },
  contentType: { type: String, default: null },
  byteSize: { type: Number, default: null },

  /**
   * THE PIXELS THIS IMAGE ACTUALLY HAS — a MEASUREMENT, read out of the file's
   * own header when the bytes were stored.
   *
   * Deliberately NOT folded into `aspectRatio`, which means "the ratio asked
   * for" and is one of a handful of modelled strings. These two answer different
   * questions and disagreeing is a real state: an image generated at `"1:1"`
   * whose pixels came back 1024 × 1023 is honestly described by both.
   *
   * NULL when nothing measured them — an older row, or a file whose header could
   * not be read. `checkAdMedia` then says the shape is unknown rather than
   * guessing one, exactly as it did before there was a measurement to have.
   */
  width: { type: Number, default: null },
  height: { type: Number, default: null },

  /** Meta's id for the uploaded image. Null until Meta confirms it. */
  metaImageHash: { type: String, default: null },
  metaUploadedAt: { type: Date, default: null },

  /**
   * The asset the merchant chose for this pipeline's ad. One per pipeline is
   * enforced by the repository, not by a unique index — a partial unique index
   * on a nullable field behaves differently across Mongo versions, and the
   * repository's conditional update is checkable here.
   */
  selectedAt: { type: Date, default: null },

  /** A CLASSIFIED code on failure. Never a provider message. */
  lastErrorCode: { type: String, enum: [...CONNECTION_ERROR_CODE_VALUES, "generation_failed"], default: null },
  lastErrorAt: { type: Date, default: null },

  requestedByUserId: { type: String, ref: "User", default: null },
  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

creativeAssetSchema.index({ workspaceId: 1, metaPipelineId: 1, createdAt: -1 });

export type CreativeAssetAttrs = InferSchemaType<typeof creativeAssetSchema>;

export const CreativeAsset =
  (mongoose.models.CreativeAsset as mongoose.Model<CreativeAssetAttrs>) ||
  mongoose.model<CreativeAssetAttrs>("CreativeAsset", creativeAssetSchema, "creative_assets");
