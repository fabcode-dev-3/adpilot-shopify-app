import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { CTA_VALUES, CREATIVE_STYLE_VALUES, CREATIVE_CONCEPT_VALUES } from "../../creative/concepts";
import { POLICY_STATUS_VALUES, META_AD_FORMAT_VALUES } from "../../domain/vocabulary";
import { AD_SUBJECT_KIND_VALUES } from "../../shopify/ad-subject";

// ─────────────────────────────────────────────────────────────────────────────
// THE AD A MERCHANT WROTE, before anything is created on Meta.
//
// The third level of `Campaign → Ad Set → Ad`, and the last one this project
// models: the Ad Creative is not a separate row here, it IS these fields. Meta
// keeps `adcreatives` as its own object and the launch creates one (D45's step
// 3), but that object is built ENTIRELY from this row plus the workspace's Page
// — it has no settings of its own that a merchant chooses — so a second
// collection would be a table whose every column is a copy.
//
// ── WHY THE CREATIVE MOVED OFF `MetaPipeline` ──
//
// Step 6c put `primaryText` / `headline` / `description` / `callToAction` on the
// campaign, because at the time a campaign had exactly one of everything and
// the Ad had no identity. Step 6g gives it one, and the fields come with it:
// an Ad that did not own its own copy could never be the thing a second ad set,
// or a second ad, varied.
//
// **`setMetaCreative` now writes HERE**, so the merchant's own editor and the
// "use this AI variant" path still share one implementation (D59) and there is
// still exactly one place the ad's text is stored. `MetaPipeline`'s fields are
// kept and are read as the FALLBACK for a campaign written before this step —
// see `adPlanFromRow`. They are never written again.
//
// ── `adSetPlanId` IS THE RELATIONSHIP, AND IT IS NULLABLE ──
//
// An Ad belongs to an Ad Set. It is nullable because the ad set row is created
// on its first save (Step 6f) and a merchant may write the ad text first — so
// the link is resolved whenever the ad set exists, rather than blocking the ad
// on a step the merchant has not reached. The LAUNCH does not read it: Meta's
// ad is attached by the real `adset_id` the executor holds, so a stale link
// here can never mis-attach an ad. It is the app's own record of the shape.
//
// ── NO META-AUTHORED VALUE IS STORED ──
//
// The chosen image is NOT copied onto this row. It lives on `creative_assets`,
// selected per pipeline (Step 6d), and the ad reads it — one place, so the
// image on screen and the `image_hash` the launch sends cannot disagree.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One finding, attached to the creative field a merchant would go and fix.
 *
 * `_id: false` because a finding is a value inside a verdict, not a row: it is
 * rewritten wholesale by the next review, and an id would imply it could be
 * addressed on its own.
 */
const policyFindingSchema = new Schema(
  {
    field: { type: String, required: true },
    code: { type: String, required: true },
    severity: { type: String, enum: ["block", "warn"], required: true },
    /** The phrase that triggered it. Empty for a whole-field finding. */
    phrase: { type: String, default: "" },
    message: { type: String, required: true },
    /**
     * What to do about THIS finding, from `meta-policy-fix.ts`. Absent on a row
     * written before it existed — the panel then falls back to the per-code rule.
     */
    suggestion: { type: String, default: "" },
    /** Verified replacement text for the field (a CTA value for the button). */
    replacement: { type: String, default: null },
  },
  { _id: false },
);

/**
 * ONE CAROUSEL CARD.
 *
 * `_id: false` for the same reason a policy finding has none: a card is a value
 * inside an ordered list, addressed by its position, and rewritten wholesale on
 * every save. An id would imply it could be edited on its own, and then two
 * things would claim to know the running order.
 *
 * NOTE WHAT IS NOT HERE: no title, no price, no image URL and NO PRODUCT LINK.
 * All four are read from the `ShopifyProduct` row — see `lib/meta-ads/ad-format.ts`.
 */
const adCardSchema = new Schema(
  {
    /** A `ShopifyProduct._id` — OURS, workspace-scoped, never a `gid://`. */
    shopifyProductRef: { type: String, required: true, ref: "ShopifyProduct" },
    /** Required on a card, and refused above Meta's limit rather than clipped. */
    headline: { type: String, required: true },
    /** Optional. An empty description is a real answer, not a gap. */
    description: { type: String, default: "" },
    /**
     * WHICH of the product's own photos this card shows.
     *
     * A selection the merchant made, which nothing else records — and still
     * only ever a URL the store gave us: the route checks it is one of that
     * product's images before storing it. Null means the product's first photo.
     */
    imageUrl: { type: String, default: null },
  },
  { _id: false },
);

const metaAdPlanSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  /** Tenancy invariant 1. Required and indexed on every workspace-owned row. */
  workspaceId: { type: String, required: true, ref: "Workspace", index: true },

  /** The campaign this ad belongs to. */
  metaPipelineId: { type: String, required: true, ref: "MetaPipeline", index: true },

  /** The ad set this ad runs in. Null until the ad set has been saved once. */
  adSetPlanId: { type: String, ref: "MetaAdSetPlan", default: null },

  /** The merchant's own label. Only they see it; Meta gets a deterministic name. */
  name: { type: String, default: undefined },

  /**
   * The ad's creative text.
   *
   * Validated by `lib/meta-ads/ad-creative.ts`, which REFUSES rather than
   * truncating (D49) — a merchant's own words are never silently clipped.
   */
  primaryText: { type: String, default: undefined },
  headline: { type: String, default: undefined },
  description: { type: String, default: undefined },
  /** From the shared creative vocabulary (D10). */
  callToAction: { type: String, enum: CTA_VALUES, default: "LEARN_MORE" },

  // ── THE TWO CREATIVE INPUTS EVERY GENERATOR READS ────────────────────────
  //
  // Both were already in the shared vocabulary (D10) and both already reached
  // the brief — as fields on a REQUEST BODY that no screen ever sent and nothing
  // ever stored. So every generation ran with `style: null, concept: null`, and
  // a merchant had no way to say what the ad should lead with.
  //
  // Stored here, on the ad, because that is what they describe: the copy angle
  // and the creative concept of THIS ad. The copy generator, the per-card
  // generator and the image generator all read these same two values, so the
  // words and the pictures cannot be made under different instructions.
  //
  // NULL IS FIRST-CLASS AND IS THE DEFAULT. Every ad written before this reads
  // back null, which is exactly the brief those ads were generated under — so
  // nothing about them changes by construction rather than by a migration.
  copyAngle: { type: String, enum: CREATIVE_STYLE_VALUES, default: null },
  concept: { type: String, enum: CREATIVE_CONCEPT_VALUES, default: null },

  // ── the ad's FORMAT, and its cards when it has them ──────────────────────
  //
  // `single_image` IS THE DEFAULT AND EVERY EXISTING AD IS ONE. An ad written
  // before this field existed reads back as single-image with no cards, which
  // is exactly what it is — so nothing about it changes by construction rather
  // than by a migration.
  format: {
    type: String,
    enum: META_AD_FORMAT_VALUES,
    required: true,
    default: "single_image",
  },
  /**
   * THE CAROUSEL'S CARDS, IN RUNNING ORDER — the array IS the order Meta shows
   * them in, so there is no `position` field to disagree with it.
   *
   * Each card holds a product REFERENCE and the merchant's own words, and
   * nothing else: the title, the image and the LINK are read from the
   * `ShopifyProduct` row every time. A copy here would go stale, and a stored
   * link is one somebody could later be tempted to build rather than read.
   */
  cards: { type: [adCardSchema], default: undefined },

  // ── what this ad is advertising (Phase 3) ────────────────────────────────
  //
  // `unspecified` IS THE DEFAULT AND IS FIRST-CLASS. Every ad written before
  // this phase has no subject, and it means "derive it the way you always did"
  // — so the existing service and custom-product paths keep working by
  // construction rather than by a branch somebody has to remember.
  subjectKind: {
    type: String,
    enum: AD_SUBJECT_KIND_VALUES,
    required: true,
    default: "unspecified",
  },
  /**
   * A `ShopifyProduct._id` — OURS, never the `gid://shopify/Product/…`.
   *
   * Our id is workspace-scoped (a raw Shopify id is unique within a store, not
   * across stores) and it SURVIVES A RE-SYNC, because Phase 2's upsert is
   * filtered on `{workspaceId, shopifyProductId}` and keeps the row. That is
   * what makes a selection outlive the next catalogue read.
   */
  shopifyProductRef: { type: String, ref: "ShopifyProduct", default: undefined },
  /** The merchant's own words, for a custom product or a service. */
  subjectLabel: { type: String, default: undefined },

  // ── the policy review (Step 6h) ──────────────────────────────────────────
  //
  // WRITTEN ONLY BY AN EXPLICIT REVIEW. Neither a save nor a generation writes
  // any of this: generated copy is a proposal, saved copy is a draft, and
  // neither is copy a reviewer has looked at. `unknown` is first-class and
  // blocks nothing — copy nobody has reviewed is not copy that failed.
  policyStatus: { type: String, enum: POLICY_STATUS_VALUES, required: true, default: "unknown" },
  policySummary: { type: String, default: undefined },
  policyFindings: { type: [policyFindingSchema], default: undefined },
  /** How many reviews have run. A counter, not a limit. */
  policyAttempts: { type: Number, required: true, default: 0 },
  policyCheckedAt: { type: Date, default: undefined },

  /**
   * The fingerprint of the text that was REVIEWED — not of the text that was
   * saved, and the two differ exactly when somebody edits afterwards.
   *
   * That is the whole mechanism: `metaCreativeFingerprint` over the current
   * creative is compared against this, so an edit self-invalidates its review
   * without any code having to remember to clear it. A SAVE deliberately does
   * not touch it — clearing the verdict would destroy the evidence and turn a
   * knowable `stale` into an indistinguishable `unreviewed`.
   */
  reviewFingerprint: { type: String, default: undefined },

  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

/** ONE AD PER CAMPAIGN, refused by the database rather than by a check. */
metaAdPlanSchema.index({ workspaceId: 1, metaPipelineId: 1 }, { unique: true });

export type MetaAdPlanAttrs = InferSchemaType<typeof metaAdPlanSchema>;

export const MetaAdPlan =
  (mongoose.models.MetaAdPlan as mongoose.Model<MetaAdPlanAttrs>) ||
  mongoose.model<MetaAdPlanAttrs>("MetaAdPlan", metaAdPlanSchema, "meta_ad_plans");
