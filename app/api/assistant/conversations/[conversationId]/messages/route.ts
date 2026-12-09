import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { messageBodySchema, postMessage } from "@/lib/assistant/conversations";
import { serializeDocs } from "@/lib/db/serialize";
import { describeKnowledge } from "@/lib/assistant/knowledge/describe";
import { streamTurnResponse, wantsStream } from "@/lib/assistant/stream-response";
import { knowledgeWorkspace } from "../../../knowledge-workspace";

// Ported from the SaaS `app/api/workspaces/[id]/assistant/conversations/[conversationId]/messages/route.ts`
// (Phase 9). Changed only where the conversion forces it: `requireWorkspace(request)` is the
// first statement (S3) in place of `authorizeAssistant(id)`, before the body is parsed; the
// actor is the staff `sub` (S6; `""` when the token carries none, as `postMessage` needs a
// string); the knowledge layer's workspace is built from the session's. The body schema
// (`messageBodySchema`, which carries the untrusted page snapshot), statuses, messages and
// the NDJSON stream are unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// POST ONE MESSAGE  { content, context?, page? } — and answer it (Phase 3).
//
// The conversation must be THIS workspace's; the context hint is resolved
// against this workspace and recorded on the turn. The answer is grounded in
// the saved knowledge for that context and checked before it is shown. No
// Google or Meta call, nothing changed on any account.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ conversationId: string }> };

/**
 * The model's own 45 s timeout must be what ends a slow turn — never the
 * platform. 60 s left ~15 s for everything else (auth, context, retrieval with
 * a live Google read, the metered door's Redis + Mongo checks, the writes), and
 * a cold Vercel instance overran it: the function was killed mid-stream and the
 * browser saw a dropped connection instead of `done`. 120 s keeps every bounded
 * step, plus the 45 s model call, well inside the limit.
 */
export const maxDuration = 120;

export async function POST(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const { conversationId } = await ctx.params;
  const workspace = knowledgeWorkspace(auth.workspace);
  const userId = auth.session.staffUserId ?? "";

  const parsed = messageBodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "That request is not valid." }, { status: 400 });
  }

  // Streamed on request (the assistant page asks); otherwise the exact JSON contract as before.
  const run = async (sink?: Parameters<typeof postMessage>[6]) => {
    const posted = await postMessage(workspace, userId, conversationId, parsed.data, undefined, undefined, sink);
    if (!posted.ok) return { status: posted.status, body: { error: posted.message } as Record<string, unknown> };
    // A model failure or a refused reply is still a 201: the question and an
    // honest fallback were saved. `outcome` says which. A guided-action
    // `proposal` (Phase 4) is only a proposal: nothing has been sent to Meta.
    return {
      status: 201,
      body: {
        messages: serializeDocs(posted.messages),
        context: posted.context,
        outcome: posted.outcome,
        proposal: posted.proposal,
        followUps: posted.followUps,
        liveData: posted.liveData,
        summary: describeKnowledge(posted.knowledge),
      } as Record<string, unknown>,
    };
  };
  if (wantsStream(request)) return streamTurnResponse((sink) => run(sink));
  const result = await run();
  return NextResponse.json(result.body, { status: result.status });
}
