import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { POLICY_STATUS_VALUES } from "./enums";

// ─────────────────────────────────────────────────────────────────────────────
// The ad copy for one Pipeline: the headlines and descriptions we will send as
// a Responsive Search Ad.
//
// THIS IS OUR OWN CONTENT, NOT GOOGLE'S. Every string here was generated or
// edited on our side and sent TO Google, so none of it is subject to §3.5's
// platform-data rules — which is exactly why `ad_strength`, per-asset
// performance labels and anything else Google computes ABOUT this copy is
// deliberately absent (§3.5.2 classes those TRANSIENT).
//
// `groundedness` IS STORED, and it is the one field worth arguing about. It is
// our own verdict about our own text, and it is stored because the merchant is
// shown it and because a claim that passed review at generation time must not
// silently appear to have passed a review that never ran. It holds a verdict
// and the count of claims checked — never the evidence text, which would be a
// second copy of scraped page content.
//
// UNIQUE ON `{workspaceId, pipelineId}`: one copy set per pipeline. The
// reference makes `ad_copy.pipelineId` unique on its own, which is safe there
// and here (pipeline ids are UUIDs) — but CLAUDE.md requires that judgement per
// index, and including the tenant costs nothing and makes the index also serve
// the per-workspace read.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A finding against one line, as the reviewer produced it.
 *
 * A strict subdocument rather than Mixed: these are READ by the UI and by the
 * mismatch guard, and a shape nothing validates is how a verdict about one
 * attempt ends up stored beside another attempt's text.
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

const adCopySchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  workspaceId: { type: String, required: true, ref: "Workspace", index: true },
  pipelineId: { type: String, required: true, ref: "Pipeline", index: true },

  /**
   * RSA assets. Length limits (30 / 90) are enforced by `lib/copy/rsa.ts`
   * BEFORE a write and again before the mutate, because Google rejects the
   * whole ad on one over-long asset and a rejected launch after a merchant has
   * approved copy is the worst place to discover it.
   */
  headlines: { type: [String], required: true, default: () => [] },
  descriptions: { type: [String], required: true, default: () => [] },
  /**
   * Local store visits (Performance Max) only: 1–5 long headlines of up to 90
   * characters. Absent on every other campaign type, so a row written before
   * this field existed reads as "none" — which blocks a Performance Max launch
   * with a stated reason rather than claiming text that is not there.
   */
  longHeadlines: { type: [String], default: undefined },

  /** Which assets a human edited, so regeneration never overwrites their work. */
  editedHeadlineIndexes: { type: [Number], required: true, default: () => [] },
  editedDescriptionIndexes: { type: [Number], required: true, default: () => [] },

  /**
   * Our own groundedness verdict. Counts and a verdict, never the evidence.
   *
   * `unknown` when no check has run — and per the project rule it BLOCKS
   * NOTHING and CONCLUDES NOTHING. A pipeline whose copy has not been reviewed
   * is not a pipeline whose copy failed review.
   */
  groundedness: {
    type: new Schema(
      {
        verdict: { type: String, enum: ["grounded", "flagged", "blocked", "unknown"], required: true },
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
  // OUR OWN VERDICT ABOUT OUR OWN TEXT, which is why it is stored at all —
  // §3.5's platform-data rules cover what Google computes ABOUT this copy
  // (`ad_strength`, per-asset performance labels), and none of that is here.
  //
  // `unknown` is the default and it BLOCKS NOTHING AND CONCLUDES NOTHING: copy
  // that has not been reviewed is not copy that failed review. The same rule
  // `groundedness.verdict` above already follows.
  policyStatus: { type: String, enum: POLICY_STATUS_VALUES, required: true, default: "unknown" },

  /**
   * Findings against SPECIFIC lines of the copy stored beside them.
   *
   * The invariant is enforced at the write, not trusted: `verdictMismatches`
   * refuses to save a document whose issues quote text the document does not
   * hold. The reference shipped without that check and stored a verdict
   * complaining about headlines that had already been replaced.
   */
  policyIssues: { type: [policyIssueSchema], default: undefined },

  /** How many draft/review rounds produced the copy above. */
  policyAttempts: { type: Number, required: true, default: 0 },

  policySummary: { type: String, default: undefined },
  /**
   * A heuristic read on the copy's craft — NOT a performance prediction. The
   * reasoning is stored with it so the merchant is never shown a bare verdict.
   */
  policyQualityRating: { type: String, default: undefined },
  policyQualityReasoning: { type: String, default: undefined },

  /** The media-buyer hygiene checklist. Informational; only some of it gates. */
  policyPerformanceChecks: { type: [performanceCheckSchema], default: undefined },

  /**
   * Every attempt's verdict, append-only.
   *
   * `Mixed` because each entry nests its own issues and checks arrays, and call
   * sites already treat the log as an opaque audit blob. It is written by this
   * app about this app's own output, so nothing in it is platform data.
   */
  policyHistory: { type: Schema.Types.Mixed, default: undefined },

  /** When the stored verdict was produced. Absent means no review has run. */
  policyCheckedAt: { type: Date, default: undefined },

  // ── the CAMPAIGN'S EXTENSIONS, reviewed separately ────────────────────────
  //
  // Sitelinks, callouts and structured snippets are campaign-wide in both copy
  // models, so their verdict lives here in BOTH — it is the one document that
  // exists once per campaign. Kept in its own `asset*` namespace rather than
  // folded into the fields above, because those describe the RSA and a
  // merchant reading "manual review" needs to know WHICH of the two it is
  // about. On a group-based campaign the RSA fields above stay `unknown` and
  // these are the only ones a review writes here.
  //
  // `assetReviewFingerprint` plays exactly the role `reviewFingerprint` does on
  // `AdGroupCopy`: it records which assets the verdict described, so editing
  // one makes the verdict read stale rather than silently continuing to apply.
  assetPolicyStatus: { type: String, enum: POLICY_STATUS_VALUES, required: true, default: "unknown" },
  assetPolicyIssues: { type: [policyIssueSchema], default: undefined },
  assetPolicySummary: { type: String, default: undefined },
  assetPolicyCheckedAt: { type: Date, default: undefined },
  assetReviewFingerprint: { type: String, default: undefined },

  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

adCopySchema.index({ workspaceId: 1, pipelineId: 1 }, { unique: true });

export type AdCopyAttrs = InferSchemaType<typeof adCopySchema>;

export const AdCopy =
  (mongoose.models.AdCopy as mongoose.Model<AdCopyAttrs>) ||
  mongoose.model<AdCopyAttrs>("AdCopy", adCopySchema, "ad_copy");
