import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { OPTIMIZER_ACTION_VALUES } from "./enums";

// ─────────────────────────────────────────────────────────────────────────────
// ONE OPTIMIZER RUN. The record of what was looked at and what was concluded.
//
// ── THIS IS AN EVIDENCE TRAIL, NOT AN INSTRUCTION QUEUE ──
//
// Decision **D1** governs this collection: the stop-loss condition is
// EVALUATED and REPORTED, and a campaign is never auto-paused. So a row here
// says "on this date, over this window, these were the figures and this was the
// conclusion" — it is never read back as something to apply, and there is no
// apply path in this build for it to feed.
//
// `actionTaken` is therefore `reported` on every row this app writes. The wider
// union exists for the reason recorded on `OPTIMIZER_ACTION_VALUES`.
//
// ── WHY THE FIGURES ARE COPIED ONTO THE ROW ──
//
// A run's conclusion is only checkable against the numbers it actually saw.
// `campaign_reports` is swept at 13 months and a re-sync legitimately UPDATES a
// day, so pointing at it would let the evidence behind a stored conclusion
// change after the fact. These five counters are the window totals as the run
// read them, frozen.
//
// ── ABSENCE IS NOT ZERO, HERE TOO ──
//
// Every counter is optional. A run over a window with nothing read records no
// spend rather than a spend of zero, which is the same distinction
// `CampaignReport` exists to defend one level down.
// ─────────────────────────────────────────────────────────────────────────────

const optimizerLogSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  workspaceId: { type: String, required: true, ref: "Workspace", index: true },
  campaignId: { type: String, required: true, ref: "Campaign", index: true },

  /** When the run happened. The ordering key, and the retention anchor. */
  ranAt: { type: Date, required: true, default: Date.now },

  /** The window it judged, as account-local `YYYY-MM-DD`. */
  windowFrom: { type: String, required: true },
  windowTo: { type: String, required: true },
  /** Days in the window that actually carried a stored row. */
  daysWithData: { type: Number, required: true, default: 0 },

  // The window totals, as this run read them. See the header.
  impressions: { type: Number, default: undefined },
  clicks: { type: Number, default: undefined },
  costMicros: { type: Number, default: undefined },
  conversions: { type: Number, default: undefined },
  conversionValueMicros: { type: Number, default: undefined },

  /**
   * What the run DID. `reported` on every row this build writes — see the
   * header and D1.
   */
  actionTaken: {
    type: String,
    enum: OPTIMIZER_ACTION_VALUES,
    required: true,
    default: "reported",
  },

  /** How many deterministic findings the run produced, by severity. */
  findingCount: { type: Number, required: true, default: 0 },
  criticalCount: { type: Number, required: true, default: 0 },

  /**
   * The run's own sentence, in the analysis layer's words.
   *
   * Stored rather than recomputed on read: the thresholds can change, and a log
   * row that silently re-narrates itself under new rules is not a log.
   */
  summary: { type: String, required: true },

  /** The findings' headline titles, capped — the detail lives in the analysis. */
  findingTitles: { type: [String], required: true, default: () => [] },

  createdAt: { type: Date, required: true, default: Date.now },
});

// The only read: "this campaign's runs, newest first".
optimizerLogSchema.index({ workspaceId: 1, campaignId: 1, ranAt: -1 });
// D2's 13 months, enforced by Mongo as well as by the sweep — the same
// belt-and-braces `CampaignReport` carries, and the same 396-day floor.
optimizerLogSchema.index({ ranAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 396 });

export type OptimizerLogAttrs = InferSchemaType<typeof optimizerLogSchema>;

export const OptimizerLog =
  (mongoose.models.OptimizerLog as mongoose.Model<OptimizerLogAttrs>) ||
  mongoose.model<OptimizerLogAttrs>("OptimizerLog", optimizerLogSchema, "optimizer_logs");
