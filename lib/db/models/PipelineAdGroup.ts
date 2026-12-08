import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { LISTING_DIMENSION_VALUES } from "./enums";

// ─────────────────────────────────────────────────────────────────────────────
// A PLANNED ad group — what we intend to create, before anything reaches Google.
//
// DISTINCT FROM `CampaignAdGroup`, WHICH IS THE LAUNCHED ONE. That separation is
// the same one the whole schema already makes between "the settings WE sent" and
// "the ids of what Google created": this row exists from the moment the keyword
// planner proposes a grouping, survives the merchant renaming and re-splitting
// it, and may never be launched at all. `CampaignAdGroup` only ever exists for
// something that does exist on a merchant's account.
//
// Collapsing the two would mean a pre-launch row carrying a required
// `googleAdGroupId` — so either the field becomes optional (and every reader has
// to ask "is this real yet?") or the plan cannot be stored. The reference has no
// pre-launch ad-group row at all and rebuilds the grouping from the keyword rows
// on every read, which is why its ad-group names could not be edited without
// re-running the planner.
//
// ── ONE SHAPE, THREE CAMPAIGN TYPES ──
//
// A Search ad group is keywords + an RSA. A Shopping ad group is a listing-group
// subdivision over the merchant's feed and NO keywords. A Performance Max asset
// group is assets and audience signals. The fields that only apply to one type
// are optional and are validated by the plan builder for the type in hand, not by
// this schema — a Mongoose validator cannot see `pipeline.campaignType`, so a
// required-if here would either be wrong or would be a second, drifting copy of
// the rule in `lib/google-ads/campaign-plan.ts`.
// ─────────────────────────────────────────────────────────────────────────────

const pipelineAdGroupSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  workspaceId: { type: String, required: true, ref: "Workspace", index: true },
  pipelineId: { type: String, required: true, ref: "Pipeline", index: true },

  /**
   * The merchant-visible name, and the name we send. Google rejects a duplicate
   * ad-group name within a campaign — the reference hit exactly that on a launch
   * retry ("AdGroup with the same name already exists") — so the unique index
   * below refuses it here first.
   */
  name: { type: String, required: true },

  /** Display order in the builder, so a re-render cannot reshuffle the plan. */
  position: { type: Number, required: true, default: 0 },

  /**
   * The Final URL for this group's ads. Null falls back to the pipeline's own
   * landing page. Validated by `assertPublicHttpUrl` before it is written AND
   * before every fetch — "before every persist" is why it is not only in the
   * fetcher.
   */
  finalUrl: { type: String, default: null },

  /**
   * A per-ad-group daily budget cap in micros, when the merchant set one.
   *
   * Google has no per-ad-group budget; this is OUR OWN allocation figure, used by
   * the budget check to say whether the campaign budget can actually feed this
   * many groups. Stored so the check is reproducible, and NEVER sent in a mutate —
   * a field that looks like a Google setting and is not is exactly the kind of
   * thing that gets wired to a transport by a later refactor, so it is named for
   * what it is.
   */
  budgetShareMicros: { type: Number, default: undefined },

  // ── Shopping only ────────────────────────────────────────────────────────

  /**
   * How this Shopping ad group subdivides the feed. `all_products` is the single
   * root every Shopping ad group must have; the others are Google's own
   * `listing_group_filter` dimensions.
   */
  listingDimension: {
    type: String,
    enum: LISTING_DIMENSION_VALUES,
    default: undefined,
  },
  /**
   * The dimension VALUE this group is filtered to — e.g. the product type or the
   * custom label. Absent with `all_products`, required with anything else, and
   * that pairing is checked by the plan builder.
   *
   * THIS IS MERCHANT CENTER DATA WE WERE GIVEN, not data we read back: the
   * merchant chose it from their own feed. Storing the chosen VALUE is storing
   * our own configuration; storing the feed would not be (§3.5.2), and the feed
   * is not stored.
   */
  listingValue: { type: String, default: undefined },

  /** Manual CPC bid in micros for this group, when the strategy takes one. */
  cpcBidMicros: { type: Number, default: undefined },

  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

pipelineAdGroupSchema.index({ workspaceId: 1, pipelineId: 1, position: 1 });
pipelineAdGroupSchema.index(
  { workspaceId: 1, pipelineId: 1, name: 1 },
  { unique: true },
);

export type PipelineAdGroupAttrs = InferSchemaType<typeof pipelineAdGroupSchema>;

export const PipelineAdGroup =
  (mongoose.models.PipelineAdGroup as mongoose.Model<PipelineAdGroupAttrs>) ||
  mongoose.model<PipelineAdGroupAttrs>(
    "PipelineAdGroup",
    pipelineAdGroupSchema,
    "pipeline_ad_groups",
  );
