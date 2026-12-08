import { connectMongo } from "../mongo";
import {
  AssistantConversation,
  AssistantMessage,
  type AssistantConversationAttrs,
  type AssistantMessageAttrs,
} from "../models/AssistantConversation";
import { AssistantActionProposal } from "../models/AssistantActionProposal";
import { TRANSIENT_REDACTED_TEXT } from "../../assistant/retention";
import type { AssistantContext } from "../../assistant/context";

// ─────────────────────────────────────────────────────────────────────────────
// ASSISTANT CONVERSATIONS. `workspaceId` first on every function and in every
// filter; a conversation id is never an authorization check (invariant 3) — a
// conversation of another workspace is simply not found.
// ─────────────────────────────────────────────────────────────────────────────

/** Past this, a conversation is full and the user starts a new one. */
export const MAX_MESSAGES_PER_CONVERSATION = 200;

export async function createAssistantConversation(
  workspaceId: string,
  input: { userId: string; title: string; context: AssistantContext | null; now: Date },
): Promise<AssistantConversationAttrs> {
  await connectMongo();
  const doc = await AssistantConversation.create({
    _id: crypto.randomUUID(),
    workspaceId,
    createdByUserId: input.userId,
    title: input.title,
    context: input.context,
    messageCount: 0,
    lastMessageAt: null,
    createdAt: input.now,
    updatedAt: input.now,
  });
  return doc.toObject() as AssistantConversationAttrs;
}

export async function listAssistantConversations(
  workspaceId: string,
  limit = 50,
): Promise<AssistantConversationAttrs[]> {
  await connectMongo();
  return AssistantConversation.find({ workspaceId })
    .sort({ updatedAt: -1 })
    .limit(Math.min(Math.max(limit, 1), 100))
    .lean<AssistantConversationAttrs[]>();
}

export async function findAssistantConversation(
  workspaceId: string,
  conversationId: string,
): Promise<AssistantConversationAttrs | null> {
  await connectMongo();
  return AssistantConversation.findOne({ _id: conversationId, workspaceId }).lean<AssistantConversationAttrs>();
}

export async function listAssistantMessages(
  workspaceId: string,
  conversationId: string,
): Promise<AssistantMessageAttrs[]> {
  await connectMongo();
  return AssistantMessage.find({ workspaceId, conversationId })
    .sort({ seq: 1 })
    .limit(MAX_MESSAGES_PER_CONVERSATION)
    .lean<AssistantMessageAttrs[]>();
}

export interface NewAssistantMessage {
  /** A pre-generated id, when another row must reference this message before it is written. */
  id?: string;
  role: "user" | "assistant";
  kind: "text" | "notice" | "action";
  content: string;
  context: AssistantContext | null;
  userId: string | null;
  /** Set only when an answer's live figures were WITHHELD from storage (`lib/assistant/retention.ts`). */
  transientReason?: string | null;
}

/**
 * Append turns to a conversation OF THIS WORKSPACE.
 *
 * One atomic `$inc` on `{ _id, workspaceId, messageCount ≤ cap − n }` both
 * RESERVES the sequence numbers and ENFORCES the cap, so two concurrent posts
 * cannot take the same `seq` or overrun the limit. Returns null when the
 * conversation is not this workspace's, or `"full"` when it is at the cap.
 */
export async function appendAssistantMessages(
  workspaceId: string,
  conversationId: string,
  messages: readonly NewAssistantMessage[],
  now: Date,
): Promise<AssistantMessageAttrs[] | null | "full"> {
  await connectMongo();
  const n = messages.length;
  const reserved = await AssistantConversation.findOneAndUpdate(
    { _id: conversationId, workspaceId, messageCount: { $lte: MAX_MESSAGES_PER_CONVERSATION - n } },
    { $inc: { messageCount: n }, $set: { lastMessageAt: now, updatedAt: now } },
    { new: true },
  ).lean<AssistantConversationAttrs>();

  if (!reserved) {
    const exists = await AssistantConversation.exists({ _id: conversationId, workspaceId });
    return exists ? "full" : null;
  }

  const firstSeq = reserved.messageCount - n + 1;
  const docs = messages.map((message, i) => ({
    _id: message.id ?? crypto.randomUUID(),
    workspaceId,
    conversationId,
    role: message.role,
    kind: message.kind,
    content: message.content,
    context: message.context,
    userId: message.userId,
    seq: firstSeq + i,
    createdAt: now,
    ...(message.transientReason ? { transientReason: message.transientReason } : {}),
  }));
  await AssistantMessage.insertMany(docs);

  return docs as AssistantMessageAttrs[];
}

/** Delete one conversation OF THIS WORKSPACE: proposals and messages first, then the row. */
export async function deleteAssistantConversation(
  workspaceId: string,
  conversationId: string,
): Promise<boolean> {
  await connectMongo();
  const owned = await AssistantConversation.exists({ _id: conversationId, workspaceId });
  if (!owned) return false;
  await AssistantActionProposal.deleteMany({ workspaceId, conversationId });
  await AssistantMessage.deleteMany({ workspaceId, conversationId });
  const result = await AssistantConversation.deleteOne({ _id: conversationId, workspaceId });
  return result.deletedCount === 1;
}

/**
 * The 13-month retention sweep for ONE workspace (lib/queue/retention.ts).
 *
 *   · messages written before `messagesBefore` are removed — including from a
 *     conversation that is still active;
 *   · a conversation whose last activity (`updatedAt`) is before
 *     `conversationsBefore` is removed, with any messages it still has;
 *   · guided-action proposals (Phase 4) go on the MESSAGES' window, by when
 *     they were created, and with their conversation.
 *
 * `messageCount` is NOT decremented: it is the conversation's sequence counter
 * (it reserves `seq`), and rewinding it would reissue numbers already used.
 */
export async function purgeAssistantDataForWorkspace(
  workspaceId: string,
  cutoffs: { messagesBefore: Date; conversationsBefore: Date; now?: Date },
): Promise<{ messages: number; conversations: number; proposals: number; transientRedacted: number }> {
  await connectMongo();
  const oldMessages = await AssistantMessage.deleteMany({ workspaceId, createdAt: { $lt: cutoffs.messagesBefore } });
  // Cleans rows written under the SUPERSEDED Phase C 24-hour rule (live per-ad /
  // per-ad-group figures). New answers never store them (retention.ts), so this
  // finds nothing once those rows are gone. `now` defaults to the sweep's clock.
  const transientRedacted = await redactExpiredTransientMessages(workspaceId, cutoffs.now ?? new Date());
  let proposals =
    (await AssistantActionProposal.deleteMany({ workspaceId, createdAt: { $lt: cutoffs.messagesBefore } })).deletedCount ?? 0;

  const stale = await AssistantConversation.find(
    { workspaceId, updatedAt: { $lt: cutoffs.conversationsBefore } },
    { _id: 1 },
  ).lean<{ _id: string }[]>();
  const staleIds = stale.map((row) => row._id);
  let orphaned = 0;
  let conversations = 0;
  if (staleIds.length > 0) {
    // Proposals and messages first, then the rows — children before parents, as the cascade does.
    proposals += (await AssistantActionProposal.deleteMany({ workspaceId, conversationId: { $in: staleIds } })).deletedCount ?? 0;
    orphaned = (await AssistantMessage.deleteMany({ workspaceId, conversationId: { $in: staleIds } })).deletedCount ?? 0;
    conversations =
      (await AssistantConversation.deleteMany({ workspaceId, _id: { $in: staleIds }, updatedAt: { $lt: cutoffs.conversationsBefore } }))
        .deletedCount ?? 0;
  }
  return { messages: (oldMessages.deletedCount ?? 0) + orphaned, conversations, proposals, transientRedacted };
}

/**
 * Replace the text of transient answers whose window has passed, in THIS
 * workspace. Idempotent: a redacted row has no `transientUntil` left.
 */
export async function redactExpiredTransientMessages(workspaceId: string, now: Date): Promise<number> {
  await connectMongo();
  const result = await AssistantMessage.collection.updateMany(
    { workspaceId, transientUntil: { $ne: null, $lte: now } } as never,
    { $set: { content: TRANSIENT_REDACTED_TEXT, transientUntil: null, redactedAt: now } },
  );
  return result.modifiedCount ?? 0;
}

/** The workspace cascade: children before parents. */
export async function deleteAssistantDataForWorkspace(
  workspaceId: string,
): Promise<{ messages: number; conversations: number; proposals: number }> {
  await connectMongo();
  const proposals = await AssistantActionProposal.deleteMany({ workspaceId });
  const messages = await AssistantMessage.deleteMany({ workspaceId });
  const conversations = await AssistantConversation.deleteMany({ workspaceId });
  return {
    messages: messages.deletedCount ?? 0,
    conversations: conversations.deletedCount ?? 0,
    proposals: proposals.deletedCount ?? 0,
  };
}
