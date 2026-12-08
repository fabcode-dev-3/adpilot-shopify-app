import { connectMongo } from "../mongo";
import {
  AssistantActionProposal,
  type AssistantActionProposalAttrs,
} from "../models/AssistantActionProposal";

// ─────────────────────────────────────────────────────────────────────────────
// ASSISTANT GUIDED-ACTION PROPOSALS (Phase 4). `workspaceId` first on every
// function and in every filter, and always with the conversation: a proposal
// id alone is never an authorization check (invariant 3).
//
// Every lifecycle transition is ONE conditional `findOneAndUpdate` on the
// status it leaves, so two concurrent confirmations execute at most once and a
// replayed one finds nothing to claim.
// ─────────────────────────────────────────────────────────────────────────────

export type AssistantActionType = AssistantActionProposalAttrs["type"];
export type AssistantActionStatus = AssistantActionProposalAttrs["status"];

export interface NewAssistantActionProposal {
  _id: string;
  conversationId: string;
  messageId: string;
  createdByUserId: string;
  platform: "meta";
  type: AssistantActionType;
  target: { campaignId: string; recommendationId: string | null };
  dailyBudget: string | null;
  targetFingerprint: string;
  expiresAt: Date;
  now: Date;
}

/**
 * Record a proposal. Any OTHER still-open proposal in the same conversation is
 * superseded first, so only the newest proposal can ever be confirmed.
 */
export async function createAssistantActionProposal(
  workspaceId: string,
  input: NewAssistantActionProposal,
): Promise<AssistantActionProposalAttrs> {
  await connectMongo();
  await AssistantActionProposal.updateMany(
    { workspaceId, conversationId: input.conversationId, status: "proposed" },
    { $set: { status: "superseded", settledAt: input.now, updatedAt: input.now } },
  );
  const doc = await AssistantActionProposal.create({
    _id: input._id,
    workspaceId,
    conversationId: input.conversationId,
    messageId: input.messageId,
    createdByUserId: input.createdByUserId,
    platform: input.platform,
    type: input.type,
    target: input.target,
    dailyBudget: input.dailyBudget,
    targetFingerprint: input.targetFingerprint,
    status: "proposed",
    expiresAt: input.expiresAt,
    createdAt: input.now,
    updatedAt: input.now,
  });
  return doc.toObject() as AssistantActionProposalAttrs;
}

export async function findAssistantActionProposal(
  workspaceId: string,
  conversationId: string,
  proposalId: string,
): Promise<AssistantActionProposalAttrs | null> {
  await connectMongo();
  return AssistantActionProposal.findOne({ _id: proposalId, workspaceId, conversationId }).lean<AssistantActionProposalAttrs>();
}

export async function listAssistantActionProposals(
  workspaceId: string,
  conversationId: string,
): Promise<AssistantActionProposalAttrs[]> {
  await connectMongo();
  return AssistantActionProposal.find({ workspaceId, conversationId })
    .sort({ createdAt: 1 })
    .limit(200)
    .lean<AssistantActionProposalAttrs[]>();
}

/**
 * The CONFIRMATION CLAIM: `proposed → executing`, only for the user who asked,
 * only before it expires. Null for anything else — already confirmed, being
 * confirmed, cancelled, expired, superseded, another user's, or not found.
 */
export async function claimAssistantActionProposal(
  workspaceId: string,
  input: { conversationId: string; proposalId: string; userId: string; now: Date },
): Promise<AssistantActionProposalAttrs | null> {
  await connectMongo();
  return AssistantActionProposal.findOneAndUpdate(
    {
      _id: input.proposalId,
      workspaceId,
      conversationId: input.conversationId,
      createdByUserId: input.userId,
      status: "proposed",
      expiresAt: { $gt: input.now },
    },
    { $set: { status: "executing", confirmedByUserId: input.userId, confirmedAt: input.now, updatedAt: input.now } },
    { new: true },
  ).lean<AssistantActionProposalAttrs>();
}

/** Close an OPEN proposal without running it: cancelled by its user, or expired. */
export async function closeAssistantActionProposal(
  workspaceId: string,
  input: { conversationId: string; proposalId: string; to: "cancelled" | "expired"; userId?: string; now: Date },
): Promise<AssistantActionProposalAttrs | null> {
  await connectMongo();
  return AssistantActionProposal.findOneAndUpdate(
    {
      _id: input.proposalId,
      workspaceId,
      conversationId: input.conversationId,
      status: "proposed",
      ...(input.userId ? { createdByUserId: input.userId } : {}),
    },
    { $set: { status: input.to, settledAt: input.now, updatedAt: input.now } },
    { new: true },
  ).lean<AssistantActionProposalAttrs>();
}

/**
 * Settle a CLAIMED proposal with what actually happened. From `executing` — or
 * from a crash-recovery `interrupted` marker, because a real outcome that
 * arrives late is the truth and "can't say" is only its stand-in.
 */
export async function settleAssistantActionProposal(
  workspaceId: string,
  input: {
    conversationId: string;
    proposalId: string;
    status: "executed" | "failed" | "stale";
    result: { ok: boolean; code: string | null; changed: boolean | null; verified: boolean | null; message: string };
    now: Date;
  },
): Promise<AssistantActionProposalAttrs | null> {
  await connectMongo();
  return AssistantActionProposal.findOneAndUpdate(
    {
      _id: input.proposalId,
      workspaceId,
      conversationId: input.conversationId,
      $or: [{ status: "executing" }, { status: "failed", "result.code": INTERRUPTED_CODE }],
    },
    { $set: { status: input.status, result: input.result, settledAt: input.now, updatedAt: input.now } },
    { new: true },
  ).lean<AssistantActionProposalAttrs>();
}

/** The result code a crash-recovered proposal carries. */
export const INTERRUPTED_CODE = "interrupted";

/**
 * CRASH RECOVERY. A proposal still `executing` whose confirmation began at or
 * before `stuckBefore` belonged to a process that died mid-action. It is closed
 * as `failed` with `result` (code `interrupted`) — NEVER re-run, because Meta
 * may already have applied the write. One conditional update per row, on the
 * same `executing` + age filter, so a settle racing it cannot be overwritten
 * by it. Returns only the rows THIS call recovered.
 */
export async function recoverStuckAssistantActionProposals(
  workspaceId: string,
  input: {
    conversationId: string;
    stuckBefore: Date;
    result: { ok: false; code: typeof INTERRUPTED_CODE; changed: null; verified: null; message: string };
    now: Date;
  },
): Promise<AssistantActionProposalAttrs[]> {
  await connectMongo();
  const filter = {
    workspaceId,
    conversationId: input.conversationId,
    status: "executing",
    confirmedAt: { $lte: input.stuckBefore },
  };
  const stuck = await AssistantActionProposal.find(filter, { _id: 1 }).limit(50).lean<{ _id: string }[]>();
  const recovered: AssistantActionProposalAttrs[] = [];
  for (const { _id } of stuck) {
    const row = await AssistantActionProposal.findOneAndUpdate(
      { ...filter, _id },
      { $set: { status: "failed", result: input.result, settledAt: input.now, updatedAt: input.now } },
      { new: true },
    ).lean<AssistantActionProposalAttrs>();
    if (row) recovered.push(row);
  }
  return recovered;
}
