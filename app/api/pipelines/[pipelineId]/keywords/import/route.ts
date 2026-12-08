import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { findPipeline, advanceStage } from "@/lib/db/repo/pipelines";
import { replaceKeywordsForSource } from "@/lib/db/repo/campaign-build";
import {
  parsePlannerCsv,
  preFilterRows,
  toMicros,
  PlannerParseError,
  MAX_PLANNER_ROWS,
} from "@/lib/keywords/planner-parser";
import { prepareKeywords, REJECTION_MESSAGES } from "@/lib/keywords/match-types";

// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/keywords/import/route.ts` (Phase 7). Changes forced by S3/S6 only:
// the workspace comes from the verified Shopify session (`requireWorkspace(request)`, the first
// statement of every handler, before the body is parsed) instead of a URL `[id]` segment, so
// `params` carries only `pipelineId`. The workspace id is still named `id` below so every
// repository call, validation, refusal, status code and message is the SaaS's, unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// UPLOADING A GOOGLE KEYWORD PLANNER EXPORT.
//
// One of the four keyword sources, and the one register item **V6** covers —
// which is why the rows are stamped `planner` at the point of parse rather than
// inferred later. `replaceKeywordsForSource` replaces only this source's rows,
// so uploading a CSV cannot wipe a merchant's pasted list or a generated set.
// The reference's import route ran `deleteMany({ pipelineId, isImported: true })`
// and silently did exactly that.
//
// ── EVERYTHING THAT HAPPENED TO THE FILE IS REPORTED ──
//
// Parsed, skipped, pre-filtered with a reason each, normalized, deduped, and
// refused. A CSV of 300 rows that becomes 180 keywords must say where the other
// 120 went, or the merchant is left comparing two numbers with no explanation
// between them.
//
// ── THE BODY IS `multipart/form-data`, NOT JSON ──
//
// A Keyword Planner export is UTF-16 with a BOM about half the time, and
// base64-ing it through a JSON body would mean decoding it twice and losing the
// byte-order mark that tells the parser which decoder to use. The raw bytes go
// straight to `parsePlannerCsv`, which reads the BOM itself.
//
// NO THIRD-PARTY CALL HAPPENS HERE, and no model is asked anything. This is
// parsing a file the merchant already has. Classification is `/analyze`, which
// is separately metered.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The largest upload accepted, in bytes.
 *
 * A ceiling on a MULTI-TENANT REQUEST rather than a Google limit: a Keyword
 * Planner export of the 5,000 rows this app stores is well under a megabyte, and
 * without a bound one merchant can hold a shared function's memory with a file
 * that was never going to be a keyword list. Refused with the size, so it is
 * clear the file was the problem and not the format.
 */
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

export async function POST(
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

  let file: File | null = null;
  try {
    const form = await request.formData();
    const value = form.get("file");
    if (value instanceof File) file = value;
  } catch {
    return NextResponse.json(
      { error: "Upload the CSV as a file field named \"file\"." },
      { status: 400 },
    );
  }

  if (!file) {
    return NextResponse.json(
      { error: "No file was uploaded. Choose the CSV you downloaded from Keyword Planner." },
      { status: 400 },
    );
  }

  if (file.size > MAX_UPLOAD_BYTES) {
    return NextResponse.json(
      {
        error:
          `That file is ${Math.round(file.size / 1024 / 1024)} MB and this app accepts up to ` +
          `${MAX_UPLOAD_BYTES / 1024 / 1024} MB. A Keyword Planner export of ` +
          `${MAX_PLANNER_ROWS.toLocaleString()} rows is far smaller than that, so this is ` +
          "probably not the file you meant to send.",
      },
      { status: 413 },
    );
  }

  let parsed;
  try {
    parsed = parsePlannerCsv(await file.arrayBuffer());
  } catch (err) {
    if (err instanceof PlannerParseError) {
      // The parser's own sentence, which names the exact menu path that
      // produces a valid file. Re-wording it here would give the merchant two
      // different explanations of one problem.
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    throw err;
  }

  // The SHARED pre-filter — the same one every source runs, so a keyword the
  // brand filter refuses is refused whichever way it arrived.
  const filtered = preFilterRows(parsed.rows);

  // ── MATCH TYPE ON AN IMPORT ────────────────────────────────────────────────
  //
  // A KEYWORD PLANNER EXPORT CARRIES NO MATCH TYPE. Its columns are keyword,
  // volume, competition, bid range and the two trend figures — there is no
  // match-type field to read, in this app's parser or in the reference's, so
  // nothing here is being discarded or overwritten. A value has to be chosen.
  //
  // `exact`, which is what the reference writes on import and the value its
  // `Keyword` model defaults to. It had been `phrase` here, and that is the
  // reason every imported row read "Phrase" in the table: not a parsed value
  // being clobbered, but a different placeholder from the production one.
  //
  // The placeholder matters less than it looks, because it is provisional:
  // `/analyze` assigns the real per-keyword match type from the classifier,
  // which reasons about each term (see STEP 3 in `classifier-prompt.ts`). What
  // the placeholder decides is only what an UNANALYZED imported row launches as
  // — and `exact` is the conservative one to be wrong with, since it can only
  // under-serve, where a wrong `phrase` spends on traffic nobody chose.
  const prepared = prepareKeywords(
    filtered.keep.map((row) => ({ text: row.keyword, matchType: "exact" as const })),
  );

  const byText = new Map(filtered.keep.map((row) => [row.keyword.toLowerCase(), row]));

  const written = await replaceKeywordsForSource(
    id,
    pipelineId,
    "planner",
    prepared.accepted.map((keyword) => {
      const row = byText.get(keyword.original.toLowerCase());
      return {
        text: keyword.text,
        matchType: keyword.matchType,
        avgMonthlySearches: row?.avgMonthlySearches ?? undefined,
        competition: row?.competition,
        competitionIndex: row?.competitionIndex ?? undefined,
        topOfPageBidLowMicros: toMicros(row?.bidLow),
        topOfPageBidHighMicros: toMicros(row?.bidHigh),
        trend3m: row?.trend3m,
        trendYoy: row?.trendYoy,
      };
    }),
  );

  if (written > 0) {
    await advanceStage(id, pipelineId, "keywords_ready");
  }

  return NextResponse.json({
    source: "planner",
    // EVERY NUMBER, so the difference between "300 rows" and "180 keywords" is
    // accounted for line by line rather than left to be worked out.
    parsed: parsed.rows.length,
    skippedRows: parsed.skipped,
    truncated: parsed.truncated,
    delimiter: parsed.delimiter,
    excluded: filtered.excluded.map((row) => ({ keyword: row.keyword, reason: row.reason })),
    rejected: prepared.rejected.map((entry) => ({
      keyword: entry.original,
      reason: REJECTION_MESSAGES[entry.reason],
    })),
    duplicates: prepared.duplicates.map((entry) => entry.original),
    written,
    message:
      `${written} keywords imported from ${parsed.rows.length} rows.` +
      (parsed.truncated
        ? ` The file was longer than ${MAX_PLANNER_ROWS.toLocaleString()} rows, so it was read ` +
          "up to that point — split it and upload the rest if you need them."
        : "") +
      " Nothing is enabled yet; classify them to pick the launch set.",
  });
}
