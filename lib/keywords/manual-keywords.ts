import type { PlannerRow } from "./planner-parser";
import { MAX_KEYWORD_LENGTH, MAX_KEYWORD_WORDS } from "./match-types";

// ─────────────────────────────────────────────────────────────────────────────
// MANUAL KEYWORD ENTRY — parsing what the merchant typed. **PURE.**
//
// The parser is shared by the textarea and by the route's own re-validation, so
// the chips a merchant sees and the rows the server stores cannot disagree about
// what counts as one keyword. THE SERVER NEVER TRUSTS THE CLIENT'S LIST: the
// request body is the caller's, so it re-parses the raw text with this same
// function rather than accepting a pre-split array.
//
// This file deliberately contains NO scoring, filtering or grouping. Manual
// keywords go through the SAME pre-filter (`preFilterRows`) and the SAME
// classification as every other source. There is no second analysis engine, and
// a merchant's own keywords are not judged by a different standard from the ones
// we found for them.
//
// ── WHAT NORMALIZATION DOES AND DELIBERATELY DOES NOT DO ──
//
// Trim, collapse internal whitespace, lower-case. That is the minimum that makes
// two spellings of one keyword the same keyword, and it is safe: the pre-filter
// dedupes on the lower-cased text, the brand filter normalizes before matching,
// and Google Ads keyword matching is case-insensitive anyway.
//
// NOTHING ELSE IS STRIPPED. A hyphen, an apostrophe or a plus sign can be part of
// a real query, and quietly rewriting what somebody typed is how a keyword nobody
// chose ends up in a live campaign spending their money.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * How many keywords one save request carries.
 *
 * THERE IS NO LIMIT ON HOW MANY A MERCHANT MAY PASTE. Someone pasting 3,000 is
 * not doing anything wrong. What bounds the work is CHUNKING: the list is split
 * here and each chunk is its own request, so no single invocation ever enriches
 * or inserts thousands of rows — and a chunk that fails costs a retry of that
 * chunk, with everything before it already saved.
 *
 * 500 because the reference measured a 500-keyword save at 5.5s end to end,
 * inside a 60s ceiling with roughly a 10× margin. 1,000 would halve the round
 * trips and still fit, but sits exactly on the typical provider per-request cap
 * with no headroom, and the margin is worth more than the round trips.
 *
 * CLASSIFICATION IS NOT CHUNKED HERE — that is `ANALYZE_BATCH_SIZE` in
 * `lib/keywords/analysis.ts`. This constant bounds the parse-and-insert half only.
 */
export const MANUAL_SAVE_CHUNK_SIZE = 500;

/**
 * Above this many keywords the UI states the scale of the job before it starts.
 *
 * A NOTICE, NEVER A REFUSAL. The count is the merchant's to choose; what they are
 * owed is knowing that 5,000 keywords is 125 classification batches, rather than
 * finding that out from a spinner.
 */
export const MANUAL_LARGE_LIST_THRESHOLD = 1_000;

/** Splits a list into chunks, preserving order. */
export function chunkManualKeywords(
  keywords: readonly string[],
  size: number = MANUAL_SAVE_CHUNK_SIZE,
): string[][] {
  if (size < 1) return keywords.length > 0 ? [[...keywords]] : [];
  const out: string[][] = [];
  for (let i = 0; i < keywords.length; i += size) out.push(keywords.slice(i, i + size));
  return out;
}

/**
 * The separators one paste may mix: newlines, commas, semicolons, tabs.
 *
 * Exported so a caller editing the raw text splits it the same way the parser
 * does — a chip the merchant removes and the term the server drops have to be the
 * same term.
 */
export function splitManualInput(raw: string): string[] {
  return raw.split(/[\n,;\t]+/);
}

/** One term, normalized. See the header for what this deliberately leaves alone. */
export function normalizeManualKeyword(piece: string): string {
  return piece.trim().replace(/\s+/g, " ").toLowerCase();
}

export interface RejectedKeyword {
  keyword: string;
  reason: string;
}

export interface ManualParseResult {
  /** Usable keywords, normalized and deduped, in first-seen order. */
  keywords: string[];
  /** Terms dropped for being unusable, each with the reason shown to the merchant. */
  rejected: RejectedKeyword[];
  /** How many duplicates were collapsed. Reported, so the count is explainable. */
  duplicates: number;
}

/**
 * Parses a paste.
 *
 * The two rejections are Google's own limits, checked here so an over-long term
 * is refused with a sentence in the merchant's own browser rather than by a
 * mutate error after they have approved a campaign.
 */
export function parseManualKeywords(raw: string): ManualParseResult {
  const keywords: string[] = [];
  const rejected: RejectedKeyword[] = [];
  const seen = new Set<string>();
  let duplicates = 0;

  for (const piece of splitManualInput(raw)) {
    const keyword = normalizeManualKeyword(piece);
    if (!keyword) continue;

    if (seen.has(keyword)) {
      duplicates += 1;
      continue;
    }
    seen.add(keyword);

    // Code points, not UTF-16 units — the rule `lib/copy/rsa.ts` applies to
    // headline length, for the same reason: a merchant typing in Devanagari or
    // with an emoji must not be refused against a limit they have not reached.
    if ([...keyword].length > MAX_KEYWORD_LENGTH) {
      rejected.push({
        keyword,
        reason: `Longer than ${MAX_KEYWORD_LENGTH} characters — Google Ads would reject it.`,
      });
      continue;
    }
    if (keyword.split(" ").length > MAX_KEYWORD_WORDS) {
      rejected.push({
        keyword,
        reason: `More than ${MAX_KEYWORD_WORDS} words — Google Ads would reject it.`,
      });
      continue;
    }

    keywords.push(keyword);
  }

  return { keywords, rejected, duplicates };
}

// ─────────────────────────────────────────────────────────────────────────────
// HOW LONG A RUN WILL TAKE, APPROXIMATELY
//
// A RANGE, never a single figure, and never a promise. The work is a dozen model
// calls at 500 keywords, run against a rate-limited shared allowance, so the true
// spread is wide and a countdown that looked precise would simply be wrong most
// of the time.
//
// FIXED OVERHEAD PLUS A PER-KEYWORD RATE, because small runs are dominated by the
// parts that do not scale: the isolated FIRST classification batch, which must
// finish alone before anything else starts — it is what establishes the ad groups
// every later batch slots into. That is why 50 keywords is not a fifth of the
// time 250 takes.
//
// The constants are deliberately CONSERVATIVE against measured throughput.
// Quoting the best case would make the common case look late; a range the run
// usually beats is the honest direction to be wrong in.
// ─────────────────────────────────────────────────────────────────────────────

export const ESTIMATE_OVERHEAD_SECONDS = 30;
export const ESTIMATE_SECONDS_PER_KEYWORD_LOW = 0.42;
export const ESTIMATE_SECONDS_PER_KEYWORD_HIGH = 0.78;

export interface AnalysisEstimate {
  lowMinutes: number;
  highMinutes: number;
  /** `"~1 min"` when the bounds round together, else `"2–4 min"`. */
  label: string;
}

/**
 * The approximate wall-clock range for analysing `count` keywords.
 *
 * Calibrated so the figures quoted come out at 50 → "~1 min", 250 → "2–4 min",
 * 500 → "4–7 min". Worth asserting in a test, because these are numbers a
 * merchant reads and plans around — a refactor that quietly shifted them would
 * change a commitment, not just an internal constant.
 *
 * Null below one keyword: there is nothing to estimate, and "~0 min" is not an
 * answer.
 */
export function estimateAnalysis(count: number): AnalysisEstimate | null {
  if (!Number.isFinite(count) || count < 1) return null;

  const seconds = (rate: number) => ESTIMATE_OVERHEAD_SECONDS + count * rate;
  // Rounded, not floored: a 51-second run is "~1 min", not "0 min".
  const toMinutes = (secs: number) => Math.max(1, Math.round(secs / 60));

  const lowMinutes = toMinutes(seconds(ESTIMATE_SECONDS_PER_KEYWORD_LOW));
  const highMinutes = Math.max(
    lowMinutes,
    toMinutes(seconds(ESTIMATE_SECONDS_PER_KEYWORD_HIGH)),
  );

  return {
    lowMinutes,
    highMinutes,
    label:
      lowMinutes === highMinutes ? `~${lowMinutes} min` : `${lowMinutes}–${highMinutes} min`,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// MERGING METRICS ONTO TYPED KEYWORDS
// ─────────────────────────────────────────────────────────────────────────────

/** The `competition` value meaning "not known", matching what the CSV parser emits. */
export const UNKNOWN_COMPETITION = "Unknown";

export interface ManualMetric {
  row: PlannerRow;
  /** False when NOTHING was measured — which is not the same as measured at zero. */
  measured: boolean;
}

/**
 * Whether a row carries any real figure at all.
 *
 * This distinction is the whole reason the function exists. A metrics provider
 * returns a row for every keyword asked about, INCLUDING ones it has no data for,
 * and those come back with a null volume and no bids — indistinguishable by shape
 * alone from a keyword measured at zero.
 *
 * `preFilterRows` excludes a zero-volume row as "Zero search volume", which is a
 * FINDING, and reporting that about a keyword nobody ever had data for would be
 * manufacturing certainty out of an absence. It is also the merchant's own typed
 * keyword, so the cost of the mistake is deleting a deliberate choice. That is
 * what `PreFilterOptions.unmeasured` is for, and this is what fills it.
 */
export function isMeasured(row: PlannerRow): boolean {
  return (
    row.avgMonthlySearches !== null ||
    row.bidLow !== null ||
    row.bidHigh !== null ||
    row.competitionIndex !== null ||
    row.competition !== UNKNOWN_COMPETITION
  );
}

/**
 * Merges provider rows onto the keywords that were asked about.
 *
 * EVERY REQUESTED KEYWORD COMES BACK, in the order it was typed — this is a
 * MERGE, never a filter. A keyword the provider skipped, echoed back misspelled,
 * or had no data for still becomes a row, carrying null metrics and flagged
 * unmeasured, so it reaches classification on its own merits instead of
 * disappearing. Partial enrichment failure therefore costs the numbers, not the
 * keyword.
 *
 * The provider is matched case-insensitively because it echoes keywords back in
 * its own normalization, and the keyword is kept AS TYPED rather than as echoed,
 * so the row the merchant reviews is the term they entered.
 */
export function mergeManualMetrics(
  keywords: readonly string[],
  providerRows: readonly PlannerRow[],
): ManualMetric[] {
  const byKeyword = new Map<string, PlannerRow>();
  for (const row of providerRows) {
    // BOTH SIDES THROUGH THE SAME NORMALIZER. This keyed on `trim().toLowerCase()`
    // and then looked the row up with the raw keyword — so any difference the
    // two treat differently silently produced an UNMEASURED row instead of a
    // miss anyone could see. `normalizeManualKeyword` also collapses internal
    // whitespace, so a supplied "shopify  developer" now matches the typed
    // "shopify developer" rather than losing its volume, competition and bids.
    const key = normalizeManualKeyword(row.keyword);
    // First win: a provider returning the same keyword twice is not a reason to
    // prefer the later, arbitrary copy.
    if (key && !byKeyword.has(key)) byKeyword.set(key, row);
  }

  return keywords.map((keyword) => {
    const found = byKeyword.get(normalizeManualKeyword(keyword));
    if (found && isMeasured(found)) {
      return { row: { ...found, keyword }, measured: true };
    }
    return { row: unmeasuredRow(keyword), measured: false };
  });
}

/**
 * A keyword with no metrics behind it.
 *
 * Nulls throughout and `"0%"` trends — the same shape the CSV parser produces for
 * an empty cell, and deliberately NOT zeros, which would read as "measured at
 * zero" to every consumer downstream.
 */
export function unmeasuredRow(keyword: string): PlannerRow {
  return {
    keyword,
    avgMonthlySearches: null,
    competition: UNKNOWN_COMPETITION,
    competitionIndex: null,
    bidLow: null,
    bidHigh: null,
    trend3m: "0%",
    trendYoy: "0%",
  };
}

/** The lower-cased set of unmeasured keywords, ready for `PreFilterOptions`. */
export function unmeasuredSet(metrics: readonly ManualMetric[]): Set<string> {
  const out = new Set<string>();
  for (const metric of metrics) {
    // KEYED EXACTLY AS `preFilterRows` KEYS ITS LOOKUP — `toLowerCase().trim()`,
    // and deliberately NOT `normalizeManualKeyword`, which also collapses
    // internal whitespace. A key this set builds differently to the one the
    // pre-filter looks up is a skip that silently misses, and the row is then
    // judged on metrics nobody took.
    if (!metric.measured) out.add(metric.row.keyword.toLowerCase().trim());
  }
  return out;
}
