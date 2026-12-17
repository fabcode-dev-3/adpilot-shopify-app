import { searchGoogleAds } from "../api";
import { gaqlBetween, type StatsWindow } from "./window";
import { deriveMetrics, type DerivedMetrics, type RawMetrics } from "./derived";
import { rawMetricsFromGaql, type MetricsBlock } from "./sync";

// ─────────────────────────────────────────────────────────────────────────────
// LIVE, READ-ONLY, PER-ENTITY GOOGLE ADS METRICS — keywords, ad groups, ads.
//
// The assistant's answer to "which keywords get the most clicks" or "which ad
// group performs best" needs figures this app has never stored: the saved
// reports hold campaign days plus a spend-ranked top 25 keywords, and nothing at
// ad-group or ad grain (see `sync.ts`). So these are LIVE reads, made only when
// a question needs them (`lib/assistant/intel/plan.ts`), one query each.
//
// ── THE DATA POLICY ──
//
//   · TRANSIENT. The rows are read, derived and returned; NOTHING HERE WRITES.
//     Per-ad metrics and `ad_strength` are TRANSIENT in §3.5.2, and the same
//     read-derive-discard rule is applied to all three grains.
//   · The ONE metered door. Every read goes through `searchGoogleAds` →
//     `callGoogleAds`: the per-workspace rate limit, the cost reservation, this
//     workspace's own credential and the timeout. There is no second client.
//   · READ ONLY. This module imports no mutate function (a static test pins it).
//   · NO SEARCH TERMS. `search_term_view` is never queried (D8 / V4).
//   · Bounded: every query carries a LIMIT and a date window.
//
// ── A ROW GOOGLE DID NOT RETURN IS NOT A ZERO ──
//
// A metrics report filtered by date omits entities with no activity in the
// window. So the rows here are "entities with activity"; a caller that knows the
// full structure (AutoAds AI's saved ad groups / ads) reports the rest as "no
// activity reported", never as 0.
// ─────────────────────────────────────────────────────────────────────────────

export const MAX_ENTITY_ROWS = 200;

export interface EntityMetrics {
  raw: RawMetrics;
  derived: DerivedMetrics;
}

export interface KeywordMetricRow extends EntityMetrics {
  text: string;
  matchType: string | null;
  adGroupName: string | null;
  status: string | null;
}

export interface AdGroupMetricRow extends EntityMetrics {
  name: string;
  status: string | null;
}

export interface AdMetricRow extends EntityMetrics {
  /** Google's ad id — for matching to AutoAds AI's own ad rows ONLY; never shown. */
  googleAdId: string;
  adGroupName: string | null;
  status: string | null;
  adStrength: string | null;
}

export type EntityReadResult<T> =
  | { ok: true; rows: T[]; truncated: boolean }
  | { ok: false; code: string; message: string };

export interface EntityReadInput {
  workspaceId: string;
  customerId: string;
  googleCampaignId: string;
  window: StatsWindow;
  limit?: number;
}

const DIGITS = /^\d{1,20}$/;

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function withDerived(raw: RawMetrics): EntityMetrics {
  return { raw, derived: deriveMetrics(raw) };
}

/**
 * One bounded GAQL read. The ids are validated as digits BEFORE they are placed
 * in a query — they come from this workspace's own rows, never from a model or a
 * request — so nothing can be injected into the WHERE clause.
 */
async function run<T>(
  input: EntityReadInput,
  build: (campaignId: string, limit: number) => string,
  map: (row: Record<string, unknown>) => T | null,
): Promise<EntityReadResult<T>> {
  if (!DIGITS.test(input.customerId) || !DIGITS.test(input.googleCampaignId)) {
    return { ok: false, code: "invalid_request", message: "This campaign's Google Ads identifiers are not usable, so nothing was read." };
  }
  const limit = Math.min(Math.max(Math.round(input.limit ?? MAX_ENTITY_ROWS), 1), MAX_ENTITY_ROWS);
  const result = await searchGoogleAds(
    { workspaceId: input.workspaceId },
    { customerId: input.customerId, query: build(input.googleCampaignId, limit) },
  );
  if (!result.ok) return { ok: false, code: result.classified.code, message: result.message };
  const rows: T[] = [];
  for (const row of result.value.results) {
    const mapped = map(row);
    if (mapped) rows.push(mapped);
  }
  return { ok: true, rows, truncated: result.value.results.length >= limit };
}

const METRIC_FIELDS =
  "metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.conversions_value";

export function keywordMetricsQuery(campaignId: string, window: StatsWindow, limit: number): string {
  return (
    "SELECT ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.status, " +
    `ad_group.name, ${METRIC_FIELDS} FROM keyword_view ` +
    `WHERE campaign.id = ${campaignId} AND ${gaqlBetween(window)} AND ad_group_criterion.status != 'REMOVED' ` +
    `ORDER BY metrics.clicks DESC LIMIT ${limit}`
  );
}

export function adGroupMetricsQuery(campaignId: string, window: StatsWindow, limit: number): string {
  return (
    `SELECT ad_group.name, ad_group.status, ${METRIC_FIELDS} FROM ad_group ` +
    `WHERE campaign.id = ${campaignId} AND ${gaqlBetween(window)} AND ad_group.status != 'REMOVED' ` +
    `ORDER BY metrics.impressions DESC LIMIT ${limit}`
  );
}

export function adMetricsQuery(campaignId: string, window: StatsWindow, limit: number): string {
  return (
    "SELECT ad_group.name, ad_group_ad.ad.id, ad_group_ad.status, ad_group_ad.ad_strength, " +
    `${METRIC_FIELDS} FROM ad_group_ad ` +
    `WHERE campaign.id = ${campaignId} AND ${gaqlBetween(window)} AND ad_group_ad.status != 'REMOVED' ` +
    `ORDER BY metrics.impressions DESC LIMIT ${limit}`
  );
}

type Row = {
  adGroupCriterion?: { keyword?: { text?: unknown; matchType?: unknown }; status?: unknown };
  adGroup?: { name?: unknown; status?: unknown };
  adGroupAd?: { ad?: { id?: unknown }; status?: unknown; adStrength?: unknown };
  metrics?: MetricsBlock;
};

export function readKeywordMetrics(input: EntityReadInput): Promise<EntityReadResult<KeywordMetricRow>> {
  return run(
    input,
    (id, limit) => keywordMetricsQuery(id, input.window, limit),
    (raw) => {
      const row = raw as Row;
      const text = str(row.adGroupCriterion?.keyword?.text);
      if (!text) return null;
      return {
        text,
        matchType: str(row.adGroupCriterion?.keyword?.matchType),
        adGroupName: str(row.adGroup?.name),
        status: str(row.adGroupCriterion?.status),
        ...withDerived(rawMetricsFromGaql(row.metrics)),
      };
    },
  );
}

export function readAdGroupMetrics(input: EntityReadInput): Promise<EntityReadResult<AdGroupMetricRow>> {
  return run(
    input,
    (id, limit) => adGroupMetricsQuery(id, input.window, limit),
    (raw) => {
      const row = raw as Row;
      const name = str(row.adGroup?.name);
      if (!name) return null;
      return { name, status: str(row.adGroup?.status), ...withDerived(rawMetricsFromGaql(row.metrics)) };
    },
  );
}

export function readAdMetrics(input: EntityReadInput): Promise<EntityReadResult<AdMetricRow>> {
  return run(
    input,
    (id, limit) => adMetricsQuery(id, input.window, limit),
    (raw) => {
      const row = raw as Row;
      const id = row.adGroupAd?.ad?.id;
      const googleAdId = typeof id === "string" || typeof id === "number" ? String(id) : null;
      if (!googleAdId) return null;
      return {
        googleAdId,
        adGroupName: str(row.adGroup?.name),
        status: str(row.adGroupAd?.status),
        adStrength: str(row.adGroupAd?.adStrength),
        ...withDerived(rawMetricsFromGaql(row.metrics)),
      };
    },
  );
}
