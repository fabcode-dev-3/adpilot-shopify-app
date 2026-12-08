// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/copy/assets/[assetId]/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3): the workspace comes from the verified Shopify session
// (`requireWorkspace`, called first inside `guardCopyRoute` / `guardAdGroupCopyRoute`), so the
// route takes the `request` and `params` no longer carries a workspace `id`. `assetId` is read
// after the guard (the SaaS read it first) so the session check is the first thing done.
import { NextResponse } from "next/server";
import { z } from "zod";
import { guardCopyRoute } from "@/lib/copy/route-helpers";
import { listAdAssets, updateAdAsset, deleteAdAsset } from "@/lib/db/repo/campaign-structure";
import { assetProblemsForRow, sameSiteOrProblem } from "@/lib/copy/asset-input";
import { describeAssetProblem } from "@/lib/copy/ad-assets";
import { loadStoreContext } from "@/lib/store/knowledge";
import { serializeDoc } from "@/lib/db/serialize";

// ─────────────────────────────────────────────────────────────────────────────
// EDIT, APPROVE OR DELETE ONE AD EXTENSION.
//
// ── EDITING AND APPROVING ARE DIFFERENT ACTIONS, AND THE MODEL KNOWS IT ──
//
// A content change sets `edited: true`, which protects the row from the next
// regeneration. Approving does NOT: that is a decision ABOUT the text, not a
// change TO it, and marking it edited would freeze a generated asset the
// merchant merely ticked.
//
// ── THE VALIDATION IS THE MERGED ROW, NOT THE PATCH ──
//
// A patch that clears a sitelink's first description while leaving the second is
// only invalid once you look at both. Validating the patch alone would accept it
// and store a sitelink Google will not serve.
// ─────────────────────────────────────────────────────────────────────────────

const patchSchema = z.object({
  linkText: z.string().max(200).optional(),
  description1: z.string().max(200).optional(),
  description2: z.string().max(200).optional(),
  finalUrl: z.string().max(2048).optional(),
  calloutText: z.string().max(200).optional(),
  snippetHeader: z.string().max(100).optional(),
  snippetValues: z.array(z.string().max(200)).max(20).optional(),
  approved: z.boolean().optional(),
  position: z.number().int().nonnegative().max(100).optional(),
});

export async function PATCH(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string; assetId: string }> },
) {
  const guard = await guardCopyRoute(request, ctx.params);
  if (!guard.ok) return guard.response;
  const { workspaceId, pipelineId } = guard.ctx;
  const { assetId } = await ctx.params;

  const parsed = patchSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Check this asset and try again.", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  // Read within the tenant scope, so an id from another workspace is simply not
  // found rather than patched.
  const current = (await listAdAssets(workspaceId, pipelineId)).find((row) => String(row._id) === assetId);
  if (!current) {
    return NextResponse.json({ error: "That asset was not found." }, { status: 404 });
  }

  const merged = {
    kind: current.kind,
    linkText: parsed.data.linkText ?? current.linkText,
    description1: parsed.data.description1 ?? current.description1,
    description2: parsed.data.description2 ?? current.description2,
    finalUrl: parsed.data.finalUrl ?? current.finalUrl,
    calloutText: parsed.data.calloutText ?? current.calloutText,
    snippetHeader: parsed.data.snippetHeader ?? current.snippetHeader,
    snippetValues: parsed.data.snippetValues ?? current.snippetValues,
  };

  const problems = assetProblemsForRow(merged);
  if (problems.length > 0) {
    return NextResponse.json(
      { error: "Google would refuse this asset.", problems: problems.map(describeAssetProblem) },
      { status: 400 },
    );
  }

  if (merged.kind === "sitelink") {
    const store = await loadStoreContext(workspaceId);
    const urlProblem = sameSiteOrProblem(merged.finalUrl ?? "", store?.storeUrl ?? null);
    if (urlProblem) return NextResponse.json({ error: urlProblem }, { status: 400 });
  }

  const row = await updateAdAsset(workspaceId, pipelineId, assetId, {
    ...(parsed.data.linkText !== undefined && { linkText: parsed.data.linkText.trim() }),
    ...(parsed.data.description1 !== undefined && { description1: parsed.data.description1.trim() }),
    ...(parsed.data.description2 !== undefined && { description2: parsed.data.description2.trim() }),
    ...(parsed.data.finalUrl !== undefined && { finalUrl: parsed.data.finalUrl.trim() }),
    ...(parsed.data.calloutText !== undefined && { calloutText: parsed.data.calloutText.trim() }),
    ...(parsed.data.snippetHeader !== undefined && { snippetHeader: parsed.data.snippetHeader.trim() }),
    ...(parsed.data.snippetValues !== undefined && {
      snippetValues: parsed.data.snippetValues.map((v) => v.trim()).filter(Boolean),
    }),
    ...(parsed.data.approved !== undefined && { approved: parsed.data.approved }),
    ...(parsed.data.position !== undefined && { position: parsed.data.position }),
  });

  return NextResponse.json({ asset: row ? serializeDoc(row) : null });
}

export async function DELETE(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string; assetId: string }> },
) {
  const guard = await guardCopyRoute(request, ctx.params);
  if (!guard.ok) return guard.response;
  const { workspaceId, pipelineId } = guard.ctx;
  const { assetId } = await ctx.params;

  const removed = await deleteAdAsset(workspaceId, pipelineId, assetId);
  if (!removed) return NextResponse.json({ error: "That asset was not found." }, { status: 404 });

  return NextResponse.json({ deleted: true });
}
