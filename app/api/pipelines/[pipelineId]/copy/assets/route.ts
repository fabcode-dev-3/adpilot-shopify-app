// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/copy/assets/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3): the workspace comes from the verified Shopify session
// (`requireWorkspace`, called first inside `guardCopyRoute` / `guardAdGroupCopyRoute`), so the
// route takes the `request` and `params` no longer carries a workspace `id`.
import { NextResponse } from "next/server";
import { z } from "zod";
import { guardCopyRoute } from "@/lib/copy/route-helpers";
import { listAdAssets, addAdAsset } from "@/lib/db/repo/campaign-structure";
import { assetProblemsForRow, sameSiteOrProblem } from "@/lib/copy/asset-input";
import { assetServingAdvice, describeAssetProblem } from "@/lib/copy/ad-assets";
import { toAssetUnion } from "@/lib/copy/asset-input";
import { loadStoreContext } from "@/lib/store/knowledge";
import { serializeDoc } from "@/lib/db/serialize";

// ─────────────────────────────────────────────────────────────────────────────
// THIS CAMPAIGN'S AD EXTENSIONS: read them, or add one by hand.
//
// ── A MERCHANT'S OWN ASSET IS VALIDATED AND REFUSED, NEVER TRUNCATED ──
//
// The same rule `PUT /copy` follows for headlines, for the same reason: silently
// shortening a callout somebody wrote means they discover it in their live ad.
// `prepareGeneratedAssets` — which fixes and reports — is for text this app
// generated, and it is not used here.
//
// ── A HAND-ADDED ASSET IS `edited` FROM THE START ──
//
// So the next generation run cannot overwrite it. `replaceGeneratedAssets` only
// clears rows that are neither edited nor approved, and a row a human typed is
// theirs by definition.
// ─────────────────────────────────────────────────────────────────────────────

const createSchema = z.object({
  kind: z.enum(["sitelink", "callout", "structured_snippet"]),
  linkText: z.string().max(200).optional(),
  description1: z.string().max(200).optional(),
  description2: z.string().max(200).optional(),
  finalUrl: z.string().max(2048).optional(),
  calloutText: z.string().max(200).optional(),
  snippetHeader: z.string().max(100).optional(),
  snippetValues: z.array(z.string().max(200)).max(20).optional(),
});

export async function GET(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const guard = await guardCopyRoute(request, ctx.params);
  if (!guard.ok) return guard.response;
  const { workspaceId, pipelineId } = guard.ctx;

  const rows = await listAdAssets(workspaceId, pipelineId);
  const assets = rows.map(toAssetUnion).filter((asset) => asset !== null);

  return NextResponse.json({
    assets: rows.map((row) => serializeDoc(row)),
    // Advisory and blocking NOTHING: three sitelinks is not an error, Google
    // simply will not serve them, which is worth telling someone who spent time
    // writing three.
    advice: assetServingAdvice(assets),
    approved: rows.filter((row) => row.approved).length,
  });
}

export async function POST(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const guard = await guardCopyRoute(request, ctx.params);
  if (!guard.ok) return guard.response;
  const { workspaceId, pipelineId } = guard.ctx;

  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Check this asset and try again.", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const problems = assetProblemsForRow(parsed.data);
  if (problems.length > 0) {
    // REFUSED, NOT FIXED — and every problem at once, so one pass fixes them all.
    return NextResponse.json(
      { error: "Google would refuse this asset.", problems: problems.map(describeAssetProblem) },
      { status: 400 },
    );
  }

  if (parsed.data.kind === "sitelink") {
    const store = await loadStoreContext(workspaceId);
    const urlProblem = sameSiteOrProblem(parsed.data.finalUrl ?? "", store?.storeUrl ?? null);
    if (urlProblem) return NextResponse.json({ error: urlProblem }, { status: 400 });
  }

  const row = await addAdAsset(workspaceId, pipelineId, {
    kind: parsed.data.kind,
    linkText: parsed.data.linkText?.trim(),
    description1: parsed.data.description1?.trim(),
    description2: parsed.data.description2?.trim(),
    finalUrl: parsed.data.finalUrl?.trim(),
    calloutText: parsed.data.calloutText?.trim(),
    snippetHeader: parsed.data.snippetHeader?.trim(),
    snippetValues: parsed.data.snippetValues?.map((value) => value.trim()).filter(Boolean),
    // A human wrote it, so it is theirs — protected from the next regeneration.
    edited: true,
  });

  return NextResponse.json({ asset: serializeDoc(row) }, { status: 201 });
}
