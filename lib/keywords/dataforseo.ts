import { consumeRateLimit } from "../queue/rate-limit";
import { redisRateLimitStore } from "../queue/rate-limit-redis";
import { releaseWorkspaceCost, reserveWorkspaceCost } from "../queue/cost";
import { mongoCostLedger } from "../db/repo/usage";
import type { PlannerRow } from "./planner-parser";

// ─────────────────────────────────────────────────────────────────────────────
// KEYWORD METRICS FOR EXACTLY THE KEYWORDS ASKED ABOUT.
//
// Ported from the reference's `lib/keywords/dataforseo.ts`, and deliberately
// only the half a typed keyword needs: search volume, competition, the
// top-of-page bid range and the monthly history the trend fields derive from.
// The seed-expansion half (`keywords_for_keywords`, the per-seed fan-out, the
// candidate cap) is NOT here — nothing in this project researches seeds.
//
// ── WHY THIS ENDPOINT AND NOT THE OTHER ONE ──
//
// `search_volume/live` answers about the keywords given and nothing else.
// `keywords_for_keywords/live` treats its input as SEEDS and answers with ~1,000
// ideas per seed — asked for metrics on a typed list it would return a thousand
// keywords nobody entered, and quite possibly not the ones that were.
//
// ── THE ONE ASSUMED NUMBER: BID CURRENCY ──
//
// DATAFORSEO RETURNS BIDS IN USD AND CARRIES NO CURRENCY FIELD. The Keyword
// Planner CSV exports in the ad account's currency, and `budget-check.ts`
// compares `bidHigh` directly against an account-currency AOV and daily budget.
// So storing the raw USD figure would make every enriched keyword look ~88×
// cheaper than it is, and the budget verdict would report that any budget
// affords anything. The multiplier is a named, env-overridable constant rather
// than a magic number, and a zero or negative override is refused — it would
// erase the bid data and take the budget verdict silent with it.
//
// ── METERED LIKE EVERY OTHER PROVIDER CALL ──
//
// Rate limit, then cost reservation, then the request — the order
// `lib/crawl/firecrawl.ts` and `lib/ai/anthropic.ts` already use, against the
// `dataforseo_expansion` resource and the `dataforseo` provider this project
// declared in Step 4 and had no caller for until now.
// ─────────────────────────────────────────────────────────────────────────────

/** USD → INR. The reference's own figure, for an INR ad account. */
export const DEFAULT_BID_CURRENCY_MULTIPLIER = 88;

/** India. Where the metrics are read for, not a campaign's geo target. */
export const DEFAULT_LOCATION_CODE = 2356;
export const DEFAULT_LANGUAGE_CODE = "en";

/** The provider's own per-request ceiling. A longer list is split, never cut. */
export const MAX_METRIC_KEYWORDS_PER_REQUEST = 1_000;

const ENDPOINT = "https://api.dataforseo.com/v3/keywords_data/google_ads/search_volume/live";

/** One request's wall clock. Measured at ~4.3s for five keywords, ~4.5s for 1,000. */
const REQUEST_TIMEOUT_MS = 60_000;

export class DataForSeoError extends Error {}

export interface DataForSeoKeywordItem {
  keyword?: string | null;
  search_volume?: number | null;
  competition?: string | null;
  competition_index?: number | null;
  low_top_of_page_bid?: number | null;
  high_top_of_page_bid?: number | null;
  cpc?: number | null;
  monthly_searches?: Array<{
    year?: number | null;
    month?: number | null;
    search_volume?: number | null;
  }> | null;
}

export function bidCurrencyMultiplier(): number {
  const raw = Number(
    process.env.DATAFORSEO_BID_CURRENCY_MULTIPLIER ?? DEFAULT_BID_CURRENCY_MULTIPLIER,
  );
  // A zero or negative multiplier would erase the bid data entirely and take the
  // budget verdict silent with it — fall back rather than honour it.
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_BID_CURRENCY_MULTIPLIER;
}

/**
 * The market the metrics are read for — PASSED IN, never read from the
 * environment.
 *
 * The reference reads `DATAFORSEO_LOCATION_CODE` here because its keyword pool
 * is researched once per account at onboarding, before any campaign exists. This
 * project enriches inside a campaign that has already chosen a Target Market, so
 * the campaign's own code is both available and more correct.
 *
 * It is ALSO the one env var this project's Step-5 scanner forbids outright, and
 * that guard is load-bearing: every Google Ads launch path once ended
 * `?? Number(process.env.DATAFORSEO_LOCATION_CODE ?? 2840)`, which is how
 * campaigns came to serve in this variable's country rather than the merchant's
 * chosen market. Taking it as an argument keeps that door shut.
 *
 * The value is a Google `geo_target_constant` id — the same taxonomy
 * `GEO_TARGET_OPTIONS` and the campaign's own `locationCode` use, so no mapping
 * is involved.
 */
export function resolveLocationCode(pipelineLocationCode?: number | null): number {
  return typeof pipelineLocationCode === "number" && Number.isFinite(pipelineLocationCode)
    ? pipelineLocationCode
    : DEFAULT_LOCATION_CODE;
}

export function languageCode(): string {
  return process.env.DATAFORSEO_LANGUAGE_CODE ?? DEFAULT_LANGUAGE_CODE;
}

/**
 * The provider's enum → the exact strings `parsePlannerCsv` produces, so the
 * classifier receives ONE vocabulary regardless of source and `preFilterRows`'s
 * "Unknown competition + low volume" rule fires identically.
 *
 * null/absent → "Unknown", matching what the CSV parser does with an empty cell.
 */
export function mapCompetition(raw: string | null | undefined): string {
  switch ((raw ?? "").toUpperCase()) {
    case "LOW":
      return "Low";
    case "MEDIUM":
      return "Medium";
    case "HIGH":
      return "High";
    default:
      return "Unknown";
  }
}

/**
 * A month-over-month delta worded the way a Keyword Planner CSV cell reads
 * ("+15%", "-100%", "0%"), because `preFilterRows` tests `trendYoy === "-100%"`
 * to drop dead keywords and the classifier prompt reads both as text.
 *
 * A zero baseline has no defined percentage change, so it returns "0%" — which
 * is exactly what `parseTrend` yields for a CSV cell containing "--", i.e. this
 * codebase's existing representation of "no trend information". Accepted over
 * inventing a number.
 */
export function formatTrendPct(from: number, to: number): string {
  if (!Number.isFinite(from) || !Number.isFinite(to)) return "0%";
  if (from === 0) return "0%";
  const pct = Math.round(((to - from) / from) * 100);
  if (pct === 0) return "0%";
  return `${pct > 0 ? "+" : ""}${pct}%`;
}

interface MonthPoint {
  year: number;
  month: number;
  searchVolume: number;
}

function normalizeMonths(months: DataForSeoKeywordItem["monthly_searches"]): MonthPoint[] {
  if (!Array.isArray(months)) return [];
  return months
    .filter(
      (m): m is { year: number; month: number; search_volume: number } =>
        typeof m?.year === "number" &&
        typeof m?.month === "number" &&
        typeof m?.search_volume === "number",
    )
    .map((m) => ({ year: m.year, month: m.month, searchVolume: m.search_volume }))
    // Newest first. The provider already returns this order; sorting makes the
    // derivations below independent of that continuing to be true.
    .sort((a, b) => b.year - a.year || b.month - a.month);
}

/**
 * Three-month change: newest month against the month three positions older,
 * matching Keyword Planner's "Three month change" column. Too few points → "0%".
 */
export function deriveTrend3m(months: DataForSeoKeywordItem["monthly_searches"]): string {
  const points = normalizeMonths(months);
  if (points.length < 4) return "0%";
  return formatTrendPct(points[3].searchVolume, points[0].searchVolume);
}

/**
 * Year-on-year change.
 *
 * Prefers the same calendar month one year earlier, which is what Keyword
 * Planner's own column compares. That point is STRUCTURALLY ABSENT from this
 * response: `monthly_searches` carries exactly 12 entries, so the newest and the
 * oldest span 11 months and the exact year-ago month is never included. The
 * exact lookup is kept first anyway — it costs nothing and starts working if the
 * response ever widens — and the fallback is the longest span available.
 *
 * This matters for one behaviour: `preFilterRows` drops a row whose `trendYoy`
 * is exactly "-100%", and a keyword that fell to zero over 11 months is dead by
 * any reading.
 */
export function deriveTrendYoy(months: DataForSeoKeywordItem["monthly_searches"]): string {
  const points = normalizeMonths(months);
  if (points.length < 2) return "0%";
  const newest = points[0];
  const exact = points.find((p) => p.year === newest.year - 1 && p.month === newest.month);
  const baseline = exact ?? points[points.length - 1];
  return formatTrendPct(baseline.searchVolume, newest.searchVolume);
}

/**
 * One provider item → one `PlannerRow`, or null when there is no keyword text.
 *
 * The SAME shape `parsePlannerCsv` emits, which is what makes an enriched manual
 * keyword indistinguishable from an imported one everywhere downstream.
 *
 * `cpc` is deliberately NOT carried across as its own concept: the CSV path sets
 * the stored cpc from `bidHigh`, so this does the same and the column keeps one
 * meaning. The reference's old "×1.2 if competition is HIGH" fudge is not ported
 * — it inflated a real measured bid by an invented factor.
 */
export function mapItemToPlannerRow(
  item: DataForSeoKeywordItem,
  multiplier: number,
): PlannerRow | null {
  const keyword = item.keyword?.trim();
  if (!keyword) return null;

  const convert = (value: number | null | undefined): number | null =>
    typeof value === "number" && Number.isFinite(value)
      ? Math.round(value * multiplier * 100) / 100
      : null;

  return {
    keyword,
    avgMonthlySearches: typeof item.search_volume === "number" ? item.search_volume : null,
    competition: mapCompetition(item.competition),
    competitionIndex:
      typeof item.competition_index === "number" ? item.competition_index : null,
    bidLow: convert(item.low_top_of_page_bid),
    bidHigh: convert(item.high_top_of_page_bid),
    trend3m: deriveTrend3m(item.monthly_searches),
    trendYoy: deriveTrendYoy(item.monthly_searches),
  };
}

/**
 * Metrics for exactly the keywords given, metered against the workspace.
 *
 * A list longer than `MAX_METRIC_KEYWORDS_PER_REQUEST` is split into that many
 * per request and the results concatenated, SEQUENTIALLY — never truncated.
 * Sequential because a parallel burst against this provider is what produced
 * per-task `40000` statuses in the reference, and there is no wall-clock
 * argument for the risk: latency is dominated by fixed overhead, not list size.
 *
 * THROWS `DataForSeoError` with a sentence the route can hand a merchant. The
 * caller treats that as "the metrics could not be read", never as a verdict
 * about the keywords themselves.
 */
export async function fetchKeywordMetrics(
  workspaceId: string,
  keywords: readonly string[],
  /** The campaign's own Target Market. Falls back to `DEFAULT_LOCATION_CODE`. */
  pipelineLocationCode?: number | null,
): Promise<DataForSeoKeywordItem[]> {
  if (keywords.length === 0) return [];

  if (keywords.length > MAX_METRIC_KEYWORDS_PER_REQUEST) {
    const out: DataForSeoKeywordItem[] = [];
    for (let i = 0; i < keywords.length; i += MAX_METRIC_KEYWORDS_PER_REQUEST) {
      out.push(
        ...(await fetchKeywordMetrics(
          workspaceId,
          keywords.slice(i, i + MAX_METRIC_KEYWORDS_PER_REQUEST),
          pipelineLocationCode,
        )),
      );
    }
    return out;
  }

  const login = process.env.DATAFORSEO_LOGIN;
  const password = process.env.DATAFORSEO_PASSWORD;

  if (!login || !password) {
    throw new DataForSeoError(
      "Keyword metrics are not configured — DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD are missing.",
    );
  }

  // ── 1. the per-workspace rate limit ─────────────────────────────────────
  const limit = await consumeRateLimit(redisRateLimitStore, {
    workspaceId,
    resource: "dataforseo_expansion",
  });
  if (!limit.allowed) {
    throw new DataForSeoError(limit.message);
  }

  // ── 2. the per-workspace cost, RECORDED rather than gated ───────────────
  //
  // One unit per request, not per keyword: the provider bills per request and
  // its cost does not move with the list size (measured: 5 keywords and 1,000
  // keywords are the same call, ~$0.09).
  //
  // `record`, matching `classifyBatch` in this same user action. Enrichment runs
  // immediately BEFORE classification on one click, and the classifier is
  // already recorded-not-gated — so gating only this step would leave the cheap
  // half of the flow as the one thing the ceiling can stop. Measured live: with
  // the day's ceiling consumed by an analysis run, a $0.09 metrics call was
  // refused, and because enrichment is non-fatal the merchant would silently get
  // exactly the unmeasured rows this path exists to remove.
  //
  // The spend is still metered and still written to the usage ledger, so the
  // figure the V1 access-level application will be made with is unchanged. Only
  // the gate differs. Revert to the default `reserve` here to restore it.
  const reservation = await reserveWorkspaceCost(mongoCostLedger, {
    workspaceId,
    provider: "dataforseo",
    units: 1,
    mode: "record",
  });
  if (!reservation.allowed) {
    throw new DataForSeoError(reservation.message);
  }

  let spent = false;

  try {
    spent = true;
    const credentials = Buffer.from(`${login}:${password}`).toString("base64");

    const response = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Basic ${credentials}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([
        {
          keywords: [...keywords],
          location_code: resolveLocationCode(pipelineLocationCode),
          language_code: languageCode(),
        },
      ]),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new DataForSeoError(
        `Keyword metrics request failed (HTTP ${response.status}) — try again in a moment.`,
      );
    }

    const data = (await response.json()) as {
      status_code?: number;
      status_message?: string;
      tasks?: Array<{
        status_code?: number;
        status_message?: string;
        result?: DataForSeoKeywordItem[] | null;
      }>;
    };

    if (data.status_code !== 20000) {
      throw new DataForSeoError(
        `Keyword metrics failed: ${data.status_message ?? "unknown error"}`,
      );
    }

    const tasks = data.tasks ?? [];
    // THE PER-TASK STATUS IS CHECKED, not just the top level. The reference
    // measured a five-task request coming back `20000` at the top with tasks
    // 2-5 all `40000`, and reading only the outer status reported that as a
    // success while silently dropping four fifths of the answer.
    const failed = tasks.find((task) => task.status_code !== 20000);
    if (failed) {
      throw new DataForSeoError(
        `Keyword metrics failed: ${failed.status_message ?? "unknown error"}`,
      );
    }

    return tasks.flatMap((task) => task.result ?? []);
  } catch (err) {
    if (err instanceof DataForSeoError) throw err;
    const timedOut = err instanceof Error && /timeout|abort/i.test(err.name);
    throw new DataForSeoError(
      timedOut
        ? "Keyword metrics took too long to answer — try again in a moment."
        : "Keyword metrics could not be reached — try again in a moment.",
    );
  } finally {
    // Only when the request was never sent. A call that WAS made consumed the
    // provider's allowance whether or not it returned, so refunding it would
    // understate this workspace's figures.
    if (!spent) {
      await releaseWorkspaceCost(mongoCostLedger, {
        workspaceId,
        provider: "dataforseo",
        units: 1,
      }).catch(() => undefined);
    }
  }
}
