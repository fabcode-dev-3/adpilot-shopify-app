import mongoose, { Schema, type InferSchemaType } from "mongoose";

// ─────────────────────────────────────────────────────────────────────────────
// SAVED META INSIGHTS — bounded, derived aggregates of one launched campaign.
//
// §3.5.2 classes "campaign metric aggregates per window" as PERSIST (derived,
// bounded). These rows are exactly that: per-day and per-window COUNTERS for a
// campaign, its ad sets and its ads, in the ad account's own currency and
// timezone. No raw response is stored, no demographic breakdown (V7), no
// per-person data. Retention: 13 months (D2), by the retention sweep and a TTL
// floor on `date`.
//
// Ratios (CTR, CPC, CPM, CPA, ROAS, frequency) are NOT stored — they are worked
// out from these counters when read, so a stored ratio can never disagree with
// the numbers it came from.
//
// ── TWO GRAINS ──
//
//   day     one row per object per date — the trend line and the ad-set/ad tables.
//   window  one row per object per 7/14/30-day window — REACH, which is not
//           additive across days, so it has to be read for the window as a whole.
// ─────────────────────────────────────────────────────────────────────────────

const metaInsightSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },
  workspaceId: { type: String, required: true, ref: "Workspace" },
  /** Our `MetaCampaign._id` — never Meta's id alone. */
  campaignId: { type: String, required: true, ref: "MetaCampaign" },
  metaPipelineId: { type: String, required: true, ref: "MetaPipeline" },

  level: { type: String, enum: ["campaign", "adset", "ad"], required: true },
  grain: { type: String, enum: ["day", "window"], required: true },
  /** Meta's id of the campaign / ad set / ad the row describes. */
  objectId: { type: String, required: true },
  objectName: { type: String, default: null },
  /** For an ad: the ad set it belongs to. */
  parentId: { type: String, default: null },
  parentName: { type: String, default: null },

  /** `YYYY-MM-DD` for a day row; `last_7d` / `last_14d` / `last_30d` for a window row. */
  periodKey: { type: String, required: true },
  /** The inclusive range the row covers, in the account's timezone. */
  since: { type: String, required: true },
  until: { type: String, required: true },
  /** The retention anchor: the covered day (UTC midnight), or the fetch time for a window. */
  date: { type: Date, required: true },

  currencyCode: { type: String, required: true },
  timeZone: { type: String, required: true },
  attributionSetting: { type: String, required: true },

  spendMicros: { type: Number, default: null },
  impressions: { type: Number, default: null },
  reach: { type: Number, default: null },
  clicks: { type: Number, default: null },
  linkClicks: { type: Number, default: null },
  purchases: { type: Number, default: null },
  purchaseValueMicros: { type: Number, default: null },
  purchaseActionType: { type: String, default: null },

  syncBatchId: { type: String, required: true },
  fetchedAt: { type: Date, required: true },
});

// ONE row per object per period — a refresh UPSERTS onto it, so a repeated
// refresh is idempotent rather than a second copy of the same day.
metaInsightSchema.index(
  { workspaceId: 1, campaignId: 1, level: 1, grain: 1, objectId: 1, periodKey: 1 },
  { unique: true },
);
metaInsightSchema.index({ workspaceId: 1, campaignId: 1, grain: 1, level: 1, since: 1 });
metaInsightSchema.index({ workspaceId: 1, date: 1 });
// The floor under the 13-month sweep (D2), matching `campaign_reports`.
metaInsightSchema.index({ date: 1 }, { expireAfterSeconds: 396 * 24 * 60 * 60 });

export type MetaInsightAttrs = InferSchemaType<typeof metaInsightSchema>;

export const MetaInsight =
  (mongoose.models.MetaInsight as mongoose.Model<MetaInsightAttrs>) ||
  mongoose.model<MetaInsightAttrs>("MetaInsight", metaInsightSchema, "meta_insights");

// ── the last refresh, per campaign ─────────────────────────────────────────

const metaInsightSyncSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },
  workspaceId: { type: String, required: true, ref: "Workspace" },
  campaignId: { type: String, required: true, ref: "MetaCampaign" },
  metaPipelineId: { type: String, required: true, ref: "MetaPipeline" },

  /** When the last refresh finished (complete, partial or failed). */
  attemptedAt: { type: Date, required: true },
  /** When the last refresh that wrote ANY rows finished. Null until one has. */
  fetchedAt: { type: Date, default: null },
  outcome: { type: String, enum: ["complete", "partial", "failed"], required: true },
  /** Which parts did not complete, and the classified reason for each. */
  failures: {
    type: [{ part: { type: String, required: true }, code: { type: String, required: true } }],
    default: [],
  },
  /** A read hit the page ceiling, so some rows were not read. */
  truncated: { type: Boolean, default: false },

  /** The range the last successful read covered, in the account's timezone. */
  since: { type: String, default: null },
  until: { type: String, default: null },
  currencyCode: { type: String, default: null },
  timeZone: { type: String, default: null },
  attributionSetting: { type: String, default: null },

  /** Meta's `effective_status` from the last successful status read. Display only. */
  effectiveStatus: { type: String, default: null },
  syncBatchId: { type: String, default: null },
});

metaInsightSyncSchema.index({ workspaceId: 1, campaignId: 1 }, { unique: true });

export type MetaInsightSyncAttrs = InferSchemaType<typeof metaInsightSyncSchema>;

export const MetaInsightSync =
  (mongoose.models.MetaInsightSync as mongoose.Model<MetaInsightSyncAttrs>) ||
  mongoose.model<MetaInsightSyncAttrs>("MetaInsightSync", metaInsightSyncSchema, "meta_insight_syncs");
