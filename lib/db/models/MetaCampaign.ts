import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { CAMPAIGN_STATUS_VALUES } from "../../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// A LAUNCHED META CAMPAIGN, AD SET AND AD: the ids of what we created, plus the
// settings WE sent. Nothing more.
//
// The Meta counterpart of `Campaign` / `CampaignAdGroup` / `CampaignAd`, and
// the same §3.5.2 discipline: platform RESOURCE IDS are PERSIST (plaintext
// config); whole platform objects, live status and metrics are AVOID/TRANSIENT.
// So these are POINTERS, not copies, and they hold no metrics at all.
//
// ── THREE SEPARATE DOCUMENTS, WRITTEN AT THREE SEPARATE TIMES ──
//
// This is the load-bearing difference from the Google side. Google's launch is
// ONE atomic `googleAds:mutate` — either the whole campaign exists or none of
// it does — so `recordLaunch` writes campaign, ad group and ad TOGETHER in one
// call, because there is no state in which only some of them exist.
//
// **Meta has no atomic multi-object create.** Campaign, ad set, ad creative and
// ad are four separate `POST`s, and any of them can fail with the earlier ones
// already live on the merchant's account. So each id is recorded the moment
// Meta confirms it — a CHECKPOINT — and a partially-built campaign is a
// first-class, resumable state rather than an anomaly. `localStatus` on each
// document is what makes "how far did we get" answerable without asking Meta.
//
// `localStatus` IS "AS WE LAST KNEW IT", never presented as live truth (§3.5.2
// classes live status TRANSIENT). Per D1 nothing here is ever written to
// `paused` without the platform call having succeeded FIRST.
// ─────────────────────────────────────────────────────────────────────────────

const metaCampaignSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  workspaceId: { type: String, required: true, ref: "Workspace", index: true },
  metaPipelineId: { type: String, required: true, ref: "MetaPipeline", index: true },

  /** Meta's own id. Configuration, not a secret. */
  metaCampaignId: { type: String, required: true },

  /** The name we gave it, so a reconcile read can find it again by name. */
  campaignName: { type: String, required: true },

  /** The settings WE sent — never read back from Meta. */
  objective: { type: String, required: true },
  /** Meta's minor currency unit, as sent. The micros live on the pipeline. */
  budgetDailyMinorUnits: { type: Number, required: true },
  currencyCode: { type: String, required: true },
  locationCode: { type: Number, default: null },

  localStatus: { type: String, enum: CAMPAIGN_STATUS_VALUES, required: true, default: "paused" },
  /** When `localStatus` was last CONFIRMED by a successful platform call. */
  statusConfirmedAt: { type: Date, default: null },
  /** When the daily budget was last CONFIRMED by a successful Meta write. */
  budgetConfirmedAt: { type: Date, default: null },

  launchedAt: { type: Date, required: true, default: Date.now },
  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

metaCampaignSchema.index({ workspaceId: 1, createdAt: -1 });
// ONE launched campaign per pipeline — the unique key is what makes a double
// launch a DATABASE refusal rather than two campaigns spending one budget.
metaCampaignSchema.index({ workspaceId: 1, metaPipelineId: 1 }, { unique: true });
// The reconcile read: "have we already recorded THIS Meta campaign".
metaCampaignSchema.index({ workspaceId: 1, metaCampaignId: 1 }, { unique: true });

export type MetaCampaignAttrs = InferSchemaType<typeof metaCampaignSchema>;

export const MetaCampaign =
  (mongoose.models.MetaCampaign as mongoose.Model<MetaCampaignAttrs>) ||
  mongoose.model<MetaCampaignAttrs>("MetaCampaign", metaCampaignSchema, "meta_campaigns");

// ── the ad set ──────────────────────────────────────────────────────────────

const metaAdSetSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },
  workspaceId: { type: String, required: true, ref: "Workspace", index: true },
  campaignId: { type: String, required: true, ref: "MetaCampaign", index: true },

  metaAdSetId: { type: String, required: true },
  name: { type: String, required: true },

  /** The settings WE sent. */
  optimizationGoal: { type: String, required: true },
  billingEvent: { type: String, required: true },
  budgetDailyMinorUnits: { type: Number, required: true },
  /**
   * A SUMMARY of the targeting we sent — the country and the age range — not
   * Meta's resolved audience. Meta's own estimates and expansions are its data
   * and are not stored (§3.5.2).
   */
  targetingSummary: {
    type: new Schema(
      {
        countryCode: { type: String, required: true },
        ageMin: { type: Number, required: true },
        ageMax: { type: Number, required: true },
      },
      { _id: false },
    ),
    default: undefined,
  },

  localStatus: { type: String, enum: CAMPAIGN_STATUS_VALUES, required: true, default: "paused" },
  statusConfirmedAt: { type: Date, default: null },
  budgetConfirmedAt: { type: Date, default: null },
  createdAt: { type: Date, required: true, default: Date.now },
});

metaAdSetSchema.index({ workspaceId: 1, campaignId: 1, metaAdSetId: 1 }, { unique: true });

export type MetaAdSetAttrs = InferSchemaType<typeof metaAdSetSchema>;

export const MetaAdSet =
  (mongoose.models.MetaAdSet as mongoose.Model<MetaAdSetAttrs>) ||
  mongoose.model<MetaAdSetAttrs>("MetaAdSet", metaAdSetSchema, "meta_ad_sets");

// ── the ad, and the creative it points at ───────────────────────────────────

const metaAdSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },
  workspaceId: { type: String, required: true, ref: "Workspace", index: true },
  campaignId: { type: String, required: true, ref: "MetaCampaign", index: true },
  adSetId: { type: String, required: true, ref: "MetaAdSet", index: true },

  metaAdId: { type: String, required: true },
  /**
   * The ad creative Meta stored. A SEPARATE object in Meta's model, created
   * before the ad and referenced by it — so its id is recorded here rather than
   * in its own collection, since nothing addresses a creative independently.
   */
  metaAdCreativeId: { type: String, required: true },
  name: { type: String, required: true },

  /**
   * The Page the ad runs from, as sent. Recorded because a Meta ad cannot exist
   * without one and the connection's `pageId` can change later — this is what
   * the ad was actually built with.
   */
  pageId: { type: String, required: true },

  /**
   * COUNTS AND THE CTA, not the text. The text lives on `MetaPipeline`; a
   * second copy would drift the moment someone edited one of them.
   *
   * NO `ad_strength`, NO per-asset performance label, NO preview — all of it is
   * Meta's judgement about our copy rather than anything we authored.
   */
  callToAction: { type: String, required: true },
  primaryTextChars: { type: Number, required: true, default: 0 },
  headlineChars: { type: Number, required: true, default: 0 },

  localStatus: { type: String, enum: CAMPAIGN_STATUS_VALUES, required: true, default: "paused" },
  statusConfirmedAt: { type: Date, default: null },
  createdAt: { type: Date, required: true, default: Date.now },
});

metaAdSchema.index({ workspaceId: 1, campaignId: 1, metaAdId: 1 }, { unique: true });

export type MetaAdAttrs = InferSchemaType<typeof metaAdSchema>;

export const MetaAd =
  (mongoose.models.MetaAd as mongoose.Model<MetaAdAttrs>) ||
  mongoose.model<MetaAdAttrs>("MetaAd", metaAdSchema, "meta_ads");
