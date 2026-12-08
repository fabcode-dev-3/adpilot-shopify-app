// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/copy/assets/generate/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3): the workspace comes from the verified Shopify session
// (`requireWorkspace`, called first inside `guardCopyRoute` / `guardAdGroupCopyRoute`), so the
// route takes the `request` and `params` no longer carries a workspace `id`.
import { NextResponse } from "next/server";
import { guardCopyRoute, providerStatus } from "@/lib/copy/route-helpers";
import { loadCopyContext } from "@/lib/copy/load-context";
import { generateCampaignAssets } from "@/lib/copy/generate-assets";
import { listAdAssets, replaceGeneratedAssets } from "@/lib/db/repo/campaign-structure";
import { serializeDoc } from "@/lib/db/serialize";

// ─────────────────────────────────────────────────────────────────────────────
// GENERATE ALL THREE ASSET GROUPS.
//
// ── IT PERSISTS, AND THAT IS NOT A DETAIL ──
//
// The reference's equivalent returned the assets WITHOUT saving them: the page
// dropped them into local state and required a separate Save. Combined with a
// card labelled "strongly recommended", the result was that five of five ad
// copies in its live database had zero sitelinks, callouts and snippets.
//
// ── WHAT IT REPLACES IS NARROW, AND EACH EXCLUSION HAS A REASON ──
//
// `replaceGeneratedAssets` clears only rows that are neither EDITED nor
// APPROVED, per kind. A merchant's own wording survives because they wrote it;
// an approved row survives because approval is a decision about a specific
// string and swapping the string underneath it would carry the approval onto
// text nobody approved.
//
// ── NOTHING GENERATED HERE IS APPROVED ──
//
// These are proposals. Only approved assets are ever sent to Google.
// ─────────────────────────────────────────────────────────────────────────────

export const maxDuration = 120;

export async function POST(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const guard = await guardCopyRoute(request, ctx.params);
  if (!guard.ok) return guard.response;
  const { workspaceId, pipelineId } = guard.ctx;

  const loaded = await loadCopyContext(workspaceId, pipelineId);
  if (!loaded.ok) {
    return NextResponse.json(
      {
        error: "Assets cannot be written yet — they are built from your own site and keywords.",
        blockers: loaded.blockers,
      },
      { status: 409 },
    );
  }

  const { context, candidates, notes } = loaded.loaded;
  const result = await generateCampaignAssets({ workspaceId, context, candidates });
  if (!result.ok) {
    return NextResponse.json(
      { error: result.message, retryable: result.retryable },
      { status: providerStatus(result.code) },
    );
  }

  const { sitelinks, callouts, snippets, warnings } = result.value;

  await Promise.all([
    replaceGeneratedAssets(
      workspaceId,
      pipelineId,
      "sitelink",
      sitelinks.map((asset) => ({
        kind: "sitelink" as const,
        linkText: asset.linkText,
        description1: asset.description1 ?? undefined,
        description2: asset.description2 ?? undefined,
        finalUrl: asset.finalUrl,
      })),
    ),
    replaceGeneratedAssets(
      workspaceId,
      pipelineId,
      "callout",
      callouts.map((asset) => ({ kind: "callout" as const, calloutText: asset.calloutText })),
    ),
    replaceGeneratedAssets(
      workspaceId,
      pipelineId,
      "structured_snippet",
      snippets.map((asset) => ({
        kind: "structured_snippet" as const,
        snippetHeader: asset.snippetHeader,
        snippetValues: asset.snippetValues,
      })),
    ),
  ]);

  const rows = await listAdAssets(workspaceId, pipelineId);

  return NextResponse.json({
    assets: rows.map((row) => serializeDoc(row)),
    // Everything that was dropped and why, so a thin result is explained rather
    // than looking like the generator did nothing.
    warnings: [...notes, ...warnings],
  });
}
