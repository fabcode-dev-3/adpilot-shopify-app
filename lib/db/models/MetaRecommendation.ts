import mongoose, { Schema, type InferSchemaType } from "mongoose";

// ─────────────────────────────────────────────────────────────────────────────
// META RECOMMENDATIONS AND THE ANALYSIS THEY CAME FROM. ADVISORY ONLY.
//
// A recommendation is a PROPOSAL computed by deterministic rules from saved
// `meta_insights`. Its lifecycle:
//
//   pending ──approve──▶ approved     advisory types: the merchant agreed; NOTHING
//                                    is applied (no Meta action exists for them)
//          ──dismiss──▶ dismissed
//          ──refresh──▶ superseded   a newer analysis no longer proposes it
//          ──apply────▶ applying ──▶ applied   budget types only (Phase 3C): the
//                                 └─▶ failed   real Meta action ran / was refused
//
// `applying` is the atomic CLAIM: of two concurrent applies exactly one moves
// pending → applying. A stale claim (a crash mid-apply) is reclaimable after
// `APPLY_CLAIM_STALE_MS` — safe, because the budget path's own drift check
// refuses if a previous attempt did reach Meta.
//
// Every decision is an ATOMIC conditional update on `status: "pending"`, so two
// concurrent presses cannot both decide it.
//
// `fingerprint` is the rule + campaign + window + proposal, UNIQUE per campaign:
// the same facts on a later refresh are recognised rather than re-raised, and a
// decision already made is not asked again.
// ─────────────────────────────────────────────────────────────────────────────

export const META_RECOMMENDATION_STATUSES = [
  "pending",
  "approved",
  "dismissed",
  "superseded",
  "applying",
  "applied",
  "failed",
] as const;

const metaRecommendationSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },
  workspaceId: { type: String, required: true, ref: "Workspace" },
  campaignId: { type: String, required: true, ref: "MetaCampaign" },
  metaPipelineId: { type: String, required: true, ref: "MetaPipeline" },

  rule: { type: String, required: true },
  type: {
    type: String,
    enum: ["budget_change", "copy_update", "audience_review", "conversion_health"],
    required: true,
  },
  title: { type: String, required: true },
  rationale: { type: String, required: true },
  confidence: { type: String, enum: ["high", "medium", "low"], required: true },
  confidenceReason: { type: String, required: true },
  /** The figures the rule read — from the saved view, never from an AI. */
  metrics: { type: Schema.Types.Mixed, default: {} },
  proposedChange: {
    type: new Schema(
      {
        kind: { type: String, enum: ["daily_budget"], required: true },
        fromMicros: { type: Number, required: true },
        toMicros: { type: Number, required: true },
        factor: { type: Number, required: true },
      },
      { _id: false },
    ),
    default: null,
  },
  angle: { type: String, enum: ["social_proof", "benefit", null], default: null },
  windowSince: { type: String, default: null },
  windowUntil: { type: String, default: null },
  currencyCode: { type: String, default: null },
  fingerprint: { type: String, required: true },

  status: { type: String, enum: META_RECOMMENDATION_STATUSES, required: true, default: "pending" },
  decidedAt: { type: Date, default: null },
  decidedByUserId: { type: String, default: null },

  /** Phase 3C — the real action, for the types that have one. */
  applyStartedAt: { type: Date, default: null },
  appliedAt: { type: Date, default: null },
  /** What the action did (changed, from, to, currency, message) — from the action, never assumed. */
  applyResult: { type: Schema.Types.Mixed, default: null },
  /** Why it did not apply — the action's own classified code and sentence. */
  applyError: {
    type: new Schema({ code: { type: String, required: true }, message: { type: String, required: true } }, { _id: false }),
    default: null,
  },

  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

metaRecommendationSchema.index({ workspaceId: 1, campaignId: 1, fingerprint: 1 }, { unique: true });
metaRecommendationSchema.index({ workspaceId: 1, campaignId: 1, status: 1, createdAt: -1 });
metaRecommendationSchema.index({ workspaceId: 1, status: 1, updatedAt: 1 });

export type MetaRecommendationAttrs = InferSchemaType<typeof metaRecommendationSchema>;

export const MetaRecommendation =
  (mongoose.models.MetaRecommendation as mongoose.Model<MetaRecommendationAttrs>) ||
  mongoose.model<MetaRecommendationAttrs>("MetaRecommendation", metaRecommendationSchema, "meta_recommendations");

// ── the last analysis, per campaign ────────────────────────────────────────

const metaAnalysisSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },
  workspaceId: { type: String, required: true, ref: "Workspace" },
  campaignId: { type: String, required: true, ref: "MetaCampaign" },
  metaPipelineId: { type: String, required: true, ref: "MetaPipeline" },

  generatedAt: { type: Date, required: true },
  windowSince: { type: String, default: null },
  windowUntil: { type: String, default: null },
  /** When the figures analysed were read from Meta. */
  figuresFetchedAt: { type: Date, default: null },
  caveats: { type: [String], default: [] },
  indicators: {
    type: [{ tone: { type: String, enum: ["working_well", "needs_attention"], required: true }, text: { type: String, required: true } }],
    default: [],
  },
  skipped: {
    type: [
      {
        rule: { type: String, required: true },
        dataSufficiency: { type: String, enum: ["INSUFFICIENT_DATA", "NOT_AVAILABLE"], required: true },
        reason: { type: String, required: true },
      },
    ],
    default: [],
  },

  /** The prose summary, and whether it came from the model or the fixed template. */
  summary: { type: String, default: null },
  summarySource: { type: String, enum: ["ai", "fallback"], default: null },
  /** Why the model's summary was not used, when it was not. */
  summaryNote: { type: String, default: null },
  /** A hash of the fact sheet — an unchanged sheet reuses the summary, never re-pays for it. */
  factsFingerprint: { type: String, default: null },
});

metaAnalysisSchema.index({ workspaceId: 1, campaignId: 1 }, { unique: true });

export type MetaAnalysisAttrs = InferSchemaType<typeof metaAnalysisSchema>;

export const MetaAnalysis =
  (mongoose.models.MetaAnalysis as mongoose.Model<MetaAnalysisAttrs>) ||
  mongoose.model<MetaAnalysisAttrs>("MetaAnalysis", metaAnalysisSchema, "meta_analyses");
