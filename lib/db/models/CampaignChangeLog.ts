import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { CHANGE_KIND_VALUES, AD_PLATFORM_VALUES } from "./enums";

// ─────────────────────────────────────────────────────────────────────────────
// EVERY MUTATION THIS APP MADE ON A MERCHANT'S GOOGLE ADS ACCOUNT.
//
// Retained **24 months** (§3.5.4) — longer than the performance data it
// explains — because it is the record of what WE changed on somebody else's
// advertising account with delegated credentials. §3.6.4 requires it: "every
// mutating platform operation — what the reference's `CampaignChangeLog`
// already does, now workspace-scoped".
//
// IT IS WRITTEN AFTER THE PLATFORM CALL SUCCEEDS, NEVER BEFORE. A change log
// that records intent rather than outcome would have recorded the reference's
// own incident as a successful pause — the local write landed, the Google call
// never did, and the campaign kept spending. `outcome` is here so a FAILED
// attempt can also be recorded, distinctly, rather than being absent and
// therefore indistinguishable from "never attempted".
//
// `detail` HOLDS OUR OWN PARAMETERS ONLY — the budget we set, the count of
// keywords we added, the ids we addressed. No Google response body, no error
// payload, and it passes the same deny-list scrub the audit log uses.
// ─────────────────────────────────────────────────────────────────────────────

const campaignChangeLogSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  workspaceId: { type: String, required: true, ref: "Workspace", index: true },
  /** Null for a change made before the campaign document existed. */
  campaignId: { type: String, ref: "Campaign", default: null },
  pipelineId: { type: String, ref: "Pipeline", default: null },

  /**
   * WHICH PLATFORM was changed. Added in Step 6c, when Meta became the second
   * writer of this collection.
   *
   * ONE COLLECTION FOR BOTH PLATFORMS, deliberately: this is the record of what
   * we changed on a merchant's advertising accounts, its 24-month retention
   * (§3.5.4) is one policy, and an operator reading a workspace's history wants
   * it in one ordered list rather than joined across two. `default: "google"`
   * so every row Step 5 already wrote reads back correctly without a migration.
   */
  platform: { type: String, enum: AD_PLATFORM_VALUES, required: true, default: "google" },

  kind: { type: String, enum: CHANGE_KIND_VALUES, required: true },
  outcome: { type: String, enum: ["applied", "failed"], required: true },

  /** Google's id for the thing changed, when there is one. */
  googleResourceId: { type: String, default: null },

  /**
   * Meta's id for the thing changed. A SEPARATE field rather than renaming
   * `googleResourceId` to something neutral: Step 5 rows carry that name, and
   * renaming a persisted field is the silent-orphan problem D10 warns about.
   */
  metaResourceId: { type: String, default: null },

  /** Who asked. Null for a cron or an automated optimizer action. */
  actorUserId: { type: String, ref: "User", default: null },

  /** A CLASSIFIED code on failure. Never a provider message. */
  errorCode: { type: String, default: null },

  detail: { type: Schema.Types.Mixed, default: undefined },

  createdAt: { type: Date, required: true, default: Date.now },
});

campaignChangeLogSchema.index({ workspaceId: 1, createdAt: -1 });
campaignChangeLogSchema.index({ workspaceId: 1, campaignId: 1, createdAt: -1 });
// The 24-month retention sweep.
campaignChangeLogSchema.index({ createdAt: 1 });

export type CampaignChangeLogAttrs = InferSchemaType<typeof campaignChangeLogSchema>;

export const CampaignChangeLog =
  (mongoose.models.CampaignChangeLog as mongoose.Model<CampaignChangeLogAttrs>) ||
  mongoose.model<CampaignChangeLogAttrs>(
    "CampaignChangeLog",
    campaignChangeLogSchema,
    "campaign_change_logs",
  );
