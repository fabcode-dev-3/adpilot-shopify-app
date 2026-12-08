import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { AUDIT_ACTION_VALUES, AUDIT_OUTCOME_VALUES, AUDIT_PLATFORM_VALUES } from "./enums";

// ─────────────────────────────────────────────────────────────────────────────
// Append-only security record: who authorized what, on which Workspace, and
// what happened.
//
// SHOPIFY APP DIFFERENCE (S5, Phase 0 F6): in the SaaS this collection outlived its
// Workspace for 24 months. Here a workspace's rows are DELETED by the shop/redact cascade,
// because Shopify requires all of a shop's data to be erased within 30 days of uninstall.
// What survives a redaction is only the non-identifying DeletionReceipt. While the app is
// installed, rows older than 24 months are still swept by age as in the SaaS.
//
// `userId` holds the Shopify staff user id (the session token `sub`, S6), or null for a
// system, webhook or cron action.
//
// It is subject to the same deny-list as everything else: it records THAT
// something happened and to which Workspace, never a token, code, secret or raw
// payload. `detail` is a small structured object, and the audit writer strips
// any key the deny-list matches before it lands.
// ─────────────────────────────────────────────────────────────────────────────

const auditLogSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  /**
   * Workspace-scoped like everything else. NULLABLE for exactly one case: an
   * event that happens before or after a Workspace exists (its own creation is
   * recorded with the id; a failed access attempt against a nonexistent id has
   * nothing valid to point at). Null is meaningful and is not a gap.
   */
  workspaceId: { type: String, ref: "Workspace", default: null, index: true },
  /** The acting user, or null for a system/cron action. */
  userId: { type: String, ref: "User", default: null },

  action: { type: String, enum: AUDIT_ACTION_VALUES, required: true },
  outcome: { type: String, enum: AUDIT_OUTCOME_VALUES, required: true },
  // `AUDIT_PLATFORM_VALUES`, not `AD_PLATFORM_VALUES`: this log records every
  // platform a workspace CONNECTS, which includes Shopify. `CampaignChangeLog`
  // keeps the narrower ad-platform set, because a Shopify row could never
  // belong in the record of what we changed on an ad account.
  platform: { type: String, enum: AUDIT_PLATFORM_VALUES, default: null },

  /**
   * Small structured context — scopes granted, the customerId selected, the
   * classified error code, the count of documents a cascade removed. Mixed
   * because the useful keys differ per action, and passed through the audit
   * writer's deny-list scrub before it is stored.
   */
  detail: { type: Schema.Types.Mixed, default: undefined },

  createdAt: { type: Date, required: true, default: Date.now },
});

// "This workspace's history, newest first" and the retention sweep by age.
auditLogSchema.index({ workspaceId: 1, createdAt: -1 });
auditLogSchema.index({ createdAt: 1 });

export type AuditLogAttrs = InferSchemaType<typeof auditLogSchema>;

export const AuditLog =
  (mongoose.models.AuditLog as mongoose.Model<AuditLogAttrs>) ||
  mongoose.model<AuditLogAttrs>("AuditLog", auditLogSchema, "audit_logs");
