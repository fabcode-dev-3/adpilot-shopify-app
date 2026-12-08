import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { POLICY_STATUS_VALUES } from "./enums";

// ─────────────────────────────────────────────────────────────────────────────
// The ad copy for ONE planned ad group: the headlines and descriptions that
// group's own Responsive Search Ad will be built from.
//
// ── WHY THIS IS NOT A FIELD ON `AdCopy` ──
//
// `AdCopy` is unique on `{workspaceId, pipelineId}` — one copy set per campaign,
// which is what `assembleLaunchPlan` reads today and why every ad group in a
// launched campaign currently carries the SAME ad. An ad group exists to match
// an ad to a search theme, and a campaign whose three groups all say the same
// thing is three groups' worth of structure doing one group's work.
//
// It is a separate COLLECTION rather than an array on `AdCopy` for the reason
// the reference project records the hard way: its per-group policy verdicts had
// to live apart from its campaign-level ones because a stored verdict must
// quote the copy saved beside it, and one document holding several attempts'
// text cannot keep that straight. One row per group, one verdict per row.
//
// ── IDENTITY IS `PipelineAdGroup._id`, NEVER THE NAME ──
//
// The reference keys per-group copy on the group's NAME, and records what that
// costs: a rename orphans the draft and its review, silently, because the group
// is still on screen. This project has a real ad-group row with a real id, and
// since the id now SURVIVES a plan re-save (see `replaceAdGroupPlan`), keying on
// it is both stable and unambiguous. A renamed group keeps its copy; a group
// that is genuinely removed and re-added is a different group and starts empty,
// which is the honest answer rather than a name collision inheriting somebody
// else's ad.
//
// ── EVERY STRING HERE IS OURS ──
//
// Generated or edited on our side and sent TO Google, so none of it is subject
// to §3.5's platform-data rules — which is exactly why `ad_strength` and Google's
// per-asset performance labels are deliberately absent, as they are on `AdCopy`.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A finding against one line, as a reviewer produced it.
 *
 * The same strict subdocument `AdCopy` uses, and strict for the same reason:
 * these are read by the UI and compared against the copy stored beside them, and
 * a shape nothing validates is how a verdict about one attempt ends up stored
 * next to another attempt's text.
 */
const policyIssueSchema = new Schema(
  {
    field: { type: String, required: true },
    index: { type: Number, required: true },
    text: { type: String, required: true },
    reason: { type: String, required: true },
    severity: { type: String, required: true },
  },
  { _id: false },
);

const performanceCheckSchema = new Schema(
  {
    check: { type: String, required: true },
    passed: { type: Boolean, required: true },
    note: { type: String, required: true },
  },
  { _id: false },
);

const adGroupCopySchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  workspaceId: { type: String, required: true, ref: "Workspace" },
  pipelineId: { type: String, required: true, ref: "Pipeline" },
  /** The planned ad group this copy belongs to. Stable across a plan re-save. */
  adGroupId: { type: String, required: true, ref: "PipelineAdGroup" },

  /**
   * RSA assets for this group. Limits (30 / 90) are enforced by
   * `lib/copy/rsa.ts` before a write and again before the mutate, because Google
   * rejects the whole ad on one over-long asset.
   */
  headlines: { type: [String], required: true, default: () => [] },
  descriptions: { type: [String], required: true, default: () => [] },

  /** Which assets a human edited, so regeneration never overwrites their work. */
  editedHeadlineIndexes: { type: [Number], required: true, default: () => [] },
  editedDescriptionIndexes: { type: [Number], required: true, default: () => [] },

  /**
   * Our own groundedness verdict — counts and a verdict, never the evidence.
   *
   * `unknown` when no check has run, and per the standing rule it BLOCKS NOTHING
   * AND CONCLUDES NOTHING: copy nothing has looked at is not copy that failed.
   */
  groundedness: {
    type: new Schema(
      {
        verdict: {
          type: String,
          enum: ["grounded", "flagged", "blocked", "unknown"],
          required: true,
        },
        claimsChecked: { type: Number, required: true, default: 0 },
        claimsBlocked: { type: Number, required: true, default: 0 },
        checkedAt: { type: Date, default: undefined },
      },
      { _id: false },
    ),
    default: undefined,
  },

  // ── the policy review ─────────────────────────────────────────────────────
  //
  // THE FIELDS EXIST; NOTHING WRITES THEM YET. Per-group policy review is its
  // own phase. They are declared now because the review has to land on the row
  // it judged, and because a schema that gains them later is a schema whose
  // existing rows Mongoose will silently drop the new paths from (the
  // verify-and-repair trap this project has recorded four times).
  //
  // `unknown` is the default and it blocks nothing, exactly as on `AdCopy`.
  policyStatus: { type: String, enum: POLICY_STATUS_VALUES, required: true, default: "unknown" },
  policyIssues: { type: [policyIssueSchema], default: undefined },
  policyAttempts: { type: Number, required: true, default: 0 },
  policySummary: { type: String, default: undefined },
  policyQualityRating: { type: String, default: undefined },
  policyQualityReasoning: { type: String, default: undefined },
  policyPerformanceChecks: { type: [performanceCheckSchema], default: undefined },
  policyHistory: { type: Schema.Types.Mixed, default: undefined },
  policyCheckedAt: { type: Date, default: undefined },

  /**
   * THE FINGERPRINT OF THE TEXT THE STORED VERDICT DESCRIBES.
   *
   * Not the fingerprint of the current copy — the fingerprint of the copy that
   * was REVIEWED. A review writes it; a save and a regeneration deliberately do
   * not. That asymmetry is the whole mechanism: comparing it against a
   * fingerprint computed from the current `headlines`/`descriptions` is what
   * makes "this verdict is out of date" a fact rather than a guess, and it means
   * an edit self-invalidates its review without anything having to remember to
   * clear a field.
   *
   * Absent means no review has run. See `lib/copy/copy-fingerprint.ts`.
   */
  reviewFingerprint: { type: String, default: undefined },

  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

// ONE COPY SET PER AD GROUP, refused by the database rather than by application
// logic. The tenant leads the key, so it also serves every read this collection
// has — `{workspaceId}` and `{workspaceId, pipelineId}` are both prefixes of it.
// No single-field `index: true` is declared for that reason: a redundant
// `pipelineId_1` would only make an UNTENANTED cross-workspace read fast, which
// is the one query shape this project does not want to be cheap.
adGroupCopySchema.index({ workspaceId: 1, pipelineId: 1, adGroupId: 1 }, { unique: true });

export type AdGroupCopyAttrs = InferSchemaType<typeof adGroupCopySchema>;

export const AdGroupCopy =
  (mongoose.models.AdGroupCopy as mongoose.Model<AdGroupCopyAttrs>) ||
  mongoose.model<AdGroupCopyAttrs>("AdGroupCopy", adGroupCopySchema, "ad_group_copy");
