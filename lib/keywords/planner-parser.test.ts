import { test } from "node:test";
import assert from "node:assert/strict";

import {
  parsePlannerCsv,
  preFilterRows,
  rowsToCsvText,
  toMicros,
  PlannerParseError,
  MAX_PLANNER_ROWS,
  type PlannerRow,
} from "./planner-parser";
import { matchCompetitorBrand, COMPETITOR_BRAND_TERMS } from "./brand-filter";
import { normalizeTerm } from "./term-text";

const HEADER =
  "Keyword,Avg. monthly searches,Competition,Competition (indexed value)," +
  "Top of page bid (low range),Top of page bid (high range),Three month change,YoY change";

function encode(text: string, encoding: "utf-8" | "utf-16le" = "utf-8"): ArrayBuffer {
  if (encoding === "utf-8") {
    const bytes = new TextEncoder().encode(text);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }
  // UTF-16 LE with a BOM, which is what Google's download produces on Windows
  // for several locales — and which decodes to mojibake without the BOM check.
  const out = new Uint8Array(2 + text.length * 2);
  out[0] = 0xff;
  out[1] = 0xfe;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    out[2 + i * 2] = code & 0xff;
    out[3 + i * 2] = code >> 8;
  }
  return out.buffer;
}

// ── parsing the real shapes a Keyword Planner export arrives in ─────────────

test("a plain comma export parses", () => {
  const csv = `${HEADER}\n"soy candles",1000,Low,12,15.5,42.25,+10%,+90%`;
  const result = parsePlannerCsv(encode(csv));
  assert.equal(result.rows.length, 1);
  assert.deepEqual(result.rows[0], {
    keyword: "soy candles",
    avgMonthlySearches: 1000,
    competition: "Low",
    competitionIndex: 12,
    bidLow: 15.5,
    bidHigh: 42.25,
    trend3m: "+10%",
    trendYoy: "+90%",
  });
  assert.equal(result.delimiter, "comma");
});

test("THE PREAMBLE ABOVE THE HEADER IS SKIPPED — the header is not line 1", () => {
  // Keyword Planner prepends the account and the date range. Without this the
  // import is silently empty, which looks exactly like a store with no demand.
  const csv = `Keyword Stats 2026-01-01 at 12:00:00\n\n${HEADER}\ncandles,500,High,80,1,2,0%,0%`;
  const result = parsePlannerCsv(encode(csv));
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].keyword, "candles");
});

test("a TAB-separated export parses, and quoted commas survive in the comma one", () => {
  const tsv = `${HEADER.replace(/,/g, "\t")}\ncandles\t500\tHigh\t80\t1\t2\t0%\t0%`;
  assert.equal(parsePlannerCsv(encode(tsv)).delimiter, "tab");

  const csv = `${HEADER}\n"candles, soy",500,High,80,1,2,0%,0%`;
  assert.equal(parsePlannerCsv(encode(csv)).rows[0].keyword, "candles, soy");
});

test("a UTF-16 LE export with a BOM decodes rather than becoming mojibake", () => {
  const csv = `${HEADER}\ncandles,500,High,80,1,2,0%,0%`;
  const result = parsePlannerCsv(encode(csv, "utf-16le"));
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].keyword, "candles");
});

test('"--" IS NOT ZERO — an unmeasured cell parses as null', () => {
  // Reading `--` as 0 turns "we do not know the volume" into "this keyword has
  // no searches", and the pre-filter EXCLUDES on zero volume.
  const csv = `${HEADER}\ncandles,--,--,--,--,--,--,--`;
  const row = parsePlannerCsv(encode(csv)).rows[0];
  assert.equal(row.avgMonthlySearches, null);
  assert.equal(row.bidLow, null);
  assert.equal(row.bidHigh, null);
  assert.equal(row.competitionIndex, null);
  assert.equal(row.competition, "Unknown");
  assert.equal(row.trendYoy, "0%");
});

test("thousands separators and percent signs are stripped", () => {
  const csv = `${HEADER}\ncandles,"12,100",Medium,45,1,2,+15%,-20%`;
  const row = parsePlannerCsv(encode(csv)).rows[0];
  assert.equal(row.avgMonthlySearches, 12100);
  assert.equal(row.trend3m, "+15%");
});

test("A FILE WITH NO HEADER THROWS, naming the menu path that produces a valid one", () => {
  // An empty RESULT would be indistinguishable from a store with no demand, and
  // the merchant would go looking for the problem in their business.
  assert.throws(
    () => parsePlannerCsv(encode("some,other,file\n1,2,3")),
    (err: unknown) => {
      assert.ok(err instanceof PlannerParseError);
      assert.match(err.message, /Download keyword ideas/);
      return true;
    },
  );
});

test("the row cap is applied and REPORTED, never silently", () => {
  const lines = Array.from(
    { length: MAX_PLANNER_ROWS + 10 },
    (_, i) => `keyword ${i},100,Low,10,1,2,0%,0%`,
  );
  const result = parsePlannerCsv(encode([HEADER, ...lines].join("\n")));
  assert.equal(result.rows.length, MAX_PLANNER_ROWS);
  assert.equal(result.truncated, true);
});

// ── the shared pre-filter ───────────────────────────────────────────────────

function row(overrides: Partial<PlannerRow> = {}): PlannerRow {
  return {
    keyword: "soy candles",
    avgMonthlySearches: 500,
    competition: "Low",
    competitionIndex: 10,
    bidLow: 1,
    bidHigh: 2,
    trend3m: "0%",
    trendYoy: "0%",
    ...overrides,
  };
}

test("the three data-quality rules each exclude with a stated reason", () => {
  const result = preFilterRows([
    row({ keyword: "dead term", trendYoy: "-100%" }),
    row({ keyword: "no volume", avgMonthlySearches: 0 }),
    row({ keyword: "thin data", competition: "Unknown", avgMonthlySearches: 20 }),
    row({ keyword: "good one" }),
  ]);
  assert.deepEqual(result.keep.map((r) => r.keyword), ["good one"]);
  assert.deepEqual(
    result.excluded.map((r) => r.reason),
    [
      "Keyword is dead (YoY -100%)",
      "Zero search volume",
      "Insufficient data (Unknown competition, volume ≤ 50)",
    ],
  );
});

test("A COMPETITOR BRAND IS REFUSED BEFORE ANY METRIC IS LOOKED AT", () => {
  // The reference measured "wayfair wall art" coming back INCLUDE because the
  // model judged it against the category and it IS a wall-art search. A
  // high-volume, healthy-trend brand term is still a search for another shop.
  const result = preFilterRows([
    row({ keyword: "wayfair candles", avgMonthlySearches: 50_000, competition: "Low" }),
  ]);
  assert.equal(result.keep.length, 0);
  assert.match(result.excluded[0].reason, /Competitor brand name/);
  assert.match(result.excluded[0].reason, /wayfair/);
});

test("THE UNMEASURED BYPASS SKIPS ONLY THE METRIC RULES, never dedupe or brands", () => {
  // A keyword the merchant typed whose enrichment failed must not be excluded as
  // "Zero search volume" — that reports a measurement nobody took.
  const unmeasured = new Set(["typed by hand", "wayfair thing", "typed twice"]);
  const result = preFilterRows(
    [
      row({ keyword: "typed by hand", avgMonthlySearches: null, competition: "Unknown" }),
      row({ keyword: "wayfair thing", avgMonthlySearches: null, competition: "Unknown" }),
      row({ keyword: "typed twice", avgMonthlySearches: null, competition: "Unknown" }),
      row({ keyword: "typed twice", avgMonthlySearches: null, competition: "Unknown" }),
    ],
    { unmeasured },
  );
  assert.deepEqual(result.keep.map((r) => r.keyword), ["typed by hand", "typed twice"]);
  assert.deepEqual(
    result.excluded.map((r) => r.reason).sort(),
    ["Duplicate keyword", 'Competitor brand name — not eligible for bidding (matched "wayfair")'].sort(),
  );
});

test("the first occurrence of a duplicate is kept", () => {
  const result = preFilterRows([
    row({ keyword: "Soy Candles", avgMonthlySearches: 900 }),
    row({ keyword: "soy candles", avgMonthlySearches: 100 }),
  ]);
  assert.equal(result.keep.length, 1);
  assert.equal(result.keep[0].avgMonthlySearches, 900);
});

// ── the brand list's own invariant ──────────────────────────────────────────

test("EVERY BRAND TERM SURVIVES NORMALIZATION, so none is a silent no-op", () => {
  // The reference had a `society6` entry that could never match anything,
  // because normalization strips digits — a rule that exists and does nothing is
  // worse than no rule, because it looks like coverage.
  for (const brand of COMPETITOR_BRAND_TERMS) {
    assert.equal(
      normalizeTerm(brand),
      brand,
      `"${brand}" does not survive normalization, so it can never match`,
    );
  }
});

test("an ambiguous brand word is rescued by an exempt phrase, an unambiguous one is not", () => {
  assert.equal(matchCompetitorBrand("amazon rainforest canvas print"), null);
  assert.equal(matchCompetitorBrand("amazon wall art")?.brand, "amazon");
  assert.equal(matchCompetitorBrand("wayfair anything")?.brand, "wayfair");
});

test("the LONGEST brand phrase is reported, so the reason names what a merchant knows", () => {
  assert.equal(matchCompetitorBrand("home depot canvas art")?.brand, "home depot");
});

// ── round-tripping to the prompt ────────────────────────────────────────────

test("rowsToCsvText escapes an embedded quote and leaves a null cell empty", () => {
  const text = rowsToCsvText([row({ keyword: 'the "best" candles', avgMonthlySearches: null })]);
  assert.match(text, /"the ""best"" candles",,Low/);
});

test("toMicros converts at the parse boundary and refuses a non-number", () => {
  assert.equal(toMicros(15.5), 15_500_000);
  assert.equal(toMicros(null), undefined);
  assert.equal(toMicros(undefined), undefined);
  assert.equal(toMicros(Number.NaN), undefined);
});
