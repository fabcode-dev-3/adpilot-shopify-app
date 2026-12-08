import mongoose, { Schema, type InferSchemaType } from "mongoose";

// ─────────────────────────────────────────────────────────────────────────────
// DERIVED PERFORMANCE AGGREGATES. One row per campaign per day.
//
// §3.5.2 classes "campaign metric aggregates per window" as PERSIST (derived,
// bounded) and raw GAQL rows as AVOID. So this document is the DERIVED result
// of a read, never the read: a small fixed set of counters for one day, and
// nothing else from the response survives.
//
// Retained **13 months** (D2) — "covers year-on-year comparison and nothing
// beyond it" — enforced by the retention sweep AND by a TTL index on `date`,
// which is the belt-and-braces §3.5.4 asks for on this collection specifically.
//
// THE DAY IS BUCKETED IN THE ACCOUNT'S OWN TIME ZONE, and that is why
// `GoogleAdsConnection.timeZone` is a required cached field rather than a
// nicety. A Vercel function runs in UTC; bucketing a merchant's day in UTC
// shifts every figure they compare against their own Google Ads UI. `date` is
// stored as the account-local `YYYY-MM-DD` STRING for exactly that reason — a
// `Date` would re-introduce a zone at every read.
//
// EVERY METRIC IS OPTIONAL AND ABSENCE IS NOT ZERO. A day we could not read is
// a day with no row, not a day with zero clicks: "a failed read is never a
// finding". A row that exists with `conversions: 0` is Google saying there were
// none, which is a different and much stronger statement.
//
// NOT HERE, DELIBERATELY: per-ad metrics, `ad_strength`, Quality Score
// components, product-level Shopping metrics, `geographic_view` city rows,
// individual conversion events and GCLIDs. §3.5.2 classes each TRANSIENT or
// AVOID, and the reference's own `OptimizerDecisionLog.subject` holding "a
// keyword, a search term, or a city" is the shape that does not come across
// (D8).
// ─────────────────────────────────────────────────────────────────────────────

const campaignReportSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  workspaceId: { type: String, required: true, ref: "Workspace", index: true },
  campaignId: { type: String, required: true, ref: "Campaign", index: true },

  /** Account-local `YYYY-MM-DD`. See the header for why it is a string. */
  dateKey: { type: String, required: true },

  /**
   * TTL ANCHOR, and the only reason a `Date` appears here at all. Set to the
   * account-local day's start as an instant so Mongo can expire the row; every
   * READ and every comparison uses `dateKey`.
   */
  date: { type: Date, required: true },

  impressions: { type: Number, default: undefined },
  clicks: { type: Number, default: undefined },
  costMicros: { type: Number, default: undefined },
  conversions: { type: Number, default: undefined },
  conversionValueMicros: { type: Number, default: undefined },

  /**
   * Spend-ranked, CAPPED per-keyword figures — §3.5.2's "spend-ranked capped
   * per-keyword metrics". Capped because an uncapped per-keyword dump for every
   * campaign for 13 months is a Google-data archive with no product
   * requirement, which §3.5.1 rule 3 prohibits.
   */
  topKeywords: {
    type: [
      new Schema(
        {
          text: { type: String, required: true },
          matchType: { type: String, required: true },
          impressions: { type: Number, default: undefined },
          clicks: { type: Number, default: undefined },
          costMicros: { type: Number, default: undefined },
          conversions: { type: Number, default: undefined },
        },
        { _id: false },
      ),
    ],
    required: true,
    default: () => [],
  },

  /** When we read it. Diagnostics; never used as a metric. */
  fetchedAt: { type: Date, required: true, default: Date.now },
});

// The read: "this campaign's days, newest first".
campaignReportSchema.index({ workspaceId: 1, campaignId: 1, dateKey: -1 });
// ONE row per campaign per day — so a re-sync UPDATES rather than appending a
// second, contradictory row for the same day.
campaignReportSchema.index({ workspaceId: 1, campaignId: 1, dateKey: 1 }, { unique: true });
// D2's 13 months, enforced by Mongo as well as by the sweep. 13 months of
// seconds; a calendar-exact boundary is the sweep's job, and this is the floor.
campaignReportSchema.index({ date: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 396 });

export type CampaignReportAttrs = InferSchemaType<typeof campaignReportSchema>;

export const CampaignReport =
  (mongoose.models.CampaignReport as mongoose.Model<CampaignReportAttrs>) ||
  mongoose.model<CampaignReportAttrs>(
    "CampaignReport",
    campaignReportSchema,
    "campaign_reports",
  );
