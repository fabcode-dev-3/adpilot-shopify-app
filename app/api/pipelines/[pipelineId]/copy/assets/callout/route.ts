// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/copy/assets/callout/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3): the workspace comes from the verified Shopify session
// (`requireWorkspace`, called first inside `guardCopyRoute` / `guardAdGroupCopyRoute`), so the
// route takes the `request` and `params` no longer carries a workspace `id`.
import { NextResponse } from "next/server";
import { guardCopyRoute, providerStatus } from "@/lib/copy/route-helpers";
import { loadCopyContext } from "@/lib/copy/load-context";
import { generateExtraCallout } from "@/lib/copy/generate-assets";
import { listAdAssets, addAdAsset } from "@/lib/db/repo/campaign-structure";
import { MAX_CALLOUTS } from "@/lib/copy/ad-assets";
import { serializeDoc } from "@/lib/db/serialize";

// ─────────────────────────────────────────────────────────────────────────────
// "+ ADD WITH AI" — one more callout. Same shape and same reasoning as the
// sitelink route beside it: Generate rewrites the whole group, so a merchant who
// has curated their callouts and wants a ninth needs this rather than a rewrite.
//
// The grounding is the SAME as the bulk path — nothing checkable that this
// business's own text does not state — so a one-at-a-time suggestion cannot make
// a claim the batch would have refused.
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
    .filter((row) => row.kind === "callout" && (row.calloutText ?? "").trim())
    .map((row) => row.calloutText ?? "");

  if (existing.length >= MAX_CALLOUTS) {
    return NextResponse.json(
      { error: `Google accepts at most ${MAX_CALLOUTS} callouts — remove one before adding another.` },
      { status: 409 },
    );
  }

  const loaded = await loadCopyContext(workspaceId, pipelineId);
  if (!loaded.ok) {
    return NextResponse.json(
      { error: "A callout is written from your own site, and that evidence is missing.", blockers: loaded.blockers },
      { status: 409 },
    );
  }

  const result = await generateExtraCallout({ workspaceId, context: loaded.loaded.context, existing });
  if (!result.ok) {
    return NextResponse.json(
      { error: result.message, retryable: result.retryable },
      { status: providerStatus(result.code) },
    );
  }

  if (!result.value) {
    return NextResponse.json(
      {
        error:
          "No new callout could be written — the suggestion repeated one you already have, or made a " +
          "claim your site does not support. Add one manually instead.",
      },
      { status: 422 },
    );
  }

  const asset = await addAdAsset(workspaceId, pipelineId, {
    kind: "callout",
    calloutText: result.value,
  });

  return NextResponse.json({ asset: serializeDoc(asset) }, { status: 201 });
}
