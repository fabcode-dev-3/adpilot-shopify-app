import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { findPipeline } from "@/lib/db/repo/pipelines";
import { findGoogleConnection } from "@/lib/db/repo/connections";
import {
  claimKeywordsForAnalysis,
  releaseStaleClaims,
  applyClassification,
  setKeywordInclusion,
  existingAdGroupNames,
  keywordCounts,
  listKeywords,
} from "@/lib/db/repo/campaign-build";
import { loadStoreContext } from "@/lib/store/knowledge";
import { classifyBatch, suggestNegatives, ANALYZE_BATCH_SIZE } from "@/lib/keywords/analysis";
import { buildCampaignVocabulary, filterSelfBlocking } from "@/lib/keywords/negatives";
import { addNegatives, listNegatives } from "@/lib/db/repo/campaign-structure";
import {
  selectLaunchSet,
  verdictForInclusion,
  excludeReasonForInclusion,
  describeLaunchSet,
} from "@/lib/keywords/launch-set";
import { evaluateBudgetCheck, budgetCheckBlockers } from "@/lib/keywords/budget-check";
import { summarizeConversionHistory } from "@/lib/keywords/conversion-history";
import { listReportsForWorkspace } from "@/lib/db/repo/reports";
import { fromMicros } from "@/lib/domain/money";
import type { PlannerRow } from "@/lib/keywords/planner-parser";

// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/keywords/analyze/route.ts` (Phase 7). Changes forced by S3/S6 only:
// the workspace comes from the verified Shopify session (`requireWorkspace(request)`, the first
// statement of every handler, before the body is parsed) instead of a URL `[id]` segment, so
// `params` carries only `pipelineId`. The workspace id is still named `id` below so every
// repository call, validation, refusal, status code and message is the SaaS's, unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// THE ANALYSIS DRIVER — ONE BATCH PER REQUEST.
//
// ── WHY ONE BATCH AND NOT THE WHOLE SET ──
//
// A 500-keyword run is a dozen model calls and several minutes. Doing it in one
// request means a function timeout takes the whole run with it, and the merchant
// gets nothing back for the tokens they just spent. So the client calls this
// repeatedly until `remaining` reaches zero, and every completed batch is
// DURABLE — a closed tab costs the batch in flight and nothing else.
//
// This is also what makes progress real rather than a spinner: each response
// carries the counts, so the bar moves because work finished, not because time
// passed.
//
// ── THE CLAIM IS WHAT MAKES CONCURRENT CALLS SAFE ──
//
// Rows are claimed atomically, per row, before the model is asked anything. Two
// tabs analysing the same pipeline therefore classify DIFFERENT keywords rather
// than paying twice for the same forty — and a claim whose request died is
// released by `releaseStaleClaims` at the top of the next call, so an
// interrupted run heals itself rather than wedging. The reference had neither
// and its runs could reach a state where `remaining` never hit zero, so the
// completion step — negatives, the launch set, the budget check — never ran at
// all.
//
// ── THE COMPLETION STEP RUNS EXACTLY ONCE, ON THE LAST BATCH ──
//
// Selecting the launch set is a decision over the WHOLE classified set, so it
// cannot run per batch: the top 25 of the first forty is not the top 25 of five
// hundred. It runs when nothing is left unclassified.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * ONE BATCH IS A LONG REQUEST, and the platform default is not sized for it.
 *
 * A batch is forty keywords against a 32,000-token ceiling — measured at ~51s,
 * and the client gives it up to `CLASSIFIER_TIMEOUT_MS` (180s). Without this the
 * function is killed by the platform first, which produces no JSON body at all:
 * the loop reads that as a crashed route rather than as a batch that needs
 * retrying. Matches the reference's own analyze route, and the 300 this project
 * already uses for the store crawl.
 *
 * The budget is per REQUEST, not per run — the run is a loop of these, each
 * claiming and saving its own forty rows.
 */
export const maxDuration = 300;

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

  // FIRST, ALWAYS: release claims whose worker never came back. Without this an
  // interrupted run is permanently stuck — the rows stay claimed, the claim
  // query skips them, and because a claimed row still counts as pending the
  // completion step below never runs.
  const released = await releaseStaleClaims(id, pipelineId);

  const claimed = await claimKeywordsForAnalysis(id, pipelineId, ANALYZE_BATCH_SIZE);

  if (claimed.length === 0) {
    const counts = await keywordCounts(id, pipelineId);
    // Nothing left to claim. If nothing is unclassified either, the run is
    // finished and the completion step is what the caller is owed.
    if (counts.unclassified === 0 && counts.total > 0) {
      const completion = await completeRun(id, pipelineId);
      return NextResponse.json({ done: true, released, counts, ...completion });
    }
    return NextResponse.json({
      done: true,
      released,
      counts,
      message:
        counts.total === 0
          ? "There are no keywords to classify yet. Add some first."
          : "Nothing is left to classify.",
    });
  }

  const [context, connection, adGroups] = await Promise.all([
    loadStoreContext(id),
    findGoogleConnection(id),
    existingAdGroupNames(id, pipelineId),
  ]);

  const classified = await classifyBatch({
    workspaceId: id,
    settings: {
      objective: pipeline.objective,
      // Major units, because the model reasons about magnitude and micros would
      // make every figure in the prompt seven digits longer for no gain.
      dailyBudget: fromMicros(pipeline.budgetDailyMicros),
      currencyCode: connection?.currencyCode ?? null,
      bidCap: pipeline.bidCapMicros ? fromMicros(pipeline.bidCapMicros) : null,
      targetRoas: pipeline.targetRoas ?? null,
      aov: pipeline.aovMicros ? fromMicros(pipeline.aovMicros) : null,
      targetMarket: pipeline.targetMarketName ?? null,
      productCategory: context?.niche ?? null,
    },
    catalogue: context
      ? { promptBlock: context.promptBlock, hasContext: true }
      : // NOT omitted. `renderCatalogueBlock` states the absence and tells the
        // model to be MORE conservative — silently shipping an ungrounded prompt
        // is how it fills the gap with assumptions about what the store sells.
        { promptBlock: "", hasContext: false },
    existingAdGroups: adGroups,
    rows: claimed.map(toPlannerRow),
  });

  if (!classified.ok) {
    // THE CLAIM IS RELEASED SO THE BATCH IS RETRIED, not lost. A rate limit or a
    // cost ceiling is a "come back shortly", and leaving forty rows claimed for
    // five minutes over it would stall the run for no reason.
    //
    // NO VERDICT IS WRITTEN HERE, and that is the whole correctness of it.
    // Writing `review` — which this did — broke the release twice over:
    //
    //   • `staleClaimScope` matches `verdict: "processing"`, so a row already
    //     moved to `review` is no longer claimed as far as the release is
    //     concerned and `releaseStaleClaims` skips it;
    //   • `unclassifiedScope` matches `verdict: null`, so the row is no longer
    //     pending either. It is CLASSIFIED, by nothing, and no later run will
    //     ever look at it again.
    //
    // A cost ceiling on batch three therefore stranded forty keywords as
    // "review" permanently while the response said "nothing was changed".
    // Observed exactly that way: six freshly imported keywords came back
    // `review` from a refused call that never reached the model.
    await releaseStaleClaims(id, pipelineId, 0);
    return NextResponse.json(
      {
        error: classified.message,
        code: classified.code,
        retryable: classified.retryable,
        retryAfterMs: "retryAfterMs" in classified ? classified.retryAfterMs : undefined,
      },
      { status: classified.code === "cost_ceiling" ? 402 : 503 },
    );
  }

  await applyClassification(
    id,
    pipelineId,
    classified.value.keywords.map((keyword) => ({
      text: keyword.keyword,
      verdict: keyword.verdict,
      excludeReason: keyword.excludeReason,
      priorityScore: keyword.priorityScore,
      priorityLabel: keyword.priorityLabel,
      matchType: keyword.matchType,
      funnelStage: keyword.funnelStage,
      adGroupName: keyword.adGroupName,
    })),
  );

  // A row the model never mentioned must not stay claimed forever. Marked
  // `review` with the reason stated, which is honest: nothing judged it, so it
  // is neither included nor excluded, and the merchant can see why.
  if (classified.value.missing.length > 0) {
    await applyClassification(
      id,
      pipelineId,
      classified.value.missing.map((text) => ({
        text,
        verdict: "review" as const,
        excludeReason:
          "The classifier did not return a verdict for this keyword, so nothing has judged " +
          "it. Tick it to include it, or run the classification again.",
      })),
    );
  }

  const counts = await keywordCounts(id, pipelineId);
  const done = counts.unclassified === 0;
  const completion = done ? await completeRun(id, pipelineId) : {};

  return NextResponse.json({
    done,
    released,
    classified: classified.value.keywords.length,
    // The two honesty counters. A silently dropped keyword is a keyword that
    // stays unclassified forever if nobody counts it.
    unreadable: classified.value.unreadable,
    missing: classified.value.missing.length,
    // The deterministic brand filter overriding the model, counted — see
    // `lib/keywords/analysis.ts` for why it runs after the model as well.
    brandOverrides: classified.value.brandOverrides,
    counts,
    ...completion,
  });
}

/**
 * The whole-set decisions, run once when nothing is left unclassified.
 *
 * The launch set cannot be chosen per batch — the top 25 of the first forty is
 * not the top 25 of five hundred — and the budget check reasons over the bids of
 * the keywords that will ACTUALLY run, which is not known until the selection is
 * made.
 */
async function completeRun(workspaceId: string, pipelineId: string) {
  const [rows, pipeline, connection] = await Promise.all([
    listKeywords(workspaceId, pipelineId, 5_000),
    findPipeline(workspaceId, pipelineId),
    findGoogleConnection(workspaceId),
  ]);

  // ── NEGATIVE KEYWORDS ──────────────────────────────────────────────────
  //
  // `suggestNegatives` existed, was tested, and WAS CALLED BY NOTHING. A run
  // classified every keyword and produced not one negative, so the negatives
  // collection, its self-blocking firewall and its route were all reachable
  // only by typing one in by hand.
  //
  // Generated HERE, at completion, rather than on the first batch as the
  // reference does. The reference's own reason for the first batch is speed —
  // it wants them on screen early — but its negatives are then drawn from the
  // first forty keywords only. At completion the whole classified set is known,
  // which is the same argument its code already makes for the launch set and
  // the budget check two functions below.
  // ONLY THE CURRENCY CODE CROSSES THIS CALL, never the connection document.
  // The credential-boundary scanner refuses a connection travelling into a
  // helper, and it is right to: a token-bearing object passed "just for one
  // field" is how one ends up in a log line or a response later.
  const negativeOutcome = await generateNegatives(
    workspaceId,
    pipelineId,
    rows,
    pipeline,
    connection?.currencyCode ?? null,
  );

  const selection = selectLaunchSet(
    rows
      .filter((row) => !row.isSeed)
      .map((row) => ({
        _id: row._id,
        text: row.text,
        verdict: row.verdict ?? null,
        priorityScore: row.priorityScore ?? null,
        priorityLabel: row.priorityLabel ?? null,
        avgMonthlySearches: row.avgMonthlySearches ?? null,
      })),
  );

  // `enabled` and `verdict` are written TOGETHER, always — see
  // `verdictForInclusion`. Letting them disagree is what made the reference's ad
  // groups report "0 included" for keywords that were in the campaign.
  await setKeywordInclusion(workspaceId, pipelineId, [
    ...selection.include.map((row) => ({
      _id: row._id,
      enabled: true,
      verdict: verdictForInclusion(true),
      excludeReason: excludeReasonForInclusion(true),
    })),
    ...selection.reserve.map((row) => ({
      _id: row._id,
      enabled: false,
      verdict: verdictForInclusion(false),
      excludeReason: excludeReasonForInclusion(false),
    })),
  ]);

  const enabledIds = new Set(selection.include.map((row) => row._id));
  const launchRows = rows.filter((row) => enabledIds.has(row._id));

  // WHAT THIS ACCOUNT HAS ACTUALLY DONE, from the reports this app already
  // stored. Without it every recommendation is paced for an unproven account and
  // the measured conversion rate and cost per lead — which the check prefers
  // over its own assumptions — are never reachable. Local rows only: a Google
  // Ads call on a completion step is a call per run, and the reference refuses
  // the same one for the same reason.
  const history = summarizeConversionHistory(await listReportsForWorkspace(workspaceId));

  const settings = pipeline
    ? {
        objective: pipeline.objective,
        currencyCode: connection?.currencyCode ?? null,
        budgetDailyMicros: pipeline.budgetDailyMicros,
        targetRoas: pipeline.targetRoas ?? null,
        aovMicros: pipeline.aovMicros ?? null,
        targetCplMicros: pipeline.targetCplMicros ?? null,
        bidCapMicros: pipeline.bidCapMicros ?? null,
        history,
      }
    : null;

  const budgetRows = launchRows.map((row) => ({
    topOfPageBidHighMicros: row.topOfPageBidHighMicros ?? null,
    avgMonthlySearches: row.avgMonthlySearches ?? null,
    funnelStage: row.funnelStage ?? null,
  }));

  const verdict = settings ? evaluateBudgetCheck(settings, budgetRows) : null;

  return {
    ...(negativeOutcome ? { negatives: negativeOutcome } : {}),
    launchSet: {
      enabled: selection.include.length,
      reserved: selection.reserve.length,
      message: describeLaunchSet(selection),
    },
    budget: verdict
      ? { severity: verdict.severity, message: verdict.message }
      : {
          severity: "ok" as const,
          // SILENCE BESIDE A FULL KEYWORD TABLE READS AS APPROVAL. When no
          // verdict could be produced, the reason is named.
          blockers: settings ? budgetCheckBlockers(settings, budgetRows) : [],
        },
  };
}

/** A stored keyword row as the CSV-shaped row the classifier prompt takes. */
function toPlannerRow(row: {
  text: string;
  avgMonthlySearches?: number | null;
  competition?: string | null;
  competitionIndex?: number | null;
  topOfPageBidLowMicros?: number | null;
  topOfPageBidHighMicros?: number | null;
  trend3m?: string | null;
  trendYoy?: string | null;
}): PlannerRow {
  return {
    keyword: row.text,
    avgMonthlySearches: row.avgMonthlySearches ?? null,
    competition: row.competition ?? "Unknown",
    competitionIndex: row.competitionIndex ?? null,
    // Back to major units for the prompt: the classifier's scoring bands are
    // written in the currency a merchant thinks in, and micros would make every
    // bid look a million times too large.
    bidLow: row.topOfPageBidLowMicros != null ? fromMicros(row.topOfPageBidLowMicros) : null,
    bidHigh: row.topOfPageBidHighMicros != null ? fromMicros(row.topOfPageBidHighMicros) : null,
    trend3m: row.trend3m ?? "0%",
    trendYoy: row.trendYoy ?? "0%",
  };
}


/**
 * Generates this pipeline's negative keywords, once, at the end of a run.
 *
 * ── NOTHING THE MODEL SUGGESTS IS STORED AS IT ARRIVES ──
 *
 * `filterSelfBlocking` runs first, and it is the reason this is not a one-liner.
 * A negative matching one of the campaign's OWN keywords does not filter bad
 * traffic — it switches that keyword off inside Google, silently. The keyword
 * still exists, still reads as enabled, and simply never serves. A merchant
 * reading a plausible list has no way to spot it.
 *
 * The prompt asks the model not to do this. That is a request; the firewall is
 * the guarantee, and the reference shipped without one and had to add it after
 * STEP 6's hardcoded "free, diy, tutorial, course, template, download" list
 * deleted good traffic for a store that sells exactly those things.
 *
 * ONLY RUNS WHEN THERE ARE NONE YET. Re-running Analyze must not append a second
 * generated set on top of the merchant's edited one — negatives are a standing
 * decision, and `addNegatives` appends rather than replaces for that reason.
 *
 * A FAILURE HERE DOES NOT FAIL THE RUN. The classification is done and written
 * by this point; refusing to report it because a follow-on suggestion call hit a
 * rate limit would throw away work the merchant has already paid for.
 */
async function generateNegatives(
  workspaceId: string,
  pipelineId: string,
  rows: Awaited<ReturnType<typeof listKeywords>>,
  pipeline: Awaited<ReturnType<typeof findPipeline>>,
  currencyCode: string | null,
): Promise<{ added: number; refused: number } | null> {
  if (!pipeline) return null;

  const existing = await listNegatives(workspaceId, pipelineId);
  if (existing.length > 0) return null;

  const live = rows.filter((row) => !row.isSeed);
  const activeKeywords = live
    .filter((row) => row.verdict === "include" || row.enabled)
    .map((row) => row.text);
  if (activeKeywords.length === 0) return null;

  const excluded = live
    .filter((row) => row.verdict === "exclude" && row.excludeReason)
    .map((row) => ({ keyword: row.text, reason: row.excludeReason as string }));

  const adGroups = [
    ...new Set(live.map((row) => row.adGroupName).filter((name): name is string => Boolean(name))),
  ];

  const context = await loadStoreContext(workspaceId);

  const suggested = await suggestNegatives({
    workspaceId,
    settings: {
      objective: pipeline.objective,
      dailyBudget: fromMicros(pipeline.budgetDailyMicros),
      currencyCode,
      bidCap: pipeline.bidCapMicros ? fromMicros(pipeline.bidCapMicros) : null,
      targetRoas: pipeline.targetRoas ?? null,
      aov: pipeline.aovMicros ? fromMicros(pipeline.aovMicros) : null,
      targetMarket: pipeline.targetMarketName ?? null,
      productCategory: context?.niche ?? null,
    },
    catalogue: context
      ? { promptBlock: context.promptBlock, hasContext: true }
      : { promptBlock: "", hasContext: false },
    activeKeywords,
    excluded,
    adGroups,
  });

  if (!suggested.ok) return null;

  // THE FIREWALL. Everything the model proposed is checked against the
  // campaign's own keywords and the store's category before anything is stored.
  // Mapped to the firewall's own shape first — it keys on `text`, and the
  // generic carries `level` and `adGroupName` through untouched.
  const filtered = filterSelfBlocking(
    suggested.value.negatives.map((negative) => ({
      text: negative.keyword,
      matchType: negative.matchType,
      reason: negative.reason,
      level: negative.level,
      adGroupName: negative.adGroupName,
    })),
    buildCampaignVocabulary({ keywords: activeKeywords, category: context?.niche ?? null }),
  );

  const written = await addNegatives(
    workspaceId,
    pipelineId,
    filtered.keep.map((negative) => ({
      text: negative.text,
      matchType: negative.matchType,
      level: negative.level,
      adGroupId: null,
      source: "generated" as const,
      reason: negative.reason ?? undefined,
    })),
  );

  return { added: written.added, refused: filtered.rejected.length };
}
