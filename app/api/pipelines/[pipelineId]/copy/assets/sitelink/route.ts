// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/copy/assets/sitelink/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3): the workspace comes from the verified Shopify session
// (`requireWorkspace`, called first inside `guardCopyRoute` / `guardAdGroupCopyRoute`), so the
// route takes the `request` and `params` no longer carries a workspace `id`.
import { NextResponse } from "next/server";
import { guardCopyRoute, providerStatus } from "@/lib/copy/route-helpers";
import { loadCopyContext } from "@/lib/copy/load-context";
import { generateExtraSitelink } from "@/lib/copy/generate-assets";
import { listAdAssets, addAdAsset } from "@/lib/db/repo/campaign-structure";
import { MAX_SITELINKS } from "@/lib/copy/ad-assets";
import { serializeDoc } from "@/lib/db/serialize";

// ─────────────────────────────────────────────────────────────────────────────
// "+ ADD WITH AI" — one more sitelink.
//
// Generate rewrites all three asset groups at once, so a merchant who has
// curated their sitelinks and just wants a fourth had to type it by hand or lose
// their work. This is the AI twin of the manual add beside it.
//
// ── IT PERSISTS ──
//
// The reference shipped this NOT persisting, reasoning that Save should write
// it, and that was wrong in practice: a merchant clicked it, saw the sitelink
// appear, refreshed, and it was gone. A one-click action that visibly succeeds
// and then silently discards its result is worse than no button.
//
// ── IT IS NOT APPROVED ──
//
// Added `edited: false`, so it is a proposal like any other generated row — a
// regeneration may replace it, and it is not sent until someone approves it.
//
// ── THE EXISTING SITELINKS COME FROM THE DATABASE, NOT THE CLIENT ──
//
// A deliberate divergence from the reference, which takes them from the page so
// unsaved edits count. This project's assets are saved per row as they are
// edited, so there is no unsaved state to miss — and trusting the client here
// would let a caller understate what exists and walk past the cap.
// ─────────────────────────────────────────────────────────────────────────────

export const maxDuration = 60;

export async function POST(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const guard = await guardCopyRoute(request, ctx.params);
  if (!guard.ok) return guard.response;
  const { workspaceId, pipelineId } = guard.ctx;

  const rows = await listAdAssets(workspaceId, pipelineId);
  const existing = rows
    .filter((row) => row.kind === "sitelink" && (row.linkText ?? "").trim() && (row.finalUrl ?? "").trim())
    .map((row) => ({ linkText: row.linkText ?? "", finalUrl: row.finalUrl ?? "" }));

  if (existing.length >= MAX_SITELINKS) {
    return NextResponse.json(
      { error: `Google shows at most ${MAX_SITELINKS} sitelinks — remove one before adding another.` },
      { status: 409 },
    );
  }

  const loaded = await loadCopyContext(workspaceId, pipelineId);
  if (!loaded.ok) {
    return NextResponse.json(
      { error: "A sitelink is written from your own pages, and that evidence is missing.", blockers: loaded.blockers },
      { status: 409 },
    );
  }

  const result = await generateExtraSitelink({
    workspaceId,
    context: loaded.loaded.context,
    candidates: loaded.loaded.candidates,
    existing,
  });

  if (!result.ok) {
    return NextResponse.json(
      { error: result.message, retryable: result.retryable },
      { status: providerStatus(result.code) },
    );
  }

  if (!result.value) {
    // NEVER A PLACEHOLDER. Either every real page is already linked, or what
    // came back duplicated one — both are "nothing to add", and the manual
    // button is still right there.
    return NextResponse.json(
      {
        error:
          "No new sitelink could be written from your real pages — every page we know of is already " +
          "linked, or the suggestion repeated one. Add one manually, or re-crawl your site to find more pages.",
      },
      { status: 422 },
    );
  }

  const asset = await addAdAsset(workspaceId, pipelineId, {
    kind: "sitelink",
    linkText: result.value.linkText,
    description1: result.value.description1 ?? undefined,
    description2: result.value.description2 ?? undefined,
    finalUrl: result.value.finalUrl,
  });

  return NextResponse.json({ asset: serializeDoc(asset) }, { status: 201 });
}
