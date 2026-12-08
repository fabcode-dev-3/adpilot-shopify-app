import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { ASSISTANT_TTL_SECONDS } from "./AssistantConversation";

// ─────────────────────────────────────────────────────────────────────────────
// THE AI ASSISTANT — a GUIDED ACTION proposal (Phase 4).
//
// The assistant never changes an ad account itself. When a user asks it to,
// the server validates the request and writes ONE of these rows; nothing is
// sent to Meta until the same user presses Confirm, and the confirmation runs
// the EXISTING deterministic action (pause / resume / budget / apply) — never a
// second implementation of one.
//
// WHAT IS STORED — the minimum a safe, auditable confirmation needs:
//   · which of OUR rows it targets (`target`) and the user-stated parameter;
//   · `targetFingerprint`: a HASH of the target's state when it was proposed,
//     so a confirmation after that state moved is refused as stale. A hash, not
//     the values: no status or budget is frozen onto this row;
//   · the lifecycle, who confirmed, and the action's OWN result sentence.
// No token, no Meta object id, no platform response. Nothing needs a §3.5.2 row.
//
// LIFECYCLE — every transition is an atomic conditional update:
//   proposed ──► executing ──► executed | failed
//   proposed ──► cancelled | expired | stale | superseded
// `executing` is NEVER reclaimed automatically: a crash mid-action leaves it
// visible rather than letting a retry send a second write to Meta.
//
// RETENTION: 13 months from creation, like the messages that carry them; the
// sweep and the workspace cascade go through `lib/db/repo/assistant.ts`.
// ─────────────────────────────────────────────────────────────────────────────

export const ASSISTANT_ACTION_TYPES = [
  "meta_pause_campaign",
  "meta_resume_campaign",
  "meta_set_daily_budget",
  "meta_apply_budget_recommendation",
] as const;

export const ASSISTANT_ACTION_STATUSES = [
  "proposed",
  "executing",
  "executed",
  "failed",
  "cancelled",
  "expired",
  "stale",
  "superseded",
] as const;

const assistantActionProposalSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },
  workspaceId: { type: String, required: true, ref: "Workspace" },
  conversationId: { type: String, required: true, ref: "AssistantConversation" },
  /** The assistant message that presented this proposal. */
  messageId: { type: String, required: true },
  createdByUserId: { type: String, required: true, ref: "User" },

  platform: { type: String, enum: ["meta"], required: true },
  type: { type: String, enum: ASSISTANT_ACTION_TYPES, required: true },
  target: {
    type: new Schema(
      {
        campaignId: { type: String, required: true },
        recommendationId: { type: String, default: null },
      },
      { _id: false },
    ),
    required: true,
  },
  /** The daily budget the USER stated, as typed (major units). Budget proposals only. */
  dailyBudget: { type: String, default: null },
  targetFingerprint: { type: String, required: true },

  status: { type: String, enum: ASSISTANT_ACTION_STATUSES, required: true, default: "proposed" },
  expiresAt: { type: Date, required: true },
  confirmedByUserId: { type: String, default: null },
  confirmedAt: { type: Date, default: null },
  settledAt: { type: Date, default: null },
  /** The action's own outcome. `message` is the action's sentence, never a platform payload. */
  result: {
    type: new Schema(
      {
        ok: { type: Boolean, required: true },
        code: { type: String, default: null },
        changed: { type: Boolean, default: null },
        verified: { type: Boolean, default: null },
        message: { type: String, required: true },
      },
      { _id: false },
    ),
    default: null,
  },

  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

assistantActionProposalSchema.index({ workspaceId: 1, conversationId: 1, createdAt: 1 });
/** 13-month TTL floor under the retention sweep, as the messages. */
assistantActionProposalSchema.index({ createdAt: 1 }, { expireAfterSeconds: ASSISTANT_TTL_SECONDS });

export type AssistantActionProposalAttrs = InferSchemaType<typeof assistantActionProposalSchema>;

export const AssistantActionProposal =
  (mongoose.models.AssistantActionProposal as mongoose.Model<AssistantActionProposalAttrs>) ||
  mongoose.model<AssistantActionProposalAttrs>(
    "AssistantActionProposal",
    assistantActionProposalSchema,
    "assistant_action_proposals",
  );
