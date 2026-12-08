import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { META_GENDER_VALUES, META_PLACEMENT_MODE_VALUES } from "../../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// THE AD SET A MERCHANT CONFIGURED, before anything is created on Meta.
//
// ── WHY THIS IS ITS OWN COLLECTION AND NOT FIELDS ON `MetaPipeline` ──
//
// The product's shape is `Campaign → Ad Set → Ad`, and an Ad has to be able to
// name the ad set it belongs to. A row with its own `_id` is what makes that a
// foreign key later instead of a migration: adding a second ad set to a
// campaign becomes dropping one unique index, where splitting a dozen fields
// back off `MetaPipeline` would be a rewrite of every reader.
//
// It is the same argument D46 made one level up — parallel collections built on
// the same conventions, rather than one widened document.
//
// ── THE PLAN IS NOT THE LAUNCHED OBJECT ──
//
//   `MetaAdSetPlan`  — what we INTEND to send. Editable. No Meta id.
//   `MetaAdSet`      — what Meta CONFIRMED. A checkpoint (D45). Never edited.
//
// Keeping them apart is what lets the plan be changed after a failed launch
// without touching the record of what was actually created, and it is why this
// row has no `metaAdSetId` field at all: a plan that carried one could be read
// as evidence the ad set exists.
//
// ── UNIQUE ON `{workspaceId, metaPipelineId}` ──
//
// One ad set per campaign, today, and the DATABASE is what says so rather than
// a repository remembering to check. `workspaceId` leads the key because a
// pipeline id is a workspace-scoped UUID and the tenant must still be the first
// thing every index and every query filters on (invariant 1).
//
// ── NO META-AUTHORED VALUE IS STORED HERE ──
//
// `locationCodes` are `geo_target_constant` ids from THIS APP's own picker, not
// Meta geo keys; the placement strings are Meta's published vocabulary, the same
// class as the `optimizationGoal` / `billingEvent` `MetaAdSet` already stores.
// Interests, cities, regions and locales — every field that would require a
// live Graph `/search` and would persist a value a Meta API returned — are
// deliberately absent; see `lib/meta-ads/ad-set-plan.ts` for the data-policy
// reason, which is §3.5.2's rule that an unlisted field is not permitted.
// ─────────────────────────────────────────────────────────────────────────────

const metaAdSetPlanSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  /** Tenancy invariant 1. Required and indexed on every workspace-owned row. */
  workspaceId: { type: String, required: true, ref: "Workspace", index: true },

  /** The campaign this ad set belongs to. */
  metaPipelineId: { type: String, required: true, ref: "MetaPipeline", index: true },

  /**
   * `geo_target_constant` ids from `lib/google-ads/geo.ts` — the SHARED picker.
   * Its options already carry the ISO country code Meta needs, so a merchant
   * chooses markets once and neither platform invents one.
   */
  locationCodes: { type: [Number], required: true, default: [] },

  ageMin: { type: Number, required: true, default: 18 },
  ageMax: { type: Number, required: true, default: 65 },

  genders: { type: String, enum: META_GENDER_VALUES, required: true, default: "all" },

  /**
   * Advantage+ audience: may Meta look beyond the targeting above?
   *
   * Defaults FALSE here where Meta's own default is on — "we will show your ad
   * to people you did not ask for" is a thing to switch on, not to discover.
   */
  advantageAudience: { type: Boolean, required: true, default: false },

  /**
   * Placements.
   *
   * `advantage` stores the MODE and no positions, which is a merchant's choice
   * to let Meta place the ads — distinct from nobody having been asked. The
   * position arrays are plain strings rather than schema enums on purpose: Meta
   * adds and renames positions, and a schema enum makes an addition a migration
   * and a removal a row that can no longer be read. The route validates every
   * value against `lib/meta-ads/placements.ts` before it is written.
   */
  placementMode: {
    type: String,
    enum: META_PLACEMENT_MODE_VALUES,
    required: true,
    default: "advantage",
  },
  publisherPlatforms: { type: [String], default: undefined },
  facebookPositions: { type: [String], default: undefined },
  instagramPositions: { type: [String], default: undefined },
  messengerPositions: { type: [String], default: undefined },
  audienceNetworkPositions: { type: [String], default: undefined },
  devicePlatforms: { type: [String], default: undefined },

  /**
   * Flight dates. Both optional: absent start = begin at launch, absent end =
   * run until stopped, which is what Meta does with the keys omitted.
   */
  startTime: { type: Date, default: undefined },
  endTime: { type: Date, default: undefined },

  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

/** ONE AD SET PER CAMPAIGN, refused by the database rather than by a check. */
metaAdSetPlanSchema.index({ workspaceId: 1, metaPipelineId: 1 }, { unique: true });

export type MetaAdSetPlanAttrs = InferSchemaType<typeof metaAdSetPlanSchema>;

export const MetaAdSetPlan =
  (mongoose.models.MetaAdSetPlan as mongoose.Model<MetaAdSetPlanAttrs>) ||
  mongoose.model<MetaAdSetPlanAttrs>(
    "MetaAdSetPlan",
    metaAdSetPlanSchema,
    "meta_ad_set_plans",
  );
