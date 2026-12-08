import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { CAMPAIGN_TYPE_VALUES, CAMPAIGN_STATUS_VALUES } from "./enums";

// ─────────────────────────────────────────────────────────────────────────────
// A LAUNCHED campaign: the Google ids of what we created, plus the settings WE
// sent. Nothing more.
//
// §3.5.2 classes platform RESOURCE IDS as PERSIST (plaintext config) and whole
// campaign objects, live status and raw GAQL rows as AVOID/TRANSIENT. So this
// document is a POINTER, not a copy: it holds the ids needed to address the
// campaign on a merchant's account and the parameters we chose, and it holds no
// metrics at all (those are `CampaignReport`, as bounded derived aggregates).
//
// `localStatus` IS EXPLICITLY "AS WE LAST KNEW IT". Live status is transient, so
// anything telling a merchant "this is live right now" must re-read. `unknown`
// is a first-class value, and per D1 nothing in this project ever writes
// `paused` here without the platform call having succeeded FIRST — the
// reference's own incident was a local `paused` write whose Google call never
// landed, so the DB said paused, the merchant got an email saying spend had
// stopped, and the campaign was still ENABLED and still spending.
//
// `budgetResourceName` is kept because removing a campaign must remove ITS OWN
// budget — the reference recorded an orphaned budget left behind by a failed
// launch, and a budget with no campaign is invisible in the UI and still counts
// against the account's limits.
// ─────────────────────────────────────────────────────────────────────────────

const campaignSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  workspaceId: { type: String, required: true, ref: "Workspace", index: true },
  pipelineId: { type: String, required: true, ref: "Pipeline", index: true },

  campaignType: { type: String, enum: CAMPAIGN_TYPE_VALUES, required: true },

  /** Google's own ids. Configuration, not secrets (§3.5.2 PERSIST). */
  googleCampaignId: { type: String, required: true },
  googleBudgetId: { type: String, default: null },

  /**
   * The Google campaign ids this build USED to have, oldest first.
   *
   * A relaunch replaces `googleCampaignId` with the id of a brand-new campaign,
   * and the id it replaced is the only remaining trace that the merchant ever
   * had one — the campaign itself is gone from the account, so nothing can be
   * read back to reconstruct it. Losing it would make `campaign_removed` and
   * `campaign_created` rows in the 24-month change log point at an id this
   * document no longer admits to, which is exactly the question an operator
   * asks during an incident.
   *
   * IDS ONLY, and they are §3.5.2 PERSIST (plaintext platform resource ids) for
   * the same reason `googleCampaignId` is. No metrics, no status, no name — a
   * deleted campaign's performance is not resurrected here.
   *
   * VERIFY-AND-REPAIR IS NOT APPLIED to this path, and that is the judgement
   * rather than an omission: an HMR-stale model silently dropping it degrades
   * TOWARD visibility — the relaunch still records the new id, and the history
   * reads empty rather than wrong. The fields whose absence would be read as a
   * claim are the ones that get the repair.
   */
  previousGoogleCampaignIds: { type: [String], default: [] },

  /** When this build last created a REPLACEMENT campaign. Null means never. */
  relaunchedAt: { type: Date, default: null },

  /** The name we gave it, so a reconcile read can find it again by name. */
  campaignName: { type: String, required: true },

  /** The settings WE sent — not read back from Google. */
  budgetDailyMicros: { type: Number, required: true },
  biddingStrategy: { type: String, required: true },
  locationCode: { type: Number, default: null },

  localStatus: { type: String, enum: CAMPAIGN_STATUS_VALUES, required: true, default: "paused" },
  /** When `localStatus` was last CONFIRMED by a successful platform call. */
  statusConfirmedAt: { type: Date, default: null },

  launchedAt: { type: Date, required: true, default: Date.now },
  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

campaignSchema.index({ workspaceId: 1, createdAt: -1 });
// ONE launched campaign per pipeline, and the unique key is what makes a
// double-launch a database refusal rather than two campaigns spending a
// merchant's money in parallel.
campaignSchema.index({ workspaceId: 1, pipelineId: 1 }, { unique: true });
// The reconcile read: "does this workspace already have a campaign with this
// Google id" — used when a launch succeeded at Google and our write did not.
campaignSchema.index({ workspaceId: 1, googleCampaignId: 1 }, { unique: true });

export type CampaignAttrs = InferSchemaType<typeof campaignSchema>;

export const Campaign =
  (mongoose.models.Campaign as mongoose.Model<CampaignAttrs>) ||
  mongoose.model<CampaignAttrs>("Campaign", campaignSchema, "campaigns");

// ─────────────────────────────────────────────────────────────────────────────
// The ad group and the ad, as separate documents rather than sub-documents.
//
// Separate because a Shopping or PMax campaign has several ad groups / asset
// groups and a Search campaign will too once themes are split, and because
// `CampaignChangeLog` needs to point at one of them by id.
// ─────────────────────────────────────────────────────────────────────────────

const campaignAdGroupSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },
  workspaceId: { type: String, required: true, ref: "Workspace", index: true },
  campaignId: { type: String, required: true, ref: "Campaign", index: true },
  googleAdGroupId: { type: String, required: true },
  name: { type: String, required: true },
  /** Resolved per ad group; falls back to the campaign's own URL. */
  finalUrl: { type: String, default: null },
  keywordCount: { type: Number, required: true, default: 0 },
  createdAt: { type: Date, required: true, default: Date.now },
});
campaignAdGroupSchema.index({ workspaceId: 1, campaignId: 1, googleAdGroupId: 1 }, { unique: true });

export type CampaignAdGroupAttrs = InferSchemaType<typeof campaignAdGroupSchema>;

export const CampaignAdGroup =
  (mongoose.models.CampaignAdGroup as mongoose.Model<CampaignAdGroupAttrs>) ||
  mongoose.model<CampaignAdGroupAttrs>(
    "CampaignAdGroup",
    campaignAdGroupSchema,
    "campaign_ad_groups",
  );

const campaignAdSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },
  workspaceId: { type: String, required: true, ref: "Workspace", index: true },
  campaignId: { type: String, required: true, ref: "Campaign", index: true },
  adGroupId: { type: String, required: true, ref: "CampaignAdGroup", index: true },
  googleAdId: { type: String, required: true },
  /**
   * The asset COUNTS we sent, not the text — the text lives on `AdCopy`, and a
   * second copy would drift the moment someone edited one of them. Counts are
   * here because "we sent 12 headlines" is what a reconcile needs to know.
   *
   * NO `ad_strength` AND NO PER-ASSET PERFORMANCE LABELS: §3.5.2 classes both
   * TRANSIENT, and both are Google's judgement about our copy rather than
   * anything we authored.
   */
  headlineCount: { type: Number, required: true, default: 0 },
  descriptionCount: { type: Number, required: true, default: 0 },
  createdAt: { type: Date, required: true, default: Date.now },
});
campaignAdSchema.index({ workspaceId: 1, campaignId: 1, googleAdId: 1 }, { unique: true });

export type CampaignAdAttrs = InferSchemaType<typeof campaignAdSchema>;

export const CampaignAd =
  (mongoose.models.CampaignAd as mongoose.Model<CampaignAdAttrs>) ||
  mongoose.model<CampaignAdAttrs>("CampaignAd", campaignAdSchema, "campaign_ads");
