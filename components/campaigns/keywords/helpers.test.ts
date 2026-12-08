// Ported from ../adpilot-saas/components/campaigns/keywords/helpers.test.ts (Phase 7).
import { test } from "node:test";
import assert from "node:assert/strict";

import { readFileSync } from "node:fs";
import {
  KEYWORD_PAGE_SIZE,
  pageOf,
  NOT_MEASURED,
  adGroupLabel,
  formatBid,
  formatBidRange,
  formatCompetition,
  formatScore,
  formatTrend,
  formatVolume,
  funnelLabel,
  matchTypeLabel,
  priorityLabel,
  priorityTone,
  verdictLabel,
  verdictTone,
} from "./helpers";
import { toKeywordRow } from "./types";

// ── absence is not zero ──────────────────────────────────────────────────────

test("an UNMEASURED volume renders as absence, never as 0", () => {
  // Rendering null as 0 puts an unmeasured term at the bottom of a sort beside
  // genuinely dead ones, and a merchant drops it for a reason nobody measured.
  assert.equal(formatVolume(null), NOT_MEASURED);
  assert.equal(formatVolume(undefined), NOT_MEASURED);
  // A real zero is a real measurement and is shown as one.
  assert.equal(formatVolume(0), "0");
  assert.equal(formatVolume(12_400), "12,400");
});

test("a bid renders in major units, and absence stays absence", () => {
  assert.equal(formatBid(1_250_000), "1.25");
  assert.equal(formatBid(0), "0.00");
  assert.equal(formatBid(null), NOT_MEASURED);
  assert.equal(formatBid(Number.NaN), NOT_MEASURED);
});

test("HALF a bid range is not a range, and is not shown as one", () => {
  assert.equal(formatBidRange(1_000_000, 3_500_000), "1.00 – 3.50");
  assert.equal(formatBidRange(1_000_000, null), NOT_MEASURED);
  assert.equal(formatBidRange(null, 3_500_000), NOT_MEASURED);
});

test("Google's \"Unknown\" competition is absence, not a value", () => {
  // The CSV writes the literal word. Showing it as though it were a measured
  // band would make an unmeasured keyword look assessed.
  assert.equal(formatCompetition("Unknown"), NOT_MEASURED);
  assert.equal(formatCompetition("unknown"), NOT_MEASURED);
  assert.equal(formatCompetition(""), NOT_MEASURED);
  assert.equal(formatCompetition(null), NOT_MEASURED);
  assert.equal(formatCompetition("HIGH"), "High");
  assert.equal(formatCompetition("low"), "Low");
});

test("a trend is passed through as Google wrote it, never parsed into a number", () => {
  assert.equal(formatTrend("+340%"), "+340%");
  assert.equal(formatTrend("-100%"), "-100%");
  assert.equal(formatTrend(null), NOT_MEASURED);
  assert.equal(formatTrend("  "), NOT_MEASURED);
});

test("REGRESSION: \"0%\" is the NO-DATA shape and renders as absence, not as flat demand", () => {
  // Found in the browser: four hand-typed keywords, never measured by anything,
  // displayed "0%" in both trend columns as though their demand had been
  // assessed and found flat.
  //
  // ROOT CAUSE, and it is upstream of this function: `parsePlannerCsv` turns an
  // EMPTY trend cell into "0%" (planner-parser.ts `parseTrend`), and
  // `unmeasuredRow` in manual-keywords.ts fills both trend fields with "0%" for
  // an unmeasured keyword. A genuinely flat keyword and one with no data arrive
  // here as the same string, so the table cannot tell them apart — and asserting
  // the stronger of the two readings is the one that can cost a merchant a
  // keyword.
  assert.equal(formatTrend("0%"), NOT_MEASURED);
});

test("a score is rounded for display but absence is preserved", () => {
  assert.equal(formatScore(87.6), "88");
  assert.equal(formatScore(0), "0");
  assert.equal(formatScore(null), NOT_MEASURED);
});

// ── the three verdicts ───────────────────────────────────────────────────────

test("INCLUDE / REVIEW / EXCLUDE render in the production wording and tone", () => {
  assert.equal(verdictLabel("include"), "INCLUDE");
  assert.equal(verdictLabel("review"), "REVIEW");
  assert.equal(verdictLabel("exclude"), "EXCLUDE");
  assert.equal(verdictTone("include"), "success");
  assert.equal(verdictTone("review"), "warning");
  assert.equal(verdictTone("exclude"), "danger");
});

test("a row that has not been through the classifier says so, rather than UNKNOWN", () => {
  // "We have not looked" and "we looked and could not tell" are different
  // states, and only one of them is fixed by pressing Analyze.
  assert.equal(verdictLabel(null), "NOT ANALYZED");
  assert.equal(verdictLabel("processing"), "ANALYZING");
  assert.equal(verdictTone(null), "neutral");
});

test("priority renders its four bands, and absence is not a band", () => {
  assert.equal(priorityLabel("critical"), "Critical");
  assert.equal(priorityLabel("low"), "Low");
  assert.equal(priorityLabel(null), NOT_MEASURED);
  assert.equal(priorityTone("critical"), "danger");
  assert.equal(priorityTone(null), "outline");
});

test("funnel stages keep Google's initialisms", () => {
  assert.equal(funnelLabel("bofu"), "BOFU");
  assert.equal(funnelLabel("tofu"), "TOFU");
  assert.equal(funnelLabel(null), NOT_MEASURED);
});

test("match types render, and an unknown one does not invent a label", () => {
  assert.equal(matchTypeLabel("exact"), "Exact");
  assert.equal(matchTypeLabel("phrase"), "Phrase");
  assert.equal(matchTypeLabel("broad"), "Broad");
  assert.equal(matchTypeLabel(null), NOT_MEASURED);
});

test("an ungrouped keyword says so rather than showing an empty cell", () => {
  assert.equal(adGroupLabel(null), "Ungrouped");
  assert.equal(adGroupLabel("   "), "Ungrouped");
  assert.equal(adGroupLabel("Running Shoes"), "Running Shoes");
});

// ── the two row shapes ───────────────────────────────────────────────────────

test("REGRESSION: a row from the API (`id`) normalizes to the same shape as the page (`_id`)", () => {
  // FOUND IN THE BROWSER. The server page seeds rows from the repository, which
  // gives `_id`; the API route returns `serializeDocs`, which renames it to
  // `id`. Adding keywords and ticking "select all" in the SAME visit therefore
  // posted {"ids":[null,null]} and failed with a 400.
  //
  // It passed every earlier test because a page RELOAD re-seeds from the server
  // page — so every path that reloaded first worked, and only the path a
  // merchant actually takes did not.
  const fromApi = toKeywordRow({ id: "abc", text: "running shoes", matchType: "phrase" });
  const fromPage = toKeywordRow({ _id: "abc", text: "running shoes", matchType: "phrase" });
  assert.equal(fromApi._id, "abc");
  assert.equal(fromPage._id, "abc");
  assert.deepEqual(fromApi, fromPage);
});

test("normalizing turns every missing analysis field into null, never zero or undefined", () => {
  const row = toKeywordRow({ id: "a", text: "k", matchType: "exact" });
  assert.equal(row.avgMonthlySearches, null);
  assert.equal(row.topOfPageBidLowMicros, null);
  assert.equal(row.trendYoy, null);
  assert.equal(row.verdict, null);
  assert.equal(row.priorityScore, null);
  assert.equal(row.adGroupName, null);
  // Booleans are the exception: absent means false, not unknown.
  assert.equal(row.enabled, false);
  assert.equal(row.isSeed, false);
});

// ── every row renders ITS OWN match type ─────────────────────────────────────

test("REGRESSION: mixed rows each render their own match type, not one global value", () => {
  // The complaint that started this: the table read "Phrase" on every row while
  // a single selector sat above it, so it looked as though one control governed
  // the whole set. Each row carries and shows its own value.
  const rows = [
    toKeywordRow({ id: "a", text: "csv term", matchType: "exact" }),
    toKeywordRow({ id: "b", text: "typed term", matchType: "broad" }),
    toKeywordRow({ id: "c", text: "another", matchType: "phrase" }),
  ];
  assert.deepEqual(
    rows.map((r) => matchTypeLabel(r.matchType)),
    ["Exact", "Broad", "Phrase"],
  );
});

test("BROAD has a label — the table renders all three, not two", () => {
  // `matchTypeLabel` returning an em dash for broad would have hidden a real
  // targeting setting the merchant chose.
  assert.equal(matchTypeLabel("broad"), "Broad");
  assert.notEqual(matchTypeLabel("broad"), NOT_MEASURED);
});

// ── paging the results table by 1,000 ────────────────────────────────────────

test("the results table pages by 1,000 keywords", () => {
  assert.equal(KEYWORD_PAGE_SIZE, 1000);
});

test("up to 1,000 keywords is one page and shows no pager", () => {
  for (const total of [0, 1, 999, 1000]) {
    const v = pageOf(total, 1);
    assert.equal(v.paged, false, String(total));
    assert.equal(v.pageCount, 1);
    assert.equal(v.start, 0);
    assert.equal(v.end, total);
  }
});

test("1,001 keywords is two pages: 1,000 and then 1", () => {
  const first = pageOf(1001, 1);
  assert.deepEqual([first.paged, first.pageCount, first.start, first.end], [true, 2, 0, 1000]);
  const second = pageOf(1001, 2);
  assert.deepEqual([second.page, second.start, second.end], [2, 1000, 1001]);
});

test("the pages tile the list exactly: no keyword is skipped or shown twice", () => {
  const total = 2345;
  const seen: number[] = [];
  for (let page = 1; page <= pageOf(total, 1).pageCount; page += 1) {
    const v = pageOf(total, page);
    for (let i = v.start; i < v.end; i += 1) seen.push(i);
  }
  assert.equal(seen.length, total);
  assert.deepEqual(seen, Array.from({ length: total }, (_, i) => i));
});

test("a page past the end is clamped to the last real page, never an empty table", () => {
  // The merchant was on page 3 of 3, then removed rows until two pages remained.
  const v = pageOf(1500, 3);
  assert.equal(v.page, 2);
  assert.ok(v.end > v.start);
  // Nonsense input degrades to page 1 rather than throwing.
  for (const bad of [0, -4, Number.NaN, Number.POSITIVE_INFINITY * 0]) assert.equal(pageOf(5000, bad).page, 1);
  assert.equal(pageOf(Number.NaN, 1).total, 0);
});

test("the table renders only the visible page, with a pager, and the header tick still covers every keyword", () => {
  const src = readFileSync("components/campaigns/keywords/KeywordsTable.tsx", "utf8");
  assert.match(src, /visibleRows\.map\(/);
  assert.match(src, /rows\.slice\(view\.start, view\.end\)/);
  // Phase 7: the pager <nav aria-label> is an `s-box accessibilityRole="navigation"`.
  assert.match(src, /accessibilityRole="navigation" accessibilityLabel="Keyword pages"/);
  assert.match(src, /not only this page/);
  // The page is clamped from a requested number, not stored as a possibly-stale one.
  assert.match(src, /pageOf\(rows\.length, requestedPage\)/);
});
