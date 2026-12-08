import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { CREATIVE_VARIANT_STATUS_VALUES, META_AD_FORMAT_VALUES } from "../../domain/vocabulary";
import { CREATIVE_CONCEPT_VALUES, CREATIVE_STYLE_VALUES } from "../../creative/concepts";

// ─────────────────────────────────────────────────────────────────────────────
// ONE GENERATED AD-TEXT VARIANT, and the DECISION recorded against it. Step 6d.
//
// ── WHY A BLOCKED VARIANT IS STORED AT ALL ──
//
// It would be simpler to keep only the variants that passed. The reason not to
// is that the block is the interesting event: `lib/creative/grounding.ts`
// refuses copy deterministically — a policy claim with no published policy, a
// price nothing supports, an invented deadline — and "the model keeps inventing
// discounts for this workspace" has to be answerable from stored rows rather
// than from somebody's memory of a support ticket.
//
// So every variant the model returned is stored with its verdict, and
// `status: "blocked"` carries the machine-countable `issueKind` plus the
// sentences a merchant would have been shown. That is the decision log for this
// step: it lives ON the thing decided about, not in a parallel collection, so a
// variant and the reason it was refused cannot drift apart or be pruned
// separately.
//
// `blocked` vs `rejected` is a real distinction and not a shade of one:
// `blocked` is this app's deterministic refusal, `rejected` is a human
// declining a variant that was offered.
//
// ── WHAT IT DOES NOT HOLD ──
//
// No prompt (the fingerprint is the provenance), no raw model response, no
// token counts, no Meta-side metric of any kind. Selecting a variant writes its
// text onto `MetaPipeline` through the SAME `setMetaCreative` the merchant's own
// editing uses — one implementation — so the text on the pipeline is always the
// text that will be sent, whoever wrote it.
// ─────────────────────────────────────────────────────────────────────────────

const groundingIssueSchema = new Schema(
  {
    kind: { type: String, required: true },
    field: { type: String, required: true },
    /** The phrase that triggered it. Never the whole variant. */
    phrase: { type: String, required: true },
    /** OUR sentence, as the merchant would have seen it. */
    message: { type: String, required: true },
  },
  { _id: false },
);

/**
 * One carousel card's generated copy, keyed by the exact product it is for.
 *
 * `shopifyProductRef` is what stops the application step guessing which card a
 * headline belongs to — the same `ShopifyProduct._id` the ad's own `cards[]`
 * carries (`lib/meta-ads/ad-format.ts`). No image, no product title, no link:
 * this is copy, not a card — everything else about a card still comes from
 * the product row.
 */
const variantCardSchema = new Schema(
  {
    shopifyProductRef: { type: String, required: true },
    headline: { type: String, required: true },
    description: { type: String, required: true },
  },
  { _id: false },
);

const metaCreativeVariantSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  workspaceId: { type: String, required: true, ref: "Workspace", index: true },
  metaPipelineId: { type: String, required: true, ref: "MetaPipeline", index: true },

  /**
   * The generation run this came from. One click of Generate = one batch, and
   * it is the queue job's idempotency key — so a variant can always be traced
   * back to the request that produced it.
   */
  batchId: { type: String, required: true, index: true },

  status: {
    type: String,
    enum: CREATIVE_VARIANT_STATUS_VALUES,
    required: true,
    default: "proposed",
  },

  /** The copy itself, exactly as the model returned it. Never rewritten. */
  primaryText: { type: String, required: true },
  /** For a carousel, the FIRST card's headline — see `cards` for the real set. */
  headline: { type: String, required: true },
  description: { type: String, required: true },

  /**
   * WHICH SHAPE THIS VARIANT WAS WRITTEN FOR. Defaults to `single_image`, so
   * every row this project has ever written reads back exactly as it did
   * before this field existed.
   */
  format: { type: String, enum: META_AD_FORMAT_VALUES, required: true, default: "single_image" },
  /**
   * SET ONLY FOR A CAROUSEL. One entry per selected product, each carrying the
   * `shopifyProductRef` it is for — never inferred from position, so applying
   * a suggestion cannot map a card's copy to the wrong product.
   */
  cards: { type: [variantCardSchema], default: undefined },

  /** Provenance (D10 vocabulary). */
  concept: { type: String, enum: CREATIVE_CONCEPT_VALUES, default: null },
  style: { type: String, enum: CREATIVE_STYLE_VALUES, default: null },
  briefFingerprint: { type: String, required: true },
  provider: { type: String, required: true, default: "anthropic" },
  model: { type: String, required: true },

  /** The deterministic verdict, and why. Empty when nothing was wrong. */
  issueKind: { type: String, default: null },
  issues: { type: [groundingIssueSchema], default: undefined },
  /** Length/CTA problems from `lib/meta-ads/ad-creative.ts`, as sentences. */
  sendabilityProblems: { type: [String], default: undefined },
  /** Rendering warnings. These never block anything. */
  warnings: { type: [String], default: undefined },

  /** Who decided, and when. Null while it is merely proposed. */
  decidedAt: { type: Date, default: null },
  decidedByUserId: { type: String, ref: "User", default: null },

  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

metaCreativeVariantSchema.index({ workspaceId: 1, metaPipelineId: 1, createdAt: -1 });

export type MetaCreativeVariantAttrs = InferSchemaType<typeof metaCreativeVariantSchema>;

export const MetaCreativeVariant =
  (mongoose.models.MetaCreativeVariant as mongoose.Model<MetaCreativeVariantAttrs>) ||
  mongoose.model<MetaCreativeVariantAttrs>(
    "MetaCreativeVariant",
    metaCreativeVariantSchema,
    "meta_creative_variants",
  );
