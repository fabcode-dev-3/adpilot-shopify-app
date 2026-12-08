// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/copy/policy-fix/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3): the workspace comes from the verified Shopify session
// (`requireWorkspace`, called first inside `guardCopyRoute` / `guardAdGroupCopyRoute`), so the
// route takes the `request` and `params` no longer carries a workspace `id`.
import { NextResponse } from "next/server";
import { guardCopyRoute } from "@/lib/copy/route-helpers";
import { loadCopyContext } from "@/lib/copy/load-context";
import { findAdCopy } from "@/lib/db/repo/campaign-build";
import { answerFixRequest } from "@/lib/copy/policy-fix-route";

// SUGGEST A FIX FOR ONE FLAGGED LINE of the campaign's own ad. Writes nothing:
// the merchant applies it through the ad copy PUT, or discards it.
export const maxDuration = 120;

export async function POST(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const guard = await guardCopyRoute(request, ctx.params);
  if (!guard.ok) return guard.response;
  const { workspaceId, pipelineId } = guard.ctx;

  const copy = await findAdCopy(workspaceId, pipelineId);
  if (!copy || copy.headlines.length === 0) {
    return NextResponse.json({ error: "There is no saved ad copy to fix." }, { status: 404 });
  }

  const loaded = await loadCopyContext(workspaceId, pipelineId);
  if (!loaded.ok) {
    return NextResponse.json(
      { error: "A fix is judged against your own site, and that evidence is missing.", blockers: loaded.blockers },
      { status: 409 },
    );
  }

  return answerFixRequest({
    workspaceId,
    body: await request.json().catch(() => null),
    headlines: copy.headlines,
    descriptions: copy.descriptions,
    issues: copy.policyIssues ?? [],
    context: loaded.loaded.context,
  });
}
