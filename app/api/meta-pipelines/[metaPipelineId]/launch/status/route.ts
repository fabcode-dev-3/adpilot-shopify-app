import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { loadMetaLaunchState } from "@/lib/meta-ads/launch-status";

// Ported from the SaaS
// `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/launch/status/route.ts` (Phase 8).
// Changed only by S3: `requireWorkspace(request)` replaces `currentUserId()` +
// `assertWorkspaceAccess(userId, id)` as the first statement. The read and answers are unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// GET — WHERE THIS LAUNCH IS, FROM STORED ROWS ONLY.
//
// The Launch modal polls this after a 202, so "Launch submitted" is followed by
// the REAL outcome — launched (campaign + ad set + ad recorded) or failed (with
// the step and what already exists) — rather than assumed from the request
// having been accepted. No Graph call and no spend: safe to poll.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ metaPipelineId: string }> };

export async function GET(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const { metaPipelineId } = await ctx.params;

  const state = await loadMetaLaunchState(workspace._id, metaPipelineId);
  if (!state) {
    return NextResponse.json({ error: "This Meta campaign was not found." }, { status: 404 });
  }
  return NextResponse.json({ launch: state });
}
