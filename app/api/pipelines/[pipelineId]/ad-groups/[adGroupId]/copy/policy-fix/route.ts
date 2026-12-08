// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/ad-groups/[adGroupId]/copy/policy-fix/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3): the workspace comes from the verified Shopify session
// (`requireWorkspace`, called first inside `guardCopyRoute` / `guardAdGroupCopyRoute`), so the
// route takes the `request` and `params` no longer carries a workspace `id`.
import { NextResponse } from "next/server";
import { guardAdGroupCopyRoute } from "@/lib/copy/route-helpers";
import { loadAdGroupCopyContext } from "@/lib/copy/load-context";
import { findAdGroupCopy } from "@/lib/db/repo/ad-group-copy";
import { answerFixRequest } from "@/lib/copy/policy-fix-route";

// SUGGEST A FIX FOR ONE FLAGGED LINE of one ad group's own ad, judged in THAT
// group's context. Writes nothing: apply goes through the group's copy PUT.
export const maxDuration = 120;

export async function POST(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string; adGroupId: string }> },
) {
  const guard = await guardAdGroupCopyRoute(request, ctx.params);
  if (!guard.ok) return guard.response;
  const { workspaceId, pipelineId, adGroupId } = guard.ctx;

  const copy = await findAdGroupCopy(workspaceId, pipelineId, adGroupId);
  if (!copy || copy.headlines.length === 0) {
    return NextResponse.json({ error: "This ad group has no saved copy to fix." }, { status: 404 });
  }

  const loaded = await loadAdGroupCopyContext(workspaceId, pipelineId, adGroupId);
  if (!loaded.ok) {
    return NextResponse.json(
      { error: "A fix is judged against your own site, and that evidence is missing." },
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
