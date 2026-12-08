import mongoose, { Schema, type InferSchemaType } from "mongoose";
import {
  KEYWORD_MATCH_TYPE_VALUES,
  NEGATIVE_LEVEL_VALUES,
  NEGATIVE_SOURCE_VALUES,
} from "./enums";

// ─────────────────────────────────────────────────────────────────────────────
// A negative keyword: a query this campaign must NOT be matched to.
//
// ITS OWN COLLECTION, NOT A FLAG ON `Keyword`. A negative is not a keyword with
// a boolean flipped — it has no volume, no bid, no verdict, no funnel stage, no
// ad group membership in the same sense, and it attaches at a DIFFERENT Google
// resource (`campaignCriterion` at campaign level, `adGroupCriterion` at ad-group
// level). Folding it into `Keyword` would make every read of the positive plan
// carry a `negative: false` clause, and the one place that forgot it would put a
// negative into the ad the merchant is about to launch.
//
// ── THE SELF-BLOCKING FIREWALL IS THE WHOLE REASON THIS IS A MODEL ──
//
// A negative that matches one of the campaign's OWN positive keywords silently
// switches that keyword off inside Google. Nothing reports it: the keyword still
// exists, still shows as enabled, and simply never serves. That asymmetry —
// a wrong negative is SILENT and unrecoverable without noticing it, while a
// missing negative merely costs some spend that shows up in a report — is why
// `lib/keywords/negatives.ts` refuses a self-blocking negative outright rather
// than warning about it, and why the refusal is checked again at launch.
//
// `source` distinguishes a negative the merchant typed from one we generated, so
// a generated suggestion is never presented as the merchant's own decision.
// ─────────────────────────────────────────────────────────────────────────────

const negativeKeywordSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  workspaceId: { type: String, required: true, ref: "Workspace", index: true },
  pipelineId: { type: String, required: true, ref: "Pipeline", index: true },

  /** Normalized by `lib/keywords/match-types.ts` before it is written. */
  text: { type: String, required: true },

  /**
   * Negatives support the same three match types, and the semantics DIFFER from
   * the positive side: a negative broad-match keyword blocks only queries
   * containing every one of its words, in any order, and does NOT expand to
   * synonyms or close variants the way a positive broad keyword does. Defaulting
   * to `phrase` would be a guess about intent, so the caller always states it.
   */
  matchType: { type: String, enum: KEYWORD_MATCH_TYPE_VALUES, required: true },

  level: { type: String, enum: NEGATIVE_LEVEL_VALUES, required: true, default: "campaign" },

  /**
   * Set only when `level` is `ad_group`. Our own id. A row with `level:
   * "ad_group"` and no `adGroupId` is a row nothing can send, so the repository
   * refuses to write one rather than letting it fail at the mutate.
   */
  adGroupId: { type: String, default: null },

  source: { type: String, enum: NEGATIVE_SOURCE_VALUES, required: true, default: "manual" },

  /** Why this negative was suggested. Present on generated rows, stated to the user. */
  reason: { type: String, default: undefined },

  createdAt: { type: Date, required: true, default: Date.now },
});

negativeKeywordSchema.index({ workspaceId: 1, pipelineId: 1, createdAt: -1 });
// A duplicate negative is a Google rejection, so the database refuses it first.
// `level` and `adGroupId` are in the key because the SAME text at campaign level
// and at ad-group level are two different, both-legal criteria.
negativeKeywordSchema.index(
  { workspaceId: 1, pipelineId: 1, level: 1, adGroupId: 1, text: 1, matchType: 1 },
  { unique: true },
);

export type NegativeKeywordAttrs = InferSchemaType<typeof negativeKeywordSchema>;

export const NegativeKeyword =
  (mongoose.models.NegativeKeyword as mongoose.Model<NegativeKeywordAttrs>) ||
  mongoose.model<NegativeKeywordAttrs>(
    "NegativeKeyword",
    negativeKeywordSchema,
    "negative_keywords",
  );
