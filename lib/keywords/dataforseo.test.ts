import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  DEFAULT_BID_CURRENCY_MULTIPLIER,
  MAX_METRIC_KEYWORDS_PER_REQUEST,
  bidCurrencyMultiplier,
  deriveTrend3m,
  deriveTrendYoy,
  formatTrendPct,
  mapCompetition,
  mapItemToPlannerRow,
  resolveLocationCode,
  DEFAULT_LOCATION_CODE,
} from "./dataforseo";
import type { DataForSeoKeywordItem } from "./dataforseo";
import { preFilterRows } from "./planner-parser";
import { mergeManualMetrics, unmeasuredSet } from "./manual-keywords";

// ─────────────────────────────────────────────────────────────────────────────
// THE MAPPER, AGAINST THE PROVIDER'S REAL ANSWER.
//
// The fixtures below are the LIVE response for the five keywords named in the
// report — captured from `search_volume/live` against this project's own
// credentials, not invented. Pure throughout: no network here, because what is
// worth pinning is the conversion, not the provider's uptime.
// ─────────────────────────────────────────────────────────────────────────────

/** Verbatim from the live probe. */
const LIVE: DataForSeoKeywordItem[] = [
  {
    keyword: "shopify developer",
    search_volume: 2900,
    competition: "LOW",
    competition_index: 13,
    low_top_of_page_bid: 0.36,
    high_top_of_page_bid: 2.28,
  },
  {
    keyword: "shopify seo services",
    search_volume: 720,
    competition: "LOW",
    competition_index: 3,
    low_top_of_page_bid: 0.39,
    high_top_of_page_bid: 2.29,
  },
  {
    keyword: "shopify app development",
    search_volume: 880,
    competition: "LOW",
    competition_index: 5,
    low_top_of_page_bid: 0.52,
    high_top_of_page_bid: 3.34,
  },
  {
    keyword: "shopify migration services",
    search_volume: 210,
    competition: "LOW",
    competition_index: 4,
    low_top_of_page_bid: 3.49,
    high_top_of_page_bid: 7.22,
  },
  {
    keyword: "shopify conversion rate optimization",
    search_volume: 90,
    competition: "LOW",
    competition_index: 4,
    low_top_of_page_bid: 1.35,
    high_top_of_page_bid: 20.16,
  },
];

const months = (...volumes: number[]) =>
  volumes.map((search_volume, index) => ({
    year: 2026,
    month: 12 - index,
    search_volume,
  }));

// ── the currency conversion, which is the one assumed number ───────────────

test("BIDS ARE CONVERTED TO THE ACCOUNT'S CURRENCY, not stored as raw USD", () => {
  // The provider returns USD and carries no currency field. `budget-check.ts`
  // compares bidHigh against an account-currency AOV, so storing $2.28 would
  // make the keyword read ~88x cheaper than it is.
  const row = mapItemToPlannerRow(LIVE[0], 88);
  assert.ok(row);
  assert.equal(row.bidLow, 31.68);
  assert.equal(row.bidHigh, 200.64);
});

test("the multiplier defaults to the reference's INR figure", () => {
  assert.equal(DEFAULT_BID_CURRENCY_MULTIPLIER, 88);
});

test("a zero or negative multiplier is REFUSED, not honoured", () => {
  // It would erase the bid data entirely and take the budget verdict silent.
  const original = process.env.DATAFORSEO_BID_CURRENCY_MULTIPLIER;
  try {
    for (const bad of ["0", "-5", "not a number", ""]) {
      process.env.DATAFORSEO_BID_CURRENCY_MULTIPLIER = bad;
      assert.equal(bidCurrencyMultiplier(), DEFAULT_BID_CURRENCY_MULTIPLIER, `for ${bad}`);
    }
    process.env.DATAFORSEO_BID_CURRENCY_MULTIPLIER = "1";
    assert.equal(bidCurrencyMultiplier(), 1, "a USD account may set 1");
  } finally {
    if (original === undefined) delete process.env.DATAFORSEO_BID_CURRENCY_MULTIPLIER;
    else process.env.DATAFORSEO_BID_CURRENCY_MULTIPLIER = original;
  }
});

test("a missing bid stays null — never a zero", () => {
  const row = mapItemToPlannerRow({ keyword: "x", search_volume: 10 }, 88);
  assert.ok(row);
  assert.equal(row.bidLow, null);
  assert.equal(row.bidHigh, null);
  assert.equal(row.competitionIndex, null);
});

// ── the competition vocabulary must match the CSV parser's exactly ─────────

test("competition maps to the SAME four strings the CSV parser produces", () => {
  assert.equal(mapCompetition("LOW"), "Low");
  assert.equal(mapCompetition("MEDIUM"), "Medium");
  assert.equal(mapCompetition("HIGH"), "High");
  // Absent is "Unknown", matching an empty CSV cell — and it is what
  // `preFilterRows`'s low-data rule tests.
  assert.equal(mapCompetition(null), "Unknown");
  assert.equal(mapCompetition(undefined), "Unknown");
  assert.equal(mapCompetition("something else"), "Unknown");
});

// ── trends, which the pre-filter and the prompt both read as text ──────────

test("a trend reads like a Keyword Planner cell", () => {
  assert.equal(formatTrendPct(100, 115), "+15%");
  assert.equal(formatTrendPct(100, 50), "-50%");
  assert.equal(formatTrendPct(100, 100), "0%");
  assert.equal(formatTrendPct(100, 0), "-100%");
});

test("a zero baseline yields 0%, not Infinity", () => {
  assert.equal(formatTrendPct(0, 500), "0%");
  assert.equal(formatTrendPct(Number.NaN, 5), "0%");
});

test("the three-month change compares the newest month to three older", () => {
  assert.equal(deriveTrend3m(months(115, 110, 105, 100)), "+15%");
  // Too few points to compare: stated as no information, not invented.
  assert.equal(deriveTrend3m(months(115, 110, 105)), "0%");
  assert.equal(deriveTrend3m(null), "0%");
});

test("year-on-year falls back to the longest span actually returned", () => {
  // The exact year-ago month is structurally absent from a 12-entry response.
  assert.equal(deriveTrendYoy(months(190, 150, 120, 100)), "+90%");
  assert.equal(deriveTrendYoy(months(5)), "0%");
});

test("a keyword that fell to zero reads -100%, which the pre-filter drops", () => {
  const row = mapItemToPlannerRow(
    { keyword: "dead term", search_volume: 0, monthly_searches: months(0, 5, 20, 50) },
    88,
  );
  assert.ok(row);
  assert.equal(row.trendYoy, "-100%");
});

// ── the whole point: the row is indistinguishable from a CSV row ───────────

test("ALL FIVE VERIFICATION KEYWORDS map to complete PlannerRows", () => {
  const rows = LIVE.map((item) => mapItemToPlannerRow(item, 88)).filter(
    (row): row is NonNullable<typeof row> => row !== null,
  );

  assert.equal(rows.length, 5);
  for (const row of rows) {
    assert.ok(row.avgMonthlySearches && row.avgMonthlySearches > 0, `${row.keyword} volume`);
    assert.equal(row.competition, "Low", `${row.keyword} competition`);
    assert.ok(row.competitionIndex !== null, `${row.keyword} competition index`);
    assert.ok(row.bidLow !== null && row.bidHigh !== null, `${row.keyword} bid range`);
    assert.ok(row.bidHigh! > row.bidLow!, `${row.keyword} bid range ordering`);
  }
});

test("enriched keywords are MEASURED and survive the shared pre-filter", () => {
  // The reported symptom, end to end: typed keywords used to arrive unmeasured
  // and show "Volume —, Competition —, Bid —". With enrichment they carry real
  // numbers and reach the classifier exactly as a CSV row does.
  const typed = LIVE.map((item) => item.keyword!);
  const providerRows = LIVE.map((item) => mapItemToPlannerRow(item, 88)!);
  const merged = mergeManualMetrics(typed, providerRows);

  assert.equal(merged.filter((entry) => entry.measured).length, 5);

  const result = preFilterRows(
    merged.map((entry) => entry.row),
    { unmeasured: unmeasuredSet(merged) },
  );
  assert.equal(result.keep.length, 5);
  assert.equal(result.excluded.length, 0);

  // And the metrics are the ones the provider gave, in account currency.
  const developer = result.keep.find((row) => row.keyword === "shopify developer");
  assert.ok(developer);
  assert.equal(developer.avgMonthlySearches, 2900);
  assert.equal(developer.bidHigh, 200.64);
});

test("a keyword the provider did not answer about stays unmeasured, not zeroed", () => {
  const merged = mergeManualMetrics(
    ["shopify developer", "a keyword with no data"],
    [mapItemToPlannerRow(LIVE[0], 88)!],
  );
  const missing = merged.find((entry) => entry.row.keyword === "a keyword with no data");
  assert.ok(missing);
  assert.equal(missing.measured, false);
  assert.equal(missing.row.avgMonthlySearches, null);

  // And it is NOT excluded for having no data — the pre-filter skips the metric
  // rules for a row nobody measured.
  const result = preFilterRows(
    merged.map((entry) => entry.row),
    { unmeasured: unmeasuredSet(merged) },
  );
  assert.equal(result.keep.length, 2);
});

// ── the wiring and the boundary ────────────────────────────────────────────

const CLIENT = readFileSync(new URL("./dataforseo.ts", import.meta.url), "utf8");
const ROUTE = readFileSync(
  new URL(
    "../../app/api/pipelines/[pipelineId]/keywords/manual/route.ts",
    import.meta.url,
  ),
  "utf8",
);

function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

test("the SEARCH_VOLUME endpoint is used, not the seed-expansion one", () => {
  const stripped = code(CLIENT);
  assert.match(stripped, /google_ads\/search_volume\/live/);
  assert.ok(
    !/keywords_for_keywords/.test(stripped),
    "the ideas endpoint would return a thousand keywords nobody typed",
  );
});

test("the call is METERED against the workspace, in the project's own order", () => {
  const stripped = code(CLIENT);
  const limit = stripped.indexOf("consumeRateLimit(");
  const reserve = stripped.indexOf("reserveWorkspaceCost(");
  const request = stripped.indexOf("await fetch(");

  assert.ok(limit > 0 && reserve > limit, "rate limit before the cost reservation");
  assert.ok(request > reserve, "both before the request");
  assert.match(stripped, /resource:\s*"dataforseo_expansion"/);
  assert.match(stripped, /provider:\s*"dataforseo"/);
  assert.match(stripped, /releaseWorkspaceCost\(/);
});

test("the request carries the workspace, so isolation cannot be skipped", () => {
  assert.match(
    code(CLIENT),
    /export async function fetchKeywordMetrics\(\s*workspaceId: string,/,
    "workspaceId must be the first argument, not optional",
  );
  assert.match(code(ROUTE), /fetchKeywordMetrics\(id,\s*manual\.keywords/);
});

test("the PER-TASK status is checked, not just the envelope", () => {
  // A five-task request once came back 20000 at the top with tasks 2-5 failed.
  assert.match(code(CLIENT), /tasks\.find\(\(task\) => task\.status_code !== 20000\)/);
});

test("a long list is SPLIT, never truncated", () => {
  const stripped = code(CLIENT);
  assert.equal(MAX_METRIC_KEYWORDS_PER_REQUEST, 1_000);
  assert.match(stripped, /keywords\.slice\(i, i \+ MAX_METRIC_KEYWORDS_PER_REQUEST\)/);
  assert.ok(!/\.slice\(0, MAX_METRIC_KEYWORDS_PER_REQUEST\)/.test(stripped));
});

test("A PROVIDER FAILURE IS NON-FATAL — the keywords are still saved", () => {
  const stripped = code(ROUTE);
  assert.match(stripped, /catch \(err\) \{[\s\S]*?enrichmentError =/);
  // The failure is reported rather than swallowed, and never returned as an error
  // status that would lose the merchant's typed list.
  assert.match(stripped, /enrichmentError,/);
});

test("only this module names the provider host", () => {
  // Same one-door rule the Anthropic and Firecrawl transports hold.
  assert.ok(!/api\.dataforseo\.com/.test(code(ROUTE)));
  assert.match(code(CLIENT), /api\.dataforseo\.com/);
});

test("THE FORBIDDEN ENV VAR IS NOT READ — the market is passed in", () => {
  // `DATAFORSEO_LOCATION_CODE` is what once leaked into campaign geo-targeting,
  // and the Step-5 scanner forbids it outright. The market comes from the
  // campaign instead.
  assert.ok(!/DATAFORSEO_LOCATION_CODE/.test(code(CLIENT)));
  assert.match(code(CLIENT), /location_code: resolveLocationCode\(pipelineLocationCode\)/);
});

test("a campaign's own market wins, and a missing one falls back", () => {
  assert.equal(resolveLocationCode(2840), 2840);
  assert.equal(resolveLocationCode(null), DEFAULT_LOCATION_CODE);
  assert.equal(resolveLocationCode(undefined), DEFAULT_LOCATION_CODE);
  assert.equal(resolveLocationCode(Number.NaN), DEFAULT_LOCATION_CODE);
});
