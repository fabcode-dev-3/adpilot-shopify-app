import { searchGoogleAds } from "../api";
import { gaqlBetween, type StatsWindow } from "./window";
import type { RawMetrics } from "./derived";

// ─────────────────────────────────────────────────────────────────────────────
// READING METRICS FROM GOOGLE, AND WHAT SURVIVES THE READ.
//
// ── THE DATA-POLICY DECISION IS THE MAIN CONTENT OF THIS FILE ──
//
// §3.5.2 classes "campaign metric aggregates per window" as PERSIST (derived,
// bounded) and RAW GAQL ROWS as AVOID. Those two are easy to conflate, because
// the raw row IS the aggregate for a single day. The distinction that matters is
// what is DISCARDED: this module reads a row, extracts six counters plus a
// capped, spend-ranked keyword list, and throws the rest away — the resource
// names, the segments, the campaign object, the response envelope. Nothing
// re-derivable from Google is archived here for 13 months.
//
// What is deliberately NEVER read, let alone stored:
//
//   • per-ad metrics and `ad_strength` — TRANSIENT, and Google's judgement about
//     our copy rather than anything we authored
//   • Quality Score components — TRANSIENT
//   • `geographic_view` city and region rows — §3.5.2 names these specifically
//   • individual conversion events and GCLIDs — AVOID, and a privacy question
//     rather than a storage one
//   • raw SEARCH TERMS — decision D8 and register item V4. Search-term mining
//     stays a LIVE READ; only the normalized applied/dismissed decision is ever
//     stored. This module does not query `search_term_view` at all.
//
// ── THE DAY IS GOOGLE'S DAY ──
//
// `segments.date` is already bucketed in the ACCOUNT's time zone by Google, so
// the `dateKey` written is Google's own day and needs no conversion. That is
// why `StatsWindow` resolves its bounds in that zone too — the request and the
// response then agree, and the figures line up with the merchant's own Google
// Ads UI. See `window.ts`.
//
// ── A FAILED READ WRITES NOTHING ──
//
// Not a zero row, not a partial row. A day we could not read must remain a day
// with NO ROW, because `CampaignReport`'s whole contract is that absence means
// "not measured" and a zero means "Google said none". Writing a placeholder
// would destroy the only distinction that makes the stored numbers trustworthy.
// ─────────────────────────────────────────────────────────────────────────────

/** One day of one campaign, as this app keeps it. */
export interface DailyReport extends RawMetrics {
  /** Google's own account-local `YYYY-MM-DD`. */
  dateKey: string;
}

/**
 * Spend-ranked per-keyword figures, CAPPED.
 *
 * Capped because an uncapped per-keyword dump for every campaign for 13 months
 * is a Google-data archive with no product requirement, which §3.5.1 rule 3
 * prohibits. Ranked by SPEND rather than by clicks or impressions because the
 * question these rows exist to answer is "where is the money going" — the
 * highest-impression keyword on a campaign is frequently a cheap broad term
 * nobody needs to look at.
 */
export const MAX_TOP_KEYWORDS = 25;

export interface TopKeyword {
  text: string;
  matchType: string;
  impressions?: number;
  clicks?: number;
  costMicros?: number;
  conversions?: number;
}

export interface SyncResult {
  days: DailyReport[];
  topKeywords: TopKeyword[];
  /** Days in the window Google returned no row for. Reported, never zero-filled. */
  missingDays: string[];
}

export type SyncOutcome =
  | { ok: true; value: SyncResult }
  | { ok: false; code: string; message: string };

/**
 * A number Google sent, or undefined.
 *
 * Google's REST transport returns int64 fields as STRINGS (`"1234"`), which is
 * why this accepts both — and why `Number(value)` alone would be wrong: it maps
 * `""` and `null` to `0`, which would turn "not reported" into "zero" at the one
 * boundary where that distinction is being defended.
 */
function metric(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export interface MetricsBlock {
  impressions?: unknown;
  clicks?: unknown;
  costMicros?: unknown;
  conversions?: unknown;
  conversionsValue?: unknown;
}

/**
 * A GAQL \`metrics\` block → this app's raw counters. EXPORTED so every read that
 * parses metrics (this sync, and the assistant's entity reads in
 * \`entity-reads.ts\`) converts int64 strings, money and conversion value the
 * same way — one boundary, not two.
 */
export function rawMetricsFromGaql(metrics: MetricsBlock | undefined): RawMetrics {
  return toRaw(metrics);
}

function toRaw(metrics: MetricsBlock | undefined): RawMetrics {
  return {
    impressions: metric(metrics?.impressions),
    clicks: metric(metrics?.clicks),
    costMicros: metric(metrics?.costMicros),
    conversions: metric(metrics?.conversions),
    // `conversions_value` is a DOUBLE in the account's currency, not micros —
    // one of the few Google Ads money fields that is not. Converted here, at the
    // transport boundary, so everything downstream of this file is micros and
    // there is no second conversion to get wrong.
    conversionValueMicros: (() => {
      const value = metric(metrics?.conversionsValue);
      return value === undefined ? undefined : Math.round(value * 1_000_000);
    })(),
  };
}

/**
 * Reads one campaign's daily metrics for a window.
 *
 * `metrics.conversions` is a DOUBLE in Google's schema, not an integer, because
 * a conversion action can carry a fractional count. It is stored as it comes.
 */
export async function fetchDailyMetrics(input: {
  workspaceId: string;
  customerId: string;
  googleCampaignId: string;
  window: StatsWindow;
}): Promise<SyncOutcome> {
  const { workspaceId, customerId, googleCampaignId, window } = input;

  const daily = await searchGoogleAds(
    { workspaceId },
    {
      customerId,
      query:
        "SELECT segments.date, metrics.impressions, metrics.clicks, metrics.cost_micros, " +
        "metrics.conversions, metrics.conversions_value FROM campaign " +
        `WHERE campaign.id = ${googleCampaignId} AND ${gaqlBetween(window)} ` +
        // A day per row, and a window is bounded at 396 days by `resolveWindow`.
        // The cap is in the GAQL because there is no request-level page size to
        // set — v25 refuses one outright (see `searchGoogleAds`).
        "LIMIT 400",
    },
  );

  if (!daily.ok) {
    return { ok: false, code: daily.classified.code, message: daily.message };
  }

  const days: DailyReport[] = [];
  const seen = new Set<string>();

  for (const result of daily.value.results) {
    const row = result as { segments?: { date?: unknown }; metrics?: MetricsBlock };
    const dateKey = typeof row.segments?.date === "string" ? row.segments.date : null;
    if (!dateKey || seen.has(dateKey)) continue;
    seen.add(dateKey);
    days.push({ dateKey, ...toRaw(row.metrics) });
  }

  days.sort((a, b) => a.dateKey.localeCompare(b.dateKey));

  const topKeywords = await fetchTopKeywords(input);

  return {
    ok: true,
    value: {
      days,
      topKeywords,
      // A day Google returned no row for is a day the campaign did not serve —
      // which for a PAUSED campaign is most of them. Listed rather than
      // zero-filled: the caller decides whether "no row" means "no spend" in
      // context, and no row is ever written for it.
      missingDays: datesMissing(window, seen),
    },
  };
}

function datesMissing(window: StatsWindow, present: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let date = window.from; date <= window.to; date = shift(date)) {
    if (!present.has(date)) out.push(date);
  }
  return out;
}

function shift(isoDate: string): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + 1)).toISOString().slice(0, 10);
}

/**
 * The spend-ranked top keywords for the window.
 *
 * A SEPARATE CALL, and separately failable: a campaign's daily totals are worth
 * having even when the keyword breakdown could not be read, so a failure here
 * returns an empty list rather than failing the sync. The absence is visible —
 * the stored row simply has no `topKeywords` — and "we could not read the
 * keyword breakdown" is a materially smaller loss than "we have no figures at
 * all for this campaign".
 *
 * Shopping and Performance Max campaigns have NO keywords, so this returns
 * empty for them by construction rather than by a branch: `keyword_view` has no
 * rows for a campaign with no keyword criteria.
 */
async function fetchTopKeywords(input: {
  workspaceId: string;
  customerId: string;
  googleCampaignId: string;
  window: StatsWindow;
}): Promise<TopKeyword[]> {
  const found = await searchGoogleAds(
    { workspaceId: input.workspaceId },
    {
      customerId: input.customerId,
      query:
        "SELECT ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, " +
        "metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions " +
        `FROM keyword_view WHERE campaign.id = ${input.googleCampaignId} ` +
        `AND ${gaqlBetween(input.window)} ` +
        // Ordered and limited BY GOOGLE rather than in this process, so the cap
        // bounds what crosses the network as well as what is stored.
        `ORDER BY metrics.cost_micros DESC LIMIT ${MAX_TOP_KEYWORDS}`,
    },
  );

  if (!found.ok) return [];

  const keywords: TopKeyword[] = [];
  for (const result of found.value.results) {
    const row = result as {
      adGroupCriterion?: { keyword?: { text?: unknown; matchType?: unknown } };
      metrics?: MetricsBlock;
    };
    const text = row.adGroupCriterion?.keyword?.text;
    if (typeof text !== "string" || !text.trim()) continue;
    const raw = toRaw(row.metrics);
    keywords.push({
      text: text.trim(),
      matchType:
        typeof row.adGroupCriterion?.keyword?.matchType === "string"
          ? row.adGroupCriterion.keyword.matchType
          : "UNSPECIFIED",
      impressions: raw.impressions ?? undefined,
      clicks: raw.clicks ?? undefined,
      costMicros: raw.costMicros ?? undefined,
      conversions: raw.conversions ?? undefined,
    });
  }
  return keywords;
}
