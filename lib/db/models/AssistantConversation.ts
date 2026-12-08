import mongoose, { Schema, type InferSchemaType } from "mongoose";

// ─────────────────────────────────────────────────────────────────────────────
// THE AI ASSISTANT — conversations and their messages. Phase 1: the foundation.
//
// A conversation belongs to exactly ONE WORKSPACE, never to a campaign. Campaign
// context is optional and PER MESSAGE: the drawer can be opened from any page of
// the workspace, and each message records the context it was asked in, so a
// conversation that moves from one campaign to another says so on every turn
// rather than being silently re-pointed.
//
// WHAT IS STORED: the user's own words, the assistant's reply, and a SNAPSHOT of
// the resolved context — our own ids plus the names WE gave the campaign / ad
// group / ad set / ad. No Google- or Meta-authored figure, no status, no raw
// response. Nothing here needs a §3.5.2 row: none of it is platform-returned.
//
// RETENTION: 13 months (`lib/queue/retention.ts`, the same window as the saved
// reports). A message is kept 13 months from when it was written; a conversation
// 13 months from its LAST activity (`updatedAt`, bumped on every append), so an
// active conversation survives while its oldest turns age out. The retention
// sweep enforces it per workspace; the TTL indexes below are a floor under it.
// Workspace deletion and a user deleting a conversation stay IMMEDIATE.
// ─────────────────────────────────────────────────────────────────────────────

export const ASSISTANT_MESSAGE_ROLES = ["user", "assistant"] as const;
/**
 * The TTL floor: 396 days, just past 13 months, so the calendar-exact sweep is
 * what normally removes a row and the TTL only catches what a missed sweep left.
 */
export const ASSISTANT_TTL_SECONDS = 396 * 24 * 60 * 60;

/**
 * `notice` = a fixed, deterministic reply (a model failure or a refused answer).
 * `action` = a deterministic Phase 4 guided-action message: a proposal awaiting
 * confirmation, a refused request, or the ACTUAL result of a confirmed action.
 * Never model text. A dev server started before `action` existed holds the old
 * enum and REJECTS such a write loudly (not silently) — restart it.
 */
export const ASSISTANT_MESSAGE_KINDS = ["text", "notice", "action"] as const;

const namedRef = new Schema(
  { id: { type: String, required: true }, name: { type: String, required: true } },
  { _id: false },
);

export const assistantContextSchema = new Schema(
  {
    platform: { type: String, enum: ["google", "meta", null], default: null },
    campaign: { type: namedRef, default: null },
    adGroup: { type: namedRef, default: null },
    adSet: { type: namedRef, default: null },
    ad: { type: namedRef, default: null },
    /** True when `campaign` is an existing platform campaign (its id is the platform's; the name is a neutral label). */
    external: { type: Boolean, default: false },
    page: {
      type: new Schema(
        { path: { type: String, required: true }, kind: { type: String, required: true } },
        { _id: false },
      ),
      default: null,
    },
  },
  { _id: false },
);

const assistantConversationSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },
  workspaceId: { type: String, required: true, ref: "Workspace" },
  createdByUserId: { type: String, required: true, ref: "User" },
  title: { type: String, required: true },
  /** The context the conversation was STARTED in. Each message carries its own. */
  context: { type: assistantContextSchema, default: null },
  messageCount: { type: Number, required: true, default: 0 },
  lastMessageAt: { type: Date, default: null },
  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

assistantConversationSchema.index({ workspaceId: 1, updatedAt: -1 });
/** 13-month TTL floor under the retention sweep (396 days, as `meta_insights`). */
assistantConversationSchema.index({ updatedAt: 1 }, { expireAfterSeconds: ASSISTANT_TTL_SECONDS });

export type AssistantConversationAttrs = InferSchemaType<typeof assistantConversationSchema>;

export const AssistantConversation =
  (mongoose.models.AssistantConversation as mongoose.Model<AssistantConversationAttrs>) ||
  mongoose.model<AssistantConversationAttrs>(
    "AssistantConversation",
    assistantConversationSchema,
    "assistant_conversations",
  );

const assistantMessageSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },
  workspaceId: { type: String, required: true, ref: "Workspace" },
  conversationId: { type: String, required: true, ref: "AssistantConversation" },
  role: { type: String, enum: ASSISTANT_MESSAGE_ROLES, required: true },
  kind: { type: String, enum: ASSISTANT_MESSAGE_KINDS, required: true, default: "text" },
  content: { type: String, required: true },
  /** What the user was looking at when this turn was asked. */
  context: { type: assistantContextSchema, default: null },
  /** Set on user turns; null on assistant turns. */
  userId: { type: String, default: null },
  /**
   * SUPERSEDED (Phase C): an expiry for answers that quoted live per-ad /
   * per-ad-group figures. Such figures are now never stored at all (see
   * `lib/assistant/retention.ts`); this path remains only so rows written under
   * the old rule are cleaned by the sweep. Nothing new sets it.
   */
  transientUntil: { type: Date, default: null },
  /** Set when an answer's live figures were WITHHELD from storage — which read, and the spec row. */
  transientReason: { type: String, default: null },
  /** When the transient text was replaced. */
  redactedAt: { type: Date, default: null },
  /** Orders two messages written in the same millisecond. */
  seq: { type: Number, required: true },
  createdAt: { type: Date, required: true, default: Date.now },
});

assistantMessageSchema.index({ workspaceId: 1, conversationId: 1, seq: 1 }, { unique: true });
/** 13-month TTL floor under the retention sweep. */
assistantMessageSchema.index({ createdAt: 1 }, { expireAfterSeconds: ASSISTANT_TTL_SECONDS });

export type AssistantMessageAttrs = InferSchemaType<typeof assistantMessageSchema>;

export const AssistantMessage =
  (mongoose.models.AssistantMessage as mongoose.Model<AssistantMessageAttrs>) ||
  mongoose.model<AssistantMessageAttrs>("AssistantMessage", assistantMessageSchema, "assistant_messages");
