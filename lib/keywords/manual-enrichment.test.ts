import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  mergeManualMetrics,
  parseManualKeywords,
  unmeasuredSet,
} from "./manual-keywords";
import { preFilterRows } from "./planner-parser";
import type { PlannerRow } from "./planner-parser";

// ─────────────────────────────────────────────────────────────────────────────
// A TYPED KEYWORD REACHES THE CLASSIFIER IN THE SAME SHAPE A CSV ROW DOES.
//
// The reference enriches through its keyword-metrics provider so the row the
// classifier sees carries volume, competition, a bid range and trends. This
// project has no provider; its store crawl already researched a pool in exactly
// that shape, so the pool is the enrichment source and `toPlannerRows` is the
// existing reader for it.
//
// What is pinned here is the MERGE and the pre-filter's treatment of a row
// nobody measured — the two places a missing metric turns into a wrong verdict.
// ─────────────────────────────────────────────────────────────────────────────

/** The keywords named in the report, verbatim. */
const VERIFY = [
  "shopify developer",
  "shopify seo services",
  "shopify app development",
  "shopify migration services",
  "shopify conversion rate optimization",
] as const;

function poolRow(keyword: string, over: Partial<PlannerRow> = {}): PlannerRow {
  return {
    keyword,
    avgMonthlySearches: 1_300,
    competition: "Medium",
    competitionIndex: 44,
    bidLow: 1.85,
    bidHigh: 6.4,
    trend3m: "+15%",
    trendYoy: "+90%",
    ...over,
  };
}

// ── the merge ───────────────────────────────────────────────────────────────

test("a typed keyword the pool covers arrives MEASURED, with every column", () => {
  const merged = mergeManualMetrics(["shopify developer"], [poolRow("shopify developer")]);

  assert.equal(merged.length, 1);
  assert.equal(merged[0].measured, true);
  const row = merged[0].row;
  assert.equal(row.avgMonthlySearches, 1_300);
  assert.equal(row.competition, "Medium");
  assert.equal(row.bidLow, 1.85);
  assert.equal(row.bidHigh, 6.4);
  assert.equal(row.trend3m, "+15%");
  assert.equal(row.trendYoy, "+90%");
});

test("all five verification keywords enrich when the pool holds them", () => {
  const merged = mergeManualMetrics([...VERIFY], VERIFY.map((k) => poolRow(k)));

  assert.equal(merged.filter((entry) => entry.measured).length, 5);
  for (const entry of merged) {
    assert.notEqual(entry.row.avgMonthlySearches, null, `${entry.row.keyword} lost its volume`);
    assert.notEqual(entry.row.competition, "Unknown", `${entry.row.keyword} lost competition`);
    assert.notEqual(entry.row.bidHigh, null, `${entry.row.keyword} lost its bid`);
  }
});

test("THE LOOKUP BUG: the map was keyed normalized and read with the raw text", () => {
  // Keyed on `trim().toLowerCase()`, looked up with the keyword as given — so a
  // supplied row whose spacing differed silently produced an UNMEASURED row
  // rather than a miss anyone could see. Both sides now go through the same
  // normalizer, which also collapses internal whitespace.
  const merged = mergeManualMetrics(
    ["shopify developer"],
    [poolRow("Shopify  Developer ")],
  );

  assert.equal(merged[0].measured, true, "case and spacing must not lose the metrics");
  assert.equal(merged[0].row.avgMonthlySearches, 1_300);
  // The merchant's own text is what is stored, not the provider's spelling.
  assert.equal(merged[0].row.keyword, "shopify developer");
});

test("a keyword the pool does NOT cover stays unmeasured — never a zero", () => {
  const merged = mergeManualMetrics(
    ["shopify developer", "something nobody researched"],
    [poolRow("shopify developer")],
  );

  const missing = merged.find((entry) => entry.row.keyword === "something nobody researched");
  assert.ok(missing);
  assert.equal(missing.measured, false);
  // Absence stays absence. A 0 here would later read as a measurement.
  assert.equal(missing.row.avgMonthlySearches, null);
  assert.equal(missing.row.bidHigh, null);
});

test("a pool row with no usable metrics does not count as measured", () => {
  const merged = mergeManualMetrics(
    ["shopify developer"],
    [
      poolRow("shopify developer", {
        avgMonthlySearches: null,
        bidLow: null,
        bidHigh: null,
        competitionIndex: null,
        competition: "Unknown",
      }),
    ],
  );
  assert.equal(merged[0].measured, false);
});

// ── the pre-filter, which is where a lost metric became an EXCLUDE ──────────

test("THE REPORTED SYMPTOM: an unmeasured keyword is NOT excluded for missing data", () => {
  // "Insufficient data (Unknown competition, volume ≤ 50)" is the rule that was
  // firing. It must not apply to a keyword nobody measured — that would report a
  // measurement never taken, and delete a keyword the merchant typed on purpose.
  const merged = mergeManualMetrics([...VERIFY], []);
  const result = preFilterRows(
    merged.map((entry) => entry.row),
    { unmeasured: unmeasuredSet(merged) },
  );

  assert.equal(result.keep.length, 5);
  assert.equal(result.excluded.length, 0);
});

test("the unmeasured set uses the SAME key shape the pre-filter looks up", () => {
  // The set is built from the row's keyword and the pre-filter looks up
  // `keyword.toLowerCase().trim()`. A keyword with odd spacing must still match,
  // or its skip is missed and it is judged on metrics nobody took.
  const merged = mergeManualMetrics(["shopify  seo   services"], []);
  const set = unmeasuredSet(merged);
  const stored = merged[0].row.keyword;

  assert.ok(set.has(stored.toLowerCase().trim()), "the pre-filter's lookup must hit");
});

test("enriched keywords still go through the metric rules, unchanged", () => {
  // Enrichment must not smuggle a keyword past the shared pre-filter: a real
  // measured zero is still excluded exactly as a CSV row would be.
  const merged = mergeManualMetrics(
    ["shopify developer", "dead term"],
    [poolRow("shopify developer"), poolRow("dead term", { avgMonthlySearches: 0 })],
  );
  const result = preFilterRows(
    merged.map((entry) => entry.row),
    { unmeasured: unmeasuredSet(merged) },
  );

  assert.deepEqual(result.keep.map((row) => row.keyword), ["shopify developer"]);
  assert.equal(result.excluded[0].reason, "Zero search volume");
});

test("the competitor-brand refusal still applies to a typed keyword", () => {
  const merged = mergeManualMetrics(["wayfair wall art"], []);
  const result = preFilterRows(
    merged.map((entry) => entry.row),
    { unmeasured: unmeasuredSet(merged) },
  );
  // A metric-INDEPENDENT rule, so being unmeasured is no exemption.
  assert.equal(result.keep.length, 0);
  assert.match(result.excluded[0].reason, /brand/i);
});

// ── the typed text is what gets stored ─────────────────────────────────────

test("parsing and merging agree on one keyword's identity", () => {
  const parsed = parseManualKeywords(VERIFY.join("\n"));
  const merged = mergeManualMetrics(parsed.keywords, VERIFY.map((k) => poolRow(k)));

  assert.equal(merged.length, 5);
  assert.equal(merged.filter((entry) => entry.measured).length, 5);
});

// ── the wiring ─────────────────────────────────────────────────────────────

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

test("the manual route enriches through the provider client, not a second parser", () => {
  const stripped = code(ROUTE);
  // The route calls the ONE client and the ONE mapper; it does not reach the
  // provider itself and does not carry a parser of its own.
  assert.match(stripped, /fetchKeywordMetrics\(id,\s*manual\.keywords/);
  assert.match(stripped, /mapItemToPlannerRow\(item, multiplier\)/);
  assert.ok(!/fetch\(/.test(stripped), "the route makes no HTTP call of its own");
  assert.ok(!/api\.dataforseo\.com/.test(stripped), "only the client names the host");
});

test("the metrics are read for the CAMPAIGN'S market, not a global default", () => {
  assert.match(code(ROUTE), /fetchKeywordMetrics\(id,\s*manual\.keywords,\s*pipeline\.locationCode\)/);
});

test("the shared pre-filter and classifier path is unchanged", () => {
  const stripped = code(ROUTE);
  assert.match(stripped, /preFilterRows\(/);
  assert.match(stripped, /unmeasured:\s*unmeasuredSet\(merged\)/);
});

test("caller-supplied metrics still take precedence over the pool", () => {
  // First win in the merge, and the caller's entries are spread first.
  const merged = mergeManualMetrics(
    ["shopify developer"],
    [poolRow("shopify developer", { avgMonthlySearches: 999 }), poolRow("shopify developer")],
  );
  assert.equal(merged[0].row.avgMonthlySearches, 999);
});
