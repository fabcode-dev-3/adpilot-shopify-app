import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findPipeline, advanceStage } from "@/lib/db/repo/pipelines";
import {
  replaceKeywordsForSource,
  appendKeywordsForSource,
} from "@/lib/db/repo/campaign-build";
import {
  parseManualKeywords,
  mergeManualMetrics,
  unmeasuredSet,
  estimateAnalysis,
  MANUAL_LARGE_LIST_THRESHOLD,
} from "@/lib/keywords/manual-keywords";
import { preFilterRows } from "@/lib/keywords/planner-parser";
import { prepareKeywords, REJECTION_MESSAGES } from "@/lib/keywords/match-types";
import { KEYWORD_MATCH_TYPE_VALUES } from "@/lib/domain/vocabulary";
import {
  bidCurrencyMultiplier,
  fetchKeywordMetrics,
  mapItemToPlannerRow,
  DataForSeoError,
} from "@/lib/keywords/dataforseo";
import type { PlannerRow } from "@/lib/keywords/planner-parser";

// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/keywords/manual/route.ts` (Phase 7). Changes forced by S3/S6 only:
// the workspace comes from the verified Shopify session (`requireWorkspace(request)`, the first
// statement of every handler, before the body is parsed) instead of a URL `[id]` segment, so
// `params` carries only `pipelineId`. The workspace id is still named `id` below so every
// repository call, validation, refusal, status code and message is the SaaS's, unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// KEYWORDS THE MERCHANT TYPED OR PASTED.
//
// ── THE SERVER RE-PARSES THE RAW TEXT; IT DOES NOT TRUST A SPLIT ARRAY ──
//
// The body carries the TEXT, not a list, and `parseManualKeywords` runs again
// here. The browser splits the same text with the same function to draw the
// chips, so what the merchant saw and what is stored cannot disagree — and a
// caller that is not the browser cannot smuggle in a keyword that would never
// have survived the parse.
//
// ── A TYPED KEYWORD IS NOT JUDGED ON METRICS IT DOES NOT HAVE ──
//
// The shared pre-filter excludes a row with no search volume as "Zero search
// volume", which is a FINDING. Applying that to a keyword nobody has measured
// would report a measurement that was never taken — and delete a keyword the
// merchant typed on purpose. So the unmeasured set is passed to the pre-filter,
// which then applies only the rules that do not depend on a metric: dedupe, and
// the competitor-brand refusal. Same rule the budget check and the
// conversion-health gate hold.
//
// This route does NOT enrich. Metrics may be supplied by the caller when a
// provider was consulted; when they are not, every row is unmeasured and says
// so. There is no silent zero anywhere in the path.
// ─────────────────────────────────────────────────────────────────────────────

const bodySchema = z.object({
  /** The raw text, exactly as typed. Split by the server, not by the client. */
  text: z.string().max(500_000),
  /**
   * The match type to store.
   *
   * `exact` by default, which is what the reference's manual route writes and
   * what its `Keyword` model defaults to — the same placeholder the CSV import
   * uses, so a keyword's targeting does not depend on which door it came in
   * through. The reference offers no match-type control on manual entry at all;
   * this stays accepted so a caller that HAS a choice can state it.
   */
  matchType: z.enum(KEYWORD_MATCH_TYPE_VALUES).default("exact"),
  /**
   * Add to this source instead of replacing it.
   *
   * A large paste is saved in chunks, and only the FIRST chunk may clear what was
   * there before — the reference sends `append: i > 0` for exactly this. Without
   * it a five-thousand-keyword paste ends up as its last five hundred, and the
   * response still reads like a successful save.
   */
  append: z.boolean().default(false),
  /**
   * Optional metrics, when a provider was consulted for these terms.
   *
   * Every field nullable, and null means NOT MEASURED — never zero. A caller
   * that has no metrics omits this entirely and every row is treated as
   * unmeasured, which is the honest default rather than a degraded one.
   */
  metrics: z
    .array(
      z.object({
        keyword: z.string().min(1),
        avgMonthlySearches: z.number().nullable().optional(),
        competition: z.string().max(40).optional(),
        competitionIndex: z.number().nullable().optional(),
        bidLow: z.number().nullable().optional(),
        bidHigh: z.number().nullable().optional(),
        trend3m: z.string().max(20).optional(),
        trendYoy: z.string().max(20).optional(),
      }),
    )
    .max(5_000)
    .optional(),
});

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

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Check the keyword list and try again.", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const manual = parseManualKeywords(parsed.data.text);
  if (manual.keywords.length === 0) {
    return NextResponse.json(
      {
        error:
          "No usable keywords were found in that text. Separate them with new lines, commas " +
          "or semicolons.",
        rejected: manual.rejected,
      },
      { status: 400 },
    );
  }

  // ── ENRICHMENT, THROUGH THE PROVIDER — the same step the CSV path gets for
  //    free from the merchant's own export ──────────────────────────────────
  //
  // A typed keyword arrives with nothing but its text. `search_volume/live`
  // answers about exactly the keywords given, and `mapItemToPlannerRow` turns
  // each answer into the SAME `PlannerRow` `parsePlannerCsv` emits — so from
  // here on a manual keyword is indistinguishable from an imported one to the
  // pre-filter, the classifier, the launch set and the budget check.
  //
  // A PROVIDER FAILURE IS NON-FATAL, and that is the whole design. The merchant
  // chose these keywords; losing their metrics costs the volume, bid and
  // competition columns and the budget verdict's evidence, while losing the
  // keywords would lose their actual work. So the error is reported and every
  // keyword still goes through classification, flagged unmeasured so the
  // pre-filter does not read a missing number as a measured zero.
  let providerRows: PlannerRow[] = [];
  let enrichmentError: string | null = null;

  try {
    // The CAMPAIGN'S OWN market, so the volumes and bids describe where these
    // ads will actually run rather than a global default.
    const items = await fetchKeywordMetrics(id, manual.keywords, pipeline.locationCode);
    const multiplier = bidCurrencyMultiplier();
    providerRows = items
      .map((item) => mapItemToPlannerRow(item, multiplier))
      .filter((row): row is PlannerRow => row !== null);
  } catch (err) {
    enrichmentError =
      err instanceof DataForSeoError ? err.message : "Keyword metrics could not be read.";
  }

  // Caller-supplied metrics win over the provider's: they are the more specific
  // answer, and this is an HTTP endpoint whose caller may have consulted one
  // itself. First-win, so they are spread first.
  const merged = mergeManualMetrics(manual.keywords, [
    ...(parsed.data.metrics ?? []).map((metric) => ({
      keyword: metric.keyword,
      avgMonthlySearches: metric.avgMonthlySearches ?? null,
      competition: metric.competition ?? "Unknown",
      competitionIndex: metric.competitionIndex ?? null,
      bidLow: metric.bidLow ?? null,
      bidHigh: metric.bidHigh ?? null,
      trend3m: metric.trend3m ?? "0%",
      trendYoy: metric.trendYoy ?? "0%",
    })),
    ...providerRows,
  ]);

  // See the header: the metric-dependent rules are skipped for a keyword nobody
  // measured, and the metric-independent ones still apply.
  const filtered = preFilterRows(
    merged.map((entry) => entry.row),
    { unmeasured: unmeasuredSet(merged) },
  );

  const prepared = prepareKeywords(
    filtered.keep.map((row) => ({ text: row.keyword, matchType: parsed.data.matchType })),
  );

  const byText = new Map(filtered.keep.map((row) => [row.keyword.toLowerCase(), row]));

  const write = parsed.data.append ? appendKeywordsForSource : replaceKeywordsForSource;
  const written = await write(
    id,
    pipelineId,
    "manual",
    prepared.accepted.map((keyword) => {
      const row = byText.get(keyword.original.toLowerCase());
      return {
        text: keyword.text,
        matchType: keyword.matchType,
        // `?? undefined` rather than `?? 0`. The model stores absence as
        // absence, and this is the boundary where a null would otherwise become
        // a zero that later reads as a measurement.
        avgMonthlySearches: row?.avgMonthlySearches ?? undefined,
        competition: row?.competition,
        competitionIndex: row?.competitionIndex ?? undefined,
        topOfPageBidLowMicros:
          typeof row?.bidLow === "number" ? Math.round(row.bidLow * 1_000_000) : undefined,
        topOfPageBidHighMicros:
          typeof row?.bidHigh === "number" ? Math.round(row.bidHigh * 1_000_000) : undefined,
        trend3m: row?.trend3m,
        trendYoy: row?.trendYoy,
      };
    }),
  );

  if (written > 0) {
    await advanceStage(id, pipelineId, "keywords_ready");
  }

  const estimate = estimateAnalysis(written);
  const measured = merged.filter((entry) => entry.measured).length;

  return NextResponse.json({
    source: "manual",
    written,
    duplicates: manual.duplicates,
    rejected: [
      ...manual.rejected,
      ...prepared.rejected.map((entry) => ({
        keyword: entry.original,
        reason: REJECTION_MESSAGES[entry.reason],
      })),
    ],
    excluded: filtered.excluded.map((row) => ({ keyword: row.keyword, reason: row.reason })),
    measured,
    unmeasured: merged.length - measured,
    // NAMED RATHER THAN SWALLOWED. "these keywords have no search data" and
    // "the provider could not be reached" are different facts with different
    // fixes, and a merchant who sees every metric column empty is owed which
    // one it was. Null when the provider answered.
    enrichmentError,
    // A NOTICE, NEVER A REFUSAL. The count is the merchant's to choose; what
    // they are owed is knowing how much work they just asked for.
    largeList: written >= MANUAL_LARGE_LIST_THRESHOLD,
    estimate,
    message:
      `${written} keywords saved.` +
      (merged.length - measured > 0
        ? ` ${merged.length - measured} of them have no search data behind them, so they were ` +
          "not judged on volume — they are kept and classified on relevance."
        : "") +
      (estimate ? ` Classifying them takes about ${estimate.label}.` : ""),
  });
}
