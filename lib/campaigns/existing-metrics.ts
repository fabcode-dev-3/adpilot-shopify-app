import { deriveMetrics, type RawMetrics } from "../google-ads/stats/derived";
import {
  deriveMetaMetrics,
  normalizeInsightRow,
  type MetaMetricTotals,
} from "../meta-ads/insights";

// ─────────────────────────────────────────────────────────────────────────────
// METRICS FOR CAMPAIGNS ALREADY ON THE AD ACCOUNT — one shape for both platforms.
//
// TRANSIENT. These are derived from a live read and handed back; nothing here
// writes. The arithmetic is the Stats pages' own (`deriveMetrics`,
// `deriveMetaMetrics`), so a figure here cannot disagree with the same
// campaign's Stats page.
//
// ABSENT IS NEVER ZERO. A campaign with no row in the window gets `null`, not a
// metrics object full of zeros: Google omits rows with no delivery and Meta
// returns none, so "no row" means "nothing reported", which is not a measurement
// of zero spend.
// ─────────────────────────────────────────────────────────────────────────────

export const EXISTING_METRICS_WINDOWS = [7, 14, 30] as const;
export type ExistingMetricsWindow = (typeof EXISTING_METRICS_WINDOWS)[number];

export function parseExistingWindow(value: unknown): ExistingMetricsWindow | null {
  return EXISTING_METRICS_WINDOWS.find((d) => d === value) ?? null;
}

export interface ExistingCampaignMetrics {
  spendMicros: number | null;
  impressions: number | null;
  clicks: number | null;
  /** Clicks ÷ impressions, a ratio 0–1. */
  ctr: number | null;
  cpcMicros: number | null;
  /** Google: conversions. Meta: purchases. The UI labels them per platform. */
  conversions: number | null;
  costPerConversionMicros: number | null;
  roas: number | null;
}

export function metricsFromGoogle(raw: RawMetrics): ExistingCampaignMetrics {
  const d = deriveMetrics(raw);
  return {
    spendMicros: raw.costMicros ?? null,
    impressions: raw.impressions ?? null,
    clicks: raw.clicks ?? null,
    ctr: d.ctr.value,
    cpcMicros: d.averageCpcMicros.value,
    conversions: raw.conversions ?? null,
    costPerConversionMicros: d.costPerConversionMicros.value,
    roas: d.roas.value,
  };
}

/**
 * Account-level Meta insights rows → metrics by campaign id. A row that cannot
 * be attributed (no id, bad dates) is dropped, never guessed at.
 */
export function metricsByMetaCampaign(rows: readonly unknown[]): Record<string, ExistingCampaignMetrics> {
  const out: Record<string, ExistingCampaignMetrics> = {};
  for (const raw of rows) {
    const row = normalizeInsightRow(raw, "campaign");
    if (!row) continue;
    const totals: MetaMetricTotals = {
      spendMicros: row.spendMicros,
      impressions: row.impressions,
      // A WINDOW row, so reach is real and not a sum of daily values.
      reach: row.reach,
      clicks: row.clicks,
      linkClicks: row.linkClicks,
      purchases: row.purchases,
      purchaseValueMicros: row.purchaseValueMicros,
    };
    const d = deriveMetaMetrics(totals);
    out[row.objectId] = {
      spendMicros: row.spendMicros,
      impressions: row.impressions,
      clicks: row.clicks,
      ctr: d.ctr,
      cpcMicros: d.cpcMicros,
      conversions: row.purchases,
      costPerConversionMicros: d.cpaMicros,
      roas: d.roas,
    };
  }
  return out;
}

// ── single-campaign detail: a daily series and a breakdown ──────────────────

/** One day, in the shape `PerformanceCharts` draws. A day nothing reported is simply absent. */
export interface DetailDay {
  dateKey: string;
  impressions: number | null;
  clicks: number | null;
  costMicros: number | null;
  conversions: number | null;
  conversionValueMicros: number | null;
}

/** An ad group (Google) or an ad set (Meta), with its window metrics. */
export interface BreakdownRow {
  id: string;
  name: string;
  status: string | null;
  metrics: ExistingCampaignMetrics;
}

export function metaDailySeries(rows: readonly unknown[]): DetailDay[] {
  const byDate = new Map<string, DetailDay>();
  for (const raw of rows) {
    const row = normalizeInsightRow(raw, "campaign");
    if (!row || row.dateStart !== row.dateStop) continue; // a daily row covers one day
    byDate.set(row.dateStart, {
      dateKey: row.dateStart,
      impressions: row.impressions,
      clicks: row.clicks,
      costMicros: row.spendMicros,
      conversions: row.purchases,
      conversionValueMicros: row.purchaseValueMicros,
    });
  }
  return [...byDate.values()].sort((a, b) => a.dateKey.localeCompare(b.dateKey));
}

/** Ad-set insights rows → breakdown rows, highest spend first. */
export function metaAdSetBreakdown(rows: readonly unknown[]): BreakdownRow[] {
  const out: BreakdownRow[] = [];
  for (const raw of rows) {
    const row = normalizeInsightRow(raw, "adset");
    if (!row) continue;
    const d = deriveMetaMetrics({
      spendMicros: row.spendMicros,
      impressions: row.impressions,
      reach: row.reach,
      clicks: row.clicks,
      linkClicks: row.linkClicks,
      purchases: row.purchases,
      purchaseValueMicros: row.purchaseValueMicros,
    });
    out.push({
      id: row.objectId,
      name: row.objectName ?? "(unnamed ad set)",
      status: null,
      metrics: {
        spendMicros: row.spendMicros,
        impressions: row.impressions,
        clicks: row.clicks,
        ctr: d.ctr,
        cpcMicros: d.cpcMicros,
        conversions: row.purchases,
        costPerConversionMicros: d.cpaMicros,
        roas: d.roas,
      },
    });
  }
  return out.sort((a, b) => (b.metrics.spendMicros ?? -1) - (a.metrics.spendMicros ?? -1));
}
