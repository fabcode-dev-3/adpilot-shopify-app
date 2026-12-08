import mongoose, { Schema, type InferSchemaType } from "mongoose";

// ─────────────────────────────────────────────────────────────────────────────
// ONE MANUAL META ACTION AT A TIME, PER CAMPAIGN.
//
// A pause and a resume pressed together (two tabs, a double click) would race
// on the merchant's ad account. The unique key makes a second concurrent action
// a DATABASE refusal; `token` makes release safe (only the holder releases);
// `expiresAt` makes a crashed holder's lock reclaimable, and the TTL removes it.
// ─────────────────────────────────────────────────────────────────────────────

const metaActionLockSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },
  workspaceId: { type: String, required: true, ref: "Workspace" },
  campaignId: { type: String, required: true, ref: "MetaCampaign" },
  action: { type: String, required: true },
  token: { type: String, required: true },
  expiresAt: { type: Date, required: true },
});

metaActionLockSchema.index({ workspaceId: 1, campaignId: 1 }, { unique: true });
metaActionLockSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type MetaActionLockAttrs = InferSchemaType<typeof metaActionLockSchema>;

export const MetaActionLock =
  (mongoose.models.MetaActionLock as mongoose.Model<MetaActionLockAttrs>) ||
  mongoose.model<MetaActionLockAttrs>("MetaActionLock", metaActionLockSchema, "meta_action_locks");
