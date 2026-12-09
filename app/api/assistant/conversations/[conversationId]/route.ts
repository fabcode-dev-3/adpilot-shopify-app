import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { loadConversation } from "@/lib/assistant/conversations";
import { deleteAssistantConversation } from "@/lib/db/repo/assistant";
import { serializeDoc, serializeDocs } from "@/lib/db/serialize";

// Ported from the SaaS `app/api/workspaces/[id]/assistant/conversations/[conversationId]/route.ts`
// (Phase 9). Changed only where the conversion forces it: `requireWorkspace(request)` is the
// first statement (S3) in place of `authorizeAssistant(id)`; `params` has no workspace `id`.

// ─────────────────────────────────────────────────────────────────────────────
// ONE CONVERSATION.
//
//   GET     the conversation, its messages and its guided-action proposals
//   DELETE  the conversation, its messages and its proposals
//
// Both read `{ _id, workspaceId }`: another workspace's conversation id is a
// 404, the same answer as one that never existed.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ conversationId: string }> };

export async function GET(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const { conversationId } = await ctx.params;

  const loaded = await loadConversation(auth.workspace._id, conversationId);
  if (!loaded) return NextResponse.json({ error: "That conversation was not found." }, { status: 404 });
  return NextResponse.json({
    conversation: serializeDoc(loaded.conversation),
    messages: serializeDocs(loaded.messages),
    // Phase 4: public shape only — no target id, fingerprint or user id.
    proposals: loaded.proposals,
  });
}

export async function DELETE(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const { conversationId } = await ctx.params;

  const deleted = await deleteAssistantConversation(auth.workspace._id, conversationId);
  if (!deleted) return NextResponse.json({ error: "That conversation was not found." }, { status: 404 });
  return NextResponse.json({ deleted: true });
}
