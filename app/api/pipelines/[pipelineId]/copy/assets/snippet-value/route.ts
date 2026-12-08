// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/copy/assets/snippet-value/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3): the workspace comes from the verified Shopify session
// (`requireWorkspace`, called first inside `guardCopyRoute` / `guardAdGroupCopyRoute`), so the
// route takes the `request` and `params` no longer carries a workspace `id`.
import { NextResponse } from "next/server";
import { z } from "zod";
import { guardCopyRoute, providerStatus } from "@/lib/copy/route-helpers";
import { loadCopyContext } from "@/lib/copy/load-context";
import { generateExtraSnippetValue } from "@/lib/copy/generate-assets";
import { listAdAssets, updateAdAsset } from "@/lib/db/repo/campaign-structure";
import { MAX_SNIPPET_VALUES } from "@/lib/copy/ad-assets";
import { serializeDoc } from "@/lib/db/serialize";

// ─────────────────────────────────────────────────────────────────────────────
// "+ ADD WITH AI" — one more structured-snippet value, in one group.
//
// The strictest of the three, because a snippet value is Google listing what
// this business OFFERS. Every word must be one the business's own text uses and
// no campaign negative may appear — the two rules that stop a live "Trip
// Posters" for a business whose real category is "Travel Posters".
//
// ── EXISTING VALUES ARE READ ACROSS EVERY GROUP ──
//
// The same category listed under both "Styles" and "Types" is a duplicate to the
// searcher regardless of which header it sits under.
//
// ── ADDING A VALUE MARKS THE GROUP EDITED ──
//
// It goes through `updateAdAsset`, which sets `edited: true` on any content
// change. That is correct here: the group now contains a value chosen in this
// merchant's session, and a regeneration must not silently discard it.
// ─────────────────────────────────────────────────────────────────────────────

export const maxDuration = 60;

const bodySchema = z.object({ assetId: z.string().min(1).max(100) });

export async function POST(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const guard = await guardCopyRoute(request, ctx.params);
  if (!guard.ok) return guard.response;
  const { workspaceId, pipelineId } = guard.ctx;

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Which snippet group should this be added to?" }, { status: 400 });
  }

  const rows = await listAdAssets(workspaceId, pipelineId);
  const target = rows.find(
    (row) => String(row._id) === parsed.data.assetId && row.kind === "structured_snippet",
  );
  if (!target) {
    return NextResponse.json({ error: "That snippet group was not found." }, { status: 404 });
  }

  const header = (target.snippetHeader ?? "").trim();
  if (!header) {
    return NextResponse.json(
      { error: "Choose a header for this group first — the value has to fit it." },
      { status: 400 },
    );
  }

  const values = (target.snippetValues ?? []).map((v) => v.trim()).filter(Boolean);
  if (values.length >= MAX_SNIPPET_VALUES) {
    return NextResponse.json(
      { error: `Google accepts at most ${MAX_SNIPPET_VALUES} values per group — remove one before adding another.` },
      { status: 409 },
    );
  }

  const loaded = await loadCopyContext(workspaceId, pipelineId);
  if (!loaded.ok) {
    return NextResponse.json(
      { error: "A snippet value comes from your own categories, and that evidence is missing.", blockers: loaded.blockers },
      { status: 409 },
    );
  }

  // Values from EVERY group, not just this one — see the header.
  const allValues = rows
    .filter((row) => row.kind === "structured_snippet")
    .flatMap((row) => (row.snippetValues ?? []).map((v) => v.trim()).filter(Boolean));

  const result = await generateExtraSnippetValue({
    workspaceId,
    context: loaded.loaded.context,
    header,
    existing: allValues,
  });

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
          "No new value could be written from your real categories — every one is already listed, or the " +
          "suggestion named something your site does not mention. Re-crawl your site, or add a value manually.",
      },
      { status: 422 },
    );
  }

  const asset = await updateAdAsset(workspaceId, pipelineId, parsed.data.assetId, {
    snippetValues: [...values, result.value],
  });

  return NextResponse.json({ asset: asset ? serializeDoc(asset) : null, value: result.value });
}
