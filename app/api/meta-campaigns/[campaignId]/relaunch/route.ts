import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { prepareMetaRelaunch } from "@/lib/meta-ads/relaunch";

// Ported from the SaaS `app/api/workspaces/[id]/meta-campaigns/[campaignId]/relaunch/route.ts`
// (Phase 8). Changed only where the conversion forces it:
//   · S3: `currentUserId()` + `assertWorkspaceAccess(userId, id)` become
//     `requireWorkspace(request)` as the first statement; `id` is the session's workspace id.
//   · S6: the actor is the Shopify staff `sub` (`userId`); an absent `sub` records as "".
//     There is no owner fallback.
//   · Links: `nextHref` is `/app/meta-pipelines/{id}/preview` (no workspace segment).
// Refusals, statuses and messages are the SaaS's unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// POST — prepare a relaunch of a Meta campaign that was DELETED on Meta.
//
// It asks Meta (a metered read, on a press — never a page load) whether the
// campaign is really gone, and only then clears the old checkpoints so the build
// can be launched again as a NEW campaign. It creates nothing on Meta: the
// launch is the ordinary Preview & launch flow, and the reply says where to go.
// ─────────────────────────────────────────────────────────────────────────────

export async function POST(
  request: Request,
  ctx: { params: Promise<{ campaignId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;
  const userId = auth.session.staffUserId ?? "";
  const { campaignId } = await ctx.params;

  const result = await prepareMetaRelaunch(id, campaignId, userId);
  if (!result.ok) {
    return NextResponse.json({ error: result.message, code: result.code }, { status: result.httpStatus });
  }
  return NextResponse.json({
    prepared: true,
    message: result.message,
    nextHref: `/app/meta-pipelines/${result.metaPipelineId}/preview`,
  });
}
