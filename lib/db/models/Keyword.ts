import mongoose, { Schema, type InferSchemaType } from "mongoose";
import {
  KEYWORD_MATCH_TYPE_VALUES,
  KEYWORD_SOURCE_VALUES,
  KEYWORD_VERDICT_VALUES,
  KEYWORD_PRIORITY_VALUES,
  KEYWORD_FUNNEL_VALUES,
} from "./enums";

// ─────────────────────────────────────────────────────────────────────────────
// One keyword in one Pipeline's plan.
//
// THE METRICS HERE ARE FROM A MERCHANT-UPLOADED KEYWORD PLANNER CSV OR THE
// WORKSPACE'S OWN RESEARCHED POOL, NOT FROM A GOOGLE ADS API READ, and that
// distinction is register item **V6** — whose status is OPEN. Both reference
// projects store these rows; this project keeps the behaviour and treats the
// retention window as PROVISIONAL, which is what the register's "meanwhile"
// says to do. Every metric field is therefore OPTIONAL and nothing derives a
// decision from its absence: "unset is never zero" (a keyword with no volume
// data is not a keyword with zero searches).
//
// `source` records WHERE a row came from, because that is what makes the V6
// question answerable later without re-deriving it — a `planner` row is subject
// to V6, a `manual` row is the merchant's own text and is not. It is also what
// makes the four research sources COEXIST: each has its own delete scope in
// `lib/keywords/keyword-source.ts` and the scopes are mutually disjoint. The
// reference shipped without that and a CSV upload silently wiped an AI run.
//
// NO RAW SEARCH TERMS EVER LAND HERE (decision D8, register item V4). A search
// term is a query a real person typed; a keyword is something we or the
// merchant chose to bid on. Search-term mining is a live read whose only
// persisted output is the normalized applied/dismissed decision.
//
// ── THE CLASSIFICATION FIELDS ARE OUR OWN JUDGEMENT, NOT GOOGLE'S ──
//
// `verdict`, `priorityScore`, `priorityLabel`, `funnelStage` and `excludeReason`
// are produced by `lib/keywords/analysis.ts` — our model reading our own rows.
// None of it is platform data, so none of §3.5's rules apply to it, and all of
// it is shown to the merchant with its reason attached. `verdict: "processing"`
// is a CLAIM rather than a verdict, and `analysisClaimedAt` is what makes an
// interrupted run reclaimable instead of permanently wedged.
//
// `enabled` AND `verdict` ARE SEPARATE AND MUST AGREE. `enabled` is what
// actually launches; `verdict` is what the UI counts and labels. The reference
// let them disagree and that WAS the bug: ticking a reserved keyword set the
// launch flag and left the verdict at REVIEW, so the ad group went on reporting
// "0 included" for a keyword that was in the campaign. `statusForInclusion` in
// `lib/keywords/launch-set.ts` is the one function that keeps them in step.
// ─────────────────────────────────────────────────────────────────────────────

const keywordSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  workspaceId: { type: String, required: true, ref: "Workspace", index: true },
  pipelineId: { type: String, required: true, ref: "Pipeline", index: true },

  /** Normalized by `lib/keywords/match-types.ts` before it is written. */
  text: { type: String, required: true },
  matchType: { type: String, enum: KEYWORD_MATCH_TYPE_VALUES, required: true },

  /** `planner` and `store` rows are subject to register item V6; others are not. */
  source: { type: String, enum: KEYWORD_SOURCE_VALUES, required: true, default: "manual" },

  /**
   * A row recording what research was BUILT FROM, not a keyword to bid on.
   *
   * Seed rows are persisted so a merchant can see the terms the expansion ran
   * on. They are NEVER launchable and never classified — the reference omitted
   * that guard and ten onboarding seed terms reached a live campaign and founded
   * an unwanted "General" ad group. `launchableScope` and `analyzableScope` both
   * exclude them, and `enabled` defaults false on a seed write.
   */
  isSeed: { type: Boolean, required: true, default: false },

  /**
   * Optional Keyword Planner figures. Absent means NOT MEASURED, never zero.
   * `avgMonthlySearches: 0` is a real Google answer ("no measurable volume")
   * and is a different fact from the field being missing.
   */
  avgMonthlySearches: { type: Number, default: undefined },
  competition: { type: String, default: undefined },
  competitionIndex: { type: Number, default: undefined },
  topOfPageBidLowMicros: { type: Number, default: undefined },
  topOfPageBidHighMicros: { type: Number, default: undefined },
  /** Keyword Planner trend columns, stored verbatim as the strings they are. */
  trend3m: { type: String, default: undefined },
  trendYoy: { type: String, default: undefined },

  // ── our own classification ────────────────────────────────────────────────

  /** Absent means NOT YET CLASSIFIED, which concludes nothing about the row. */
  verdict: { type: String, enum: KEYWORD_VERDICT_VALUES, default: undefined },
  /** Set with `verdict: "processing"`; a stale claim is reclaimable. */
  analysisClaimedAt: { type: Date, default: undefined },
  priorityScore: { type: Number, default: undefined },
  priorityLabel: { type: String, enum: KEYWORD_PRIORITY_VALUES, default: undefined },
  funnelStage: { type: String, enum: KEYWORD_FUNNEL_VALUES, default: undefined },
  /** Why a row is excluded or reserved. Always stated, never implied. */
  excludeReason: { type: String, default: undefined },

  /**
   * Whether this keyword is in the launch set.
   *
   * DEFAULTS FALSE, unlike the reference's `passedFilter`, which defaults true.
   * That default is why a forgotten field made a row silently launchable there.
   * Here nothing launches until something decides it should.
   */
  enabled: { type: Boolean, required: true, default: false },

  /**
   * The ad group this keyword belongs to — OUR id, not Google's, and the
   * grouping is decided before launch by `lib/keywords/ad-group-plan.ts`.
   * Null means "not yet grouped", which is a different fact from "ungrouped".
   */
  adGroupId: { type: String, default: null },
  /**
   * The ad group's NAME as planned, kept alongside the id so a plan can exist
   * before any `PipelineAdGroup` row does — the planner names groups, the user
   * edits them, and only then are the rows written.
   */
  adGroupName: { type: String, default: null },

  /** The Final URL resolved for this keyword's group, when one was resolved. */
  landingPageUrl: { type: String, default: null },

  createdAt: { type: Date, required: true, default: Date.now },
});

// The plan, read per pipeline, ordered by the figure the planner ranks on.
keywordSchema.index({ workspaceId: 1, pipelineId: 1, avgMonthlySearches: -1 });
// The analysis claim query: "this pipeline's unclassified, non-seed rows".
// Both the claim and the pending count read it, so it is one index for both.
keywordSchema.index({ workspaceId: 1, pipelineId: 1, isSeed: 1, verdict: 1 });
// The delete scopes in lib/keywords/keyword-source.ts are all `{workspace,
// pipeline, source}` — one index so replacing one source never scans the rest.
keywordSchema.index({ workspaceId: 1, pipelineId: 1, source: 1 });
// UNIQUE PER PIPELINE, and `workspaceId` is in the key deliberately.
//
// `ad_copy.pipelineId` is safe unique-on-its-own in the reference because
// pipeline ids are UUIDs — but CLAUDE.md requires that conclusion PER INDEX
// rather than as a default, and here the answer is different: this index also
// serves the per-workspace read above, and putting the tenant first means one
// index does both jobs. A duplicate `{text, matchType}` in one pipeline is a
// Google rejection ("keyword already exists"), so the database refuses it first.
keywordSchema.index(
  { workspaceId: 1, pipelineId: 1, text: 1, matchType: 1 },
  { unique: true },
);

export type KeywordAttrs = InferSchemaType<typeof keywordSchema>;

export const Keyword =
  (mongoose.models.Keyword as mongoose.Model<KeywordAttrs>) ||
  mongoose.model<KeywordAttrs>("Keyword", keywordSchema, "keywords");
