import {
  datesInRange,
  deriveMetaMetrics,
  sumDailyMetrics,
  windowRange,
  type MetaMetricTotals,
  type MetaStatsWindow,
} from "./insights";

// ─────────────────────────────────────────────────────────────────────────────
// THE META STATS VIEW, from SAVED rows only. **PURE.**
//
// Nothing here calls Meta. The window is anchored on the LAST REFRESH's own
// "today" (in the ad account's timezone), not on the viewer's clock, so the
// same saved rows always produce the same figures.
//
// Every figure is a value or `null` with a reason. A metric Meta did not report
// is never shown as 0.
// ─────────────────────────────────────────────────────────────────────────────

/** Older than this, the figures are flagged as stale. */
export const META_STATS_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

export interface InsightRowInput extends MetaMetricTotals {
  level: string;
  grain: string;
  objectId: string;
  objectName: string | null;
  parentId: string | null;
  parentName: string | null;
  periodKey: string;
  since: string;
  until: string;
}

export interface SyncInput {
  attemptedAt: Date | string;
  fetchedAt: Date | string | null;
  outcome: "complete" | "partial" | "failed";
  failures: { part: string; code: string }[];
  truncated: boolean;
  until: string | null;
  currencyCode: string | null;
  timeZone: string | null;
  effectiveStatus: string | null;
}

export type MetaMetricKey =
  | "spend"
  | "impressions"
  | "reach"
  | "clicks"
  | "ctr"
  | "cpc"
  | "conversions"
  | "cpa"
  | "roas"
  | "frequency"
  | "cpm";

export interface MetaMetricTile {
  key: MetaMetricKey;
  label: string;
  /** Micros for money, a ratio for CTR, a multiple for ROAS/frequency, else a count. */
  value: number | null;
  kind: "money" | "count" | "percent" | "multiple";
  /** Why there is no value. Null when there is one. */
  reason: string | null;
}

export interface MetaObjectPerformance {
  objectId: string;
  name: string | null;
  parentName: string | null;
  spendMicros: number | null;
  impressions: number | null;
  clicks: number | null;
  ctr: number | null;
  cpcMicros: number | null;
  purchases: number | null;
  cpaMicros: number | null;
  roas: number | null;
}

export interface MetaTrendPoint {
  dateKey: string;
  /** Null = no row saved for that day (Meta returns no row for a day with no delivery). */
  spendMicros: number | null;
  clicks: number | null;
}

export type MetaStatsState = "never_refreshed" | "failed_no_data" | "ready";

export interface MetaStatsView {
  state: MetaStatsState;
  days: MetaStatsWindow;
  since: string | null;
  until: string | null;
  currencyCode: string | null;
  timeZone: string | null;
  fetchedAt: string | null;
  attemptedAt: string | null;
  stale: boolean;
  /** The last refresh did not complete — which parts, in words. */
  partial: string[];
  lastRefreshFailed: boolean;
  /** No delivery at all in the window (a complete read with no rows). */
  noDelivery: boolean;
  /** Reach came from a window row (true) or is unavailable (false). */
  reachAvailable: boolean;
  effectiveStatus: string | null;
  tiles: MetaMetricTile[];
  trend: MetaTrendPoint[];
  adSets: MetaObjectPerformance[];
  ads: MetaObjectPerformance[];
}

const PART_LABEL: Readonly<Record<string, string>> = {
  status: "the live campaign status",
  daily_campaign: "the daily campaign figures",
  daily_adset: "the ad-set figures",
  daily_ad: "the ad figures",
  window_7d: "reach for the last 7 days",
  window_14d: "reach for the last 14 days",
  window_30d: "reach for the last 30 days",
  account: "the ad account's currency and timezone",
  insights: "Meta's reporting",
};

function describePart(failure: { part: string; code: string }): string {
  const what = PART_LABEL[failure.part] ?? failure.part;
  return failure.code === "truncated" ? `${what} (more rows than one refresh reads)` : what;
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function performance(rows: readonly InsightRowInput[]): MetaObjectPerformance[] {
  const byObject = new Map<string, InsightRowInput[]>();
  for (const row of rows) {
    const list = byObject.get(row.objectId) ?? [];
    list.push(row);
    byObject.set(row.objectId, list);
  }
  return [...byObject.entries()]
    .map(([objectId, list]) => {
      const totals = sumDailyMetrics(list);
      const derived = deriveMetaMetrics(totals);
      // The most recent name wins — a rename in Ads Manager shows the new one.
      const latest = [...list].sort((a, b) => (a.since < b.since ? 1 : -1))[0];
      return {
        objectId,
        name: latest.objectName,
        parentName: latest.parentName,
        spendMicros: totals.spendMicros,
        impressions: totals.impressions,
        clicks: totals.clicks,
        ctr: derived.ctr,
        cpcMicros: derived.cpcMicros,
        purchases: totals.purchases,
        cpaMicros: derived.cpaMicros,
        roas: derived.roas,
      };
    })
    .sort((a, b) => (b.spendMicros ?? -1) - (a.spendMicros ?? -1));
}

export function buildMetaStatsView(input: {
  days: MetaStatsWindow;
  sync: SyncInput | null;
  rows: readonly InsightRowInput[];
  now: Date;
}): MetaStatsView {
  const { days, sync, now } = input;
  const empty: MetaStatsView = {
    state: "never_refreshed",
    days,
    since: null,
    until: null,
    currencyCode: sync?.currencyCode ?? null,
    timeZone: sync?.timeZone ?? null,
    fetchedAt: iso(sync?.fetchedAt),
    attemptedAt: iso(sync?.attemptedAt),
    stale: false,
    partial: [],
    lastRefreshFailed: sync?.outcome === "failed",
    noDelivery: false,
    reachAvailable: false,
    effectiveStatus: sync?.effectiveStatus ?? null,
    tiles: [],
    trend: [],
    adSets: [],
    ads: [],
  };

  if (!sync) return empty;
  if (!sync.fetchedAt || !sync.until) return { ...empty, state: "failed_no_data" };

  const { since, until } = windowRange(days, sync.until);
  const inWindow = (row: InsightRowInput) => row.grain === "day" && row.since >= since && row.since <= until;
  const daily = input.rows.filter(inWindow);
  const campaignDaily = daily.filter((row) => row.level === "campaign");
  const windowRow = input.rows.find(
    (row) => row.grain === "window" && row.level === "campaign" && row.periodKey === `last_${days}d` && row.until === until,
  );

  // The window row is Meta's own total for the window — it is the only source of
  // reach. Without it, totals are the sum of the saved days and reach is absent.
  const totals: MetaMetricTotals = windowRow
    ? {
        spendMicros: windowRow.spendMicros,
        impressions: windowRow.impressions,
        reach: windowRow.reach,
        clicks: windowRow.clicks,
        linkClicks: windowRow.linkClicks,
        purchases: windowRow.purchases,
        purchaseValueMicros: windowRow.purchaseValueMicros,
      }
    : sumDailyMetrics(campaignDaily);
  const derived = deriveMetaMetrics(totals);

  const noDelivery = campaignDaily.length === 0 && !windowRow && sync.outcome === "complete";
  const delivered = (totals.impressions ?? 0) > 0;

  const why = {
    noDelivery: "No delivery in this window",
    noImpressions: "No impressions in this window",
    noClicks: "No clicks in this window",
    noPurchases: "Meta reported no purchase events in this window",
    noValue: "Meta reported no purchase value — check the Pixel sends a value with the purchase event",
    noSpend: "No spend in this window",
    noReach: windowRow ? "Meta did not report reach for this window" : "Reach was not read in the last refresh",
  };

  const reasonFor = (value: number | null, fallback: string): string | null =>
    value !== null ? null : noDelivery ? why.noDelivery : fallback;

  const tiles: MetaMetricTile[] = [
    { key: "spend", label: "Spend", value: totals.spendMicros, kind: "money", reason: reasonFor(totals.spendMicros, why.noSpend) },
    { key: "impressions", label: "Impressions", value: totals.impressions, kind: "count", reason: reasonFor(totals.impressions, why.noImpressions) },
    { key: "reach", label: "Reach", value: totals.reach, kind: "count", reason: reasonFor(totals.reach, why.noReach) },
    { key: "clicks", label: "Clicks", value: totals.clicks, kind: "count", reason: reasonFor(totals.clicks, why.noClicks) },
    { key: "ctr", label: "CTR", value: derived.ctr, kind: "percent", reason: reasonFor(derived.ctr, delivered ? why.noClicks : why.noImpressions) },
    { key: "cpc", label: "CPC", value: derived.cpcMicros, kind: "money", reason: reasonFor(derived.cpcMicros, why.noClicks) },
    { key: "conversions", label: "Conversions", value: totals.purchases, kind: "count", reason: reasonFor(totals.purchases, why.noPurchases) },
    { key: "cpa", label: "CPA", value: derived.cpaMicros, kind: "money", reason: reasonFor(derived.cpaMicros, why.noPurchases) },
    { key: "roas", label: "ROAS", value: derived.roas, kind: "multiple", reason: reasonFor(derived.roas, totals.purchases ? why.noValue : why.noPurchases) },
    { key: "frequency", label: "Frequency", value: derived.frequency, kind: "multiple", reason: reasonFor(derived.frequency, why.noReach) },
    { key: "cpm", label: "CPM", value: derived.cpmMicros, kind: "money", reason: reasonFor(derived.cpmMicros, why.noImpressions) },
  ];

  const byDay = new Map(campaignDaily.map((row) => [row.since, row]));
  const trend = datesInRange(since, until).map((dateKey) => {
    const row = byDay.get(dateKey);
    return { dateKey, spendMicros: row?.spendMicros ?? null, clicks: row?.clicks ?? null };
  });

  const fetchedAt = iso(sync.fetchedAt);
  return {
    ...empty,
    state: "ready",
    since,
    until,
    fetchedAt,
    stale: fetchedAt !== null && now.getTime() - new Date(fetchedAt).getTime() > META_STATS_STALE_AFTER_MS,
    partial: sync.outcome === "partial" ? sync.failures.map(describePart) : [],
    noDelivery,
    reachAvailable: Boolean(windowRow && windowRow.reach !== null),
    tiles,
    trend,
    adSets: performance(daily.filter((row) => row.level === "adset")),
    ads: performance(daily.filter((row) => row.level === "ad")),
  };
}
