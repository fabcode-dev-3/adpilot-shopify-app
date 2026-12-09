import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { decideAssistantAction, decisionBodySchema } from "@/lib/assistant/conversations";
import { serializeDocs } from "@/lib/db/serialize";

// Ported from the SaaS `app/api/workspaces/[id]/assistant/conversations/[conversationId]/actions/[proposalId]/route.ts`
// (Phase 9). Changed only where the conversion forces it: `requireWorkspace(request)` is the
// first statement (S3) in place of `authorizeAssistant(id)`, before the body is parsed; the
// actor is the staff `sub` (S6; `""` when the token carries none, as `decideAssistantAction`
// needs a string). Validation, the atomic claim, statuses and messages are unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// CONFIRM OR CANCEL ONE GUIDED-ACTION PROPOSAL  { decision: "confirm" | "cancel" }
//
// The ONLY way an assistant proposal reaches an ad account, and only by an
// explicit press from the user who asked for it. The proposal must belong to a
// conversation of THIS workspace; it is claimed atomically (a replay or a
// double press gets a 409 and nothing runs), re-validated against the current
// saved state (stale or expired → nothing sent), and then run through the
// EXISTING Meta action — which does its own live reads and Meta-first write.
// The response carries the action's own result, never more.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ conversationId: string; proposalId: string }> };

/** Resume is up to four Meta calls (status read + three writes), each metered and timed. */
export const maxDuration = 60;

export async function POST(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const { conversationId, proposalId } = await ctx.params;

  const parsed = decisionBodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Say whether to confirm or cancel." }, { status: 400 });

  const decided = await decideAssistantAction(
    auth.workspace._id,
    auth.session.staffUserId ?? "",
    conversationId,
    proposalId,
    parsed.data.decision,
  );
  if (!decided.ok) {
    return NextResponse.json({ error: decided.message, proposal: decided.proposal }, { status: decided.status });
  }
  return NextResponse.json({ proposal: decided.proposal, messages: serializeDocs(decided.messages) });
}
