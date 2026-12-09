import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { startBodySchema, startConversation } from "@/lib/assistant/conversations";
import { listAssistantConversations } from "@/lib/db/repo/assistant";
import { serializeDoc, serializeDocs } from "@/lib/db/serialize";
import { describeKnowledge } from "@/lib/assistant/knowledge/describe";
import { streamTurnResponse, wantsStream } from "@/lib/assistant/stream-response";
import { knowledgeWorkspace } from "../knowledge-workspace";

// Ported from the SaaS `app/api/workspaces/[id]/assistant/conversations/route.ts` (Phase 9).
// Changed only where the conversion forces it: `requireWorkspace(request)` is the first
// statement (S3) in place of `authorizeAssistant(id)`, before the body is parsed; the actor
// is the staff `sub` (S6; `""` when the token carries none, as `startConversation` needs a
// string); the knowledge layer's workspace is built from the session's (`knowledgeWorkspace`).
// Validation, statuses, messages and the NDJSON stream are unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// THIS WORKSPACE'S ASSISTANT CONVERSATIONS.
//
//   GET   list, most recent first. Database only.
//   POST  start one { content?, context? } — the context hint is resolved
//         against THIS workspace; an unresolvable id refuses the whole request.
//
// Read-only and advisory: a first message is answered from saved knowledge
// (Phase 3); nothing here reads or changes a Google or Meta account.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The model's own 45 s timeout must be what ends a slow turn — never the
 * platform. 60 s left ~15 s for everything else (auth, context, retrieval with
 * a live Google read, the metered door's Redis + Mongo checks, the writes), and
 * a cold Vercel instance overran it: the function was killed mid-stream and the
 * browser saw a dropped connection instead of `done`. 120 s keeps every bounded
 * step, plus the 45 s model call, well inside the limit.
 */
export const maxDuration = 120;

export async function GET(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const conversations = await listAssistantConversations(auth.workspace._id);
  return NextResponse.json({ conversations: serializeDocs(conversations) });
}

export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = knowledgeWorkspace(auth.workspace);
  const userId = auth.session.staffUserId ?? "";

  const parsed = startBodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "That request is not valid." }, { status: 400 });
  }

  const run = async (sink?: Parameters<typeof startConversation>[5]) => {
    const started = await startConversation(workspace, userId, parsed.data, undefined, undefined, sink);
    if (!started.ok) return { status: started.status, body: { error: started.message } as Record<string, unknown> };
    // The knowledge the answer was grounded in — returned, never persisted. The
    // assistant page shows its summary; the raw object never leaves the server.
    return {
      status: 201,
      body: {
        conversation: serializeDoc(started.conversation),
        messages: serializeDocs(started.messages),
        context: started.context,
        outcome: started.outcome,
        proposal: started.proposal,
        followUps: started.followUps,
        liveData: started.liveData,
        summary: started.knowledge ? describeKnowledge(started.knowledge) : null,
      } as Record<string, unknown>,
    };
  };
  if (wantsStream(request)) return streamTurnResponse((sink) => run(sink));
  const result = await run();
  return NextResponse.json(result.body, { status: result.status });
}
