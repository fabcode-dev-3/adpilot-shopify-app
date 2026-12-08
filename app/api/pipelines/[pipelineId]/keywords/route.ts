import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findPipeline, advanceStage } from "@/lib/db/repo/pipelines";
import {
  listKeywords,
  keywordCounts,
  replaceKeywordsForSource,
  setKeywordInclusion,
  deleteKeywordsByIds,
} from "@/lib/db/repo/campaign-build";
import { prepareKeywords, REJECTION_MESSAGES } from "@/lib/keywords/match-types";
import { KEYWORD_MATCH_TYPE_VALUES } from "@/lib/domain/vocabulary";
import { describeSource } from "@/lib/keywords/keyword-source";
import { inclusionUpdateFor } from "@/lib/keywords/selection";
import { serializeDocs } from "@/lib/db/serialize";

// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/keywords/route.ts` (Phase 7). Changes forced by S3/S6 only:
// the workspace comes from the verified Shopify session (`requireWorkspace(request)`, the first
// statement of every handler, before the body is parsed) instead of a URL `[id]` segment, so
// `params` carries only `pipelineId`. The workspace id is still named `id` below so every
// repository call, validation, refusal, status code and message is the SaaS's, unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// A pipeline's keyword set: read it, or replace it.
//
// PUT REPLACES ONE SOURCE RATHER THAN APPENDING, AND RATHER THAN REPLACING
// EVERYTHING. A keyword set is a SET, so appending would accumulate every list a
// merchant ever submitted and Google would reject the launch for duplicates —
// but replacing the WHOLE pipeline would be the reference's data-loss bug, where
// uploading a CSV silently wiped a generated research run. The request names ONE
// source and only that source's rows are replaced; the other three are untouched
// by construction. See `lib/keywords/keyword-source.ts`.
//
// EVERYTHING THE NORMALIZER CHANGED IS REPORTED BACK. `prepareKeywords` returns
// three lists and this route returns all three: what was accepted, what was
// refused and why, and what collapsed as a duplicate. A route that quietly
// stored 180 of 200 submitted keywords would be the reference's silently-
// truncated-page bug in a new place.
//
// NO THIRD-PARTY CALL HAPPENS HERE. This is the merchant's own list (typed, or
// pasted from a Keyword Planner CSV). Keyword RESEARCH — DataForSEO, Claude
// scoring — is a separate, metered, queued operation and is not part of Step 5's
// campaign path.
// ─────────────────────────────────────────────────────────────────────────────

const putSchema = z.object({
  keywords: z
    .array(
      z.object({
        text: z.string().min(1).max(200),
        matchType: z.enum(KEYWORD_MATCH_TYPE_VALUES),
        avgMonthlySearches: z.number().int().nonnegative().optional(),
        competition: z.string().max(40).optional(),
        topOfPageBidLowMicros: z.number().int().nonnegative().optional(),
        topOfPageBidHighMicros: z.number().int().nonnegative().optional(),
      }),
    )
    // A cap on the REQUEST, distinct from the per-launch cap: this stops a
    // 50,000-row CSV paste becoming one enormous insert.
    .max(2_000),
  /**
   * WHICH SOURCE THIS RUN REPLACES. One per request, not one per row: a request
   * IS one research run, and a body mixing sources would have no single set of
   * rows to replace. `seed` is refused here — seeds are written by the research
   * step that produced them, never by a merchant's own submission.
   */
  source: z.enum(["planner", "manual", "store", "generated"]).default("manual"),
});

export async function GET(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;
  const { pipelineId } = await ctx.params;

  const pipeline = await findPipeline(id, pipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This campaign build was not found." }, { status: 404 });
  }

  const [keywords, counts] = await Promise.all([
    listKeywords(id, pipelineId),
    keywordCounts(id, pipelineId),
  ]);
  return NextResponse.json({ keywords: serializeDocs(keywords), counts });
}

export async function PUT(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;
  const { pipelineId } = await ctx.params;

  const pipeline = await findPipeline(id, pipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This campaign build was not found." }, { status: 404 });
  }

  const parsed = putSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Check the keyword list and try again.", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const prepared = prepareKeywords(parsed.data.keywords);

  // The source travels with every row so register item V6 stays answerable: a
  // `planner` row is subject to it, a `manual` one is the merchant's own words
  // and is not.
  const written = await replaceKeywordsForSource(
    id,
    pipelineId,
    parsed.data.source,
    prepared.accepted.map((keyword, index) => ({
      text: keyword.text,
      matchType: keyword.matchType,
      avgMonthlySearches: parsed.data.keywords[index]?.avgMonthlySearches,
      competition: parsed.data.keywords[index]?.competition,
      topOfPageBidLowMicros: parsed.data.keywords[index]?.topOfPageBidLowMicros,
      topOfPageBidHighMicros: parsed.data.keywords[index]?.topOfPageBidHighMicros,
    })),
  );

  if (prepared.accepted.length > 0) {
    await advanceStage(id, pipelineId, "keywords_ready");
  }

  return NextResponse.json({
    source: parsed.data.source,
    sourceLabel: describeSource(parsed.data.source),
    accepted: prepared.accepted.length,
    written,
    // WHAT WE CHANGED, reported rather than discovered later.
    rejected: prepared.rejected.map((entry) => ({
      keyword: entry.original,
      reason: REJECTION_MESSAGES[entry.reason],
    })),
    duplicates: prepared.duplicates.map((entry) => entry.original),
    normalized: prepared.accepted
      .filter((keyword) => keyword.text !== keyword.original)
      .map((keyword) => ({ from: keyword.original, to: keyword.text })),
  });
}

// ── the merchant's own decisions ─────────────────────────────────────────────
//
// PUT above replaces a research COHORT. These two express something PUT cannot:
// "I have read this table and I want these rows in, those rows out, and that one
// gone." Without them the launch set is whatever the classifier last decided,
// and the approval screen is a display rather than a decision.
//
// BATCHED, unlike the reference, which fires one request per keyword and so
// sends several hundred for a single "select all" — each one its own round trip,
// its own auth check and its own chance to half-succeed. One request means the
// merchant's decision either lands or does not.

const patchSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(5_000),
  enabled: z.boolean(),
});

export async function PATCH(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;
  const { pipelineId } = await ctx.params;

  const pipeline = await findPipeline(id, pipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This campaign build was not found." }, { status: 404 });
  }

  const parsed = patchSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Send the keyword ids to change and whether they should be selected." },
      { status: 400 },
    );
  }

  // THE CURRENT VERDICTS ARE READ FIRST, and that read is the whole reason this
  // is not a one-liner: `inclusionUpdateFor` must leave a never-analyzed row's
  // null verdict alone, or the row silently drops out of the analysis queue
  // (`unclassifiedScope` selects on `verdict: null`). Scoped to the workspace by
  // `listKeywords`, so an id from another tenant is simply not found here.
  const wanted = new Set(parsed.data.ids);
  const current = new Map(
    (await listKeywords(id, pipelineId, 5_000))
      .filter((row) => wanted.has(String(row._id)))
      .map((row) => [String(row._id), row.verdict ?? null] as const),
  );

  const updated = await setKeywordInclusion(
    id,
    pipelineId,
    parsed.data.ids.map((keywordId) =>
      inclusionUpdateFor(keywordId, parsed.data.enabled, current.get(keywordId) ?? null),
    ),
  );

  const counts = await keywordCounts(id, pipelineId);
  // `requested` and `updated` are BOTH returned. They differ when a row already
  // held the target state, and they also differ when an id belongs to another
  // workspace and matched nothing — the caller is owed the difference rather
  // than a number that looks like success.
  return NextResponse.json({ requested: parsed.data.ids.length, updated, counts });
}

const deleteSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(5_000),
});

export async function DELETE(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;
  const { pipelineId } = await ctx.params;

  const pipeline = await findPipeline(id, pipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This campaign build was not found." }, { status: 404 });
  }

  const parsed = deleteSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Send the ids of the keywords to remove." },
      { status: 400 },
    );
  }

  const deleted = await deleteKeywordsByIds(id, pipelineId, parsed.data.ids);
  const counts = await keywordCounts(id, pipelineId);
  return NextResponse.json({ requested: parsed.data.ids.length, deleted, counts });
}
