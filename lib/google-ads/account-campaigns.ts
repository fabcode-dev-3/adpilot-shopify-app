import { searchGoogleAds } from "./api";
import { rawMetricsFromGaql } from "./stats/sync";
import { gaqlBetween, type StatsWindow } from "./stats/window";
import type { DailyRow } from "./stats/summary";
import {
  metricsFromGoogle,
  type BreakdownRow,
  type DetailDay,
  type ExistingCampaignMetrics,
  type ExistingMetricsWindow,
} from "../campaigns/existing-metrics";

// ─────────────────────────────────────────────────────────────────────────────
// THE CAMPAIGNS ALREADY ON THE MERCHANT'S GOOGLE ADS ACCOUNT.
//
// A READ, and TRANSIENT. §3.5.2 classes live campaign status as never stored,
// and "whole campaign objects" as AVOID, so this returns a small derived row to
// the caller and keeps nothing. No metric is selected — metrics are a different
// read with a different retention answer.
//
// REMOVED campaigns are excluded in the GAQL: they are permanent tombstones and
// listing them would present a deleted campaign as one to manage.
//
// A failed read is reported as one. It is never an empty list, because "we could
// not ask" and "this account has no campaigns" must not look the same.
// ─────────────────────────────────────────────────────────────────────────────

export const ACCOUNT_CAMPAIGN_LIMIT = 200;

export interface AccountCampaign {
  /** Google's campaign id — a resource id, configuration not secret. */
  id: string;
  name: string;
  /** ENABLED / PAUSED / UNKNOWN… exactly as Google reports it now. */
  status: string;
  /** SEARCH / SHOPPING / PERFORMANCE_MAX… */
  channelType: string | null;
  dailyBudgetMicros: number | null;
}

function micros(value: unknown): number | null {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : typeof value === "number" ? value : null;
  return n !== null && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** Pure. Rows without a usable numeric id are dropped, never invented. */
export function parseAccountCampaigns(rows: readonly unknown[]): AccountCampaign[] {
  const out: AccountCampaign[] = [];
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const r = row as {
      campaign?: { id?: unknown; name?: unknown; status?: unknown; advertisingChannelType?: unknown };
      campaignBudget?: { amountMicros?: unknown };
    };
    const id = r.campaign?.id;
    const idText = typeof id === "string" ? id : typeof id === "number" ? String(id) : null;
    if (idText === null || !/^\d{1,20}$/.test(idText)) continue;
    out.push({
      id: idText,
      name: typeof r.campaign?.name === "string" && r.campaign.name.trim() ? r.campaign.name : "(unnamed campaign)",
      status: typeof r.campaign?.status === "string" ? r.campaign.status : "UNKNOWN",
      channelType:
        typeof r.campaign?.advertisingChannelType === "string" ? r.campaign.advertisingChannelType : null,
      dailyBudgetMicros: micros(r.campaignBudget?.amountMicros),
    });
  }
  return out;
}

export type AccountCampaignsResult =
  | { ok: true; campaigns: AccountCampaign[]; truncated: boolean }
  | { ok: false; message: string; code: string };

export async function listAccountCampaigns(input: {
  workspaceId: string;
  customerId: string;
}): Promise<AccountCampaignsResult> {
  if (!/^\d{1,20}$/.test(input.customerId)) {
    return { ok: false, code: "bad_customer_id", message: "The saved Google Ads account id is not usable." };
  }
  const found = await searchGoogleAds(
    { workspaceId: input.workspaceId },
    {
      customerId: input.customerId,
      query:
        "SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, " +
        "campaign_budget.amount_micros FROM campaign " +
        "WHERE campaign.status != 'REMOVED' " +
        `ORDER BY campaign.id LIMIT ${ACCOUNT_CAMPAIGN_LIMIT}`,
    },
  );
  if (!found.ok) return { ok: false, code: found.classified.code, message: found.message };
  const campaigns = parseAccountCampaigns(found.value.results);
  return {
    ok: true,
    campaigns,
    // A next page, or a full page, means there may be more than we show.
    truncated: found.value.nextPageToken !== null || found.value.results.length >= ACCOUNT_CAMPAIGN_LIMIT,
  };
}

// ── metrics, a separate read ────────────────────────────────────────────────
//
// SEPARATE from the listing so a metrics failure never costs the merchant the
// list. `DURING LAST_N_DAYS` is Google's own window in the ACCOUNT's timezone
// (it ends yesterday), so no date arithmetic of ours can be off by a zone.
// No date segment is selected, so Google aggregates one row per campaign.
// A campaign with no delivery in the window has no row, and gets no entry here.

const GAQL_WINDOW: Readonly<Record<ExistingMetricsWindow, string>> = {
  7: "LAST_7_DAYS",
  14: "LAST_14_DAYS",
  30: "LAST_30_DAYS",
};

export type AccountMetricsResult =
  | { ok: true; byCampaign: Record<string, ExistingCampaignMetrics> }
  | { ok: false; message: string; code: string };

export async function readAccountCampaignMetrics(input: {
  workspaceId: string;
  customerId: string;
  days: ExistingMetricsWindow;
}): Promise<AccountMetricsResult> {
  if (!/^\d{1,20}$/.test(input.customerId)) {
    return { ok: false, code: "bad_customer_id", message: "The saved Google Ads account id is not usable." };
  }
  const found = await searchGoogleAds(
    { workspaceId: input.workspaceId },
    {
      customerId: input.customerId,
      query:
        "SELECT campaign.id, metrics.impressions, metrics.clicks, metrics.cost_micros, " +
        "metrics.conversions, metrics.conversions_value FROM campaign " +
        `WHERE campaign.status != 'REMOVED' AND segments.date DURING ${GAQL_WINDOW[input.days]} ` +
        `ORDER BY campaign.id LIMIT ${ACCOUNT_CAMPAIGN_LIMIT}`,
    },
  );
  if (!found.ok) return { ok: false, code: found.classified.code, message: found.message };
  const byCampaign: Record<string, ExistingCampaignMetrics> = {};
  for (const result of found.value.results) {
    const row = result as { campaign?: { id?: unknown }; metrics?: Parameters<typeof rawMetricsFromGaql>[0] };
    const id = row.campaign?.id;
    const idText = typeof id === "string" ? id : typeof id === "number" ? String(id) : null;
    if (idText === null || !/^\d{1,20}$/.test(idText)) continue;
    byCampaign[idText] = metricsFromGoogle(rawMetricsFromGaql(row.metrics));
  }
  return { ok: true, byCampaign };
}

// ── one campaign in detail: daily series + ad groups ────────────────────────
//
// Two reads, reported separately so one failing never hides the other. The
// campaign id is validated as digits before it enters GAQL, and the customer is
// already named in the request path, so a campaign outside the connected
// account cannot be reached. Ad groups with no delivery in the window have no
// row, which is "nothing reported", not zero.

export interface GoogleCampaignDetail {
  series: { ok: true; days: DetailDay[] } | { ok: false; message: string };
  adGroups: { ok: true; rows: BreakdownRow[] } | { ok: false; message: string };
}

type GaqlMetrics = Parameters<typeof rawMetricsFromGaql>[0];

export async function readGoogleCampaignDetail(input: {
  workspaceId: string;
  customerId: string;
  campaignId: string;
  days: ExistingMetricsWindow;
}): Promise<GoogleCampaignDetail> {
  const { workspaceId, customerId, campaignId, days } = input;
  if (!/^\d{1,20}$/.test(customerId) || !/^\d{1,20}$/.test(campaignId)) {
    const bad = { ok: false as const, message: "That campaign id is not usable." };
    return { series: bad, adGroups: bad };
  }
  const during = `segments.date DURING ${GAQL_WINDOW[days]}`;
  const metricCols =
    "metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.conversions_value";

  const [daily, groups] = await Promise.all([
    searchGoogleAds(
      { workspaceId },
      {
        customerId,
        query:
          `SELECT segments.date, ${metricCols} FROM campaign ` +
          `WHERE campaign.id = ${campaignId} AND ${during} ORDER BY segments.date LIMIT 400`,
      },
    ),
    searchGoogleAds(
      { workspaceId },
      {
        customerId,
        query:
          `SELECT ad_group.id, ad_group.name, ad_group.status, ${metricCols} FROM ad_group ` +
          `WHERE campaign.id = ${campaignId} AND ad_group.status != 'REMOVED' AND ${during} ` +
          "ORDER BY metrics.cost_micros DESC LIMIT 50",
      },
    ),
  ]);

  const series: GoogleCampaignDetail["series"] = !daily.ok
    ? { ok: false, message: daily.message }
    : {
        ok: true,
        days: daily.value.results.flatMap((result) => {
          const row = result as { segments?: { date?: unknown }; metrics?: GaqlMetrics };
          const dateKey = row.segments?.date;
          if (typeof dateKey !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return [];
          const raw = rawMetricsFromGaql(row.metrics);
          return [
            {
              dateKey,
              impressions: raw.impressions ?? null,
              clicks: raw.clicks ?? null,
              costMicros: raw.costMicros ?? null,
              conversions: raw.conversions ?? null,
              conversionValueMicros: raw.conversionValueMicros ?? null,
            },
          ];
        }),
      };

  const adGroups: GoogleCampaignDetail["adGroups"] = !groups.ok
    ? { ok: false, message: groups.message }
    : {
        ok: true,
        rows: groups.value.results.flatMap((result) => {
          const row = result as {
            adGroup?: { id?: unknown; name?: unknown; status?: unknown };
            metrics?: GaqlMetrics;
          };
          const id = row.adGroup?.id;
          const idText = typeof id === "string" ? id : typeof id === "number" ? String(id) : null;
          if (idText === null || !/^\d{1,20}$/.test(idText)) return [];
          return [
            {
              id: idText,
              name: typeof row.adGroup?.name === "string" ? row.adGroup.name : "(unnamed ad group)",
              status: typeof row.adGroup?.status === "string" ? row.adGroup.status : null,
              metrics: metricsFromGoogle(rawMetricsFromGaql(row.metrics)),
            },
          ];
        }),
      };

  return { series, adGroups };
}

// ── inputs for an on-demand report: daily rows + spend-ranked keywords ─────
//
// The SAME rows `fetchDailyMetrics` / `fetchTopKeywords` read for a campaign
// AutoAds AI launched, but returned to the caller and never stored. The window is
// the Stats pages' own (`resolveWindow`: complete days, ending yesterday, in the
// account's timezone), so a report here cannot disagree with a Stats page.

export interface ReportKeyword {
  text: string;
  matchType: string;
  impressions?: number;
  clicks?: number;
  costMicros?: number;
  conversions?: number;
}

export type GoogleReportInputs =
  | { ok: true; daily: DailyRow[]; keywords: ReportKeyword[] | null }
  | { ok: false; message: string; code: string };

export async function readGoogleReportInputs(input: {
  workspaceId: string;
  customerId: string;
  campaignId: string;
  window: StatsWindow;
}): Promise<GoogleReportInputs> {
  const { workspaceId, customerId, campaignId, window } = input;
  if (!/^\d{1,20}$/.test(customerId) || !/^\d{1,20}$/.test(campaignId)) {
    return { ok: false, code: "bad_id", message: "That campaign id is not usable." };
  }
  const [daily, kw] = await Promise.all([
    searchGoogleAds(
      { workspaceId },
      {
        customerId,
        query:
          "SELECT segments.date, metrics.impressions, metrics.clicks, metrics.cost_micros, " +
          "metrics.conversions, metrics.conversions_value FROM campaign " +
          `WHERE campaign.id = ${campaignId} AND ${gaqlBetween(window)} ORDER BY segments.date LIMIT 400`,
      },
    ),
    searchGoogleAds(
      { workspaceId },
      {
        customerId,
        query:
          "SELECT ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, " +
          "metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions " +
          `FROM keyword_view WHERE campaign.id = ${campaignId} AND ${gaqlBetween(window)} ` +
          "ORDER BY metrics.cost_micros DESC LIMIT 25",
      },
    ),
  ]);
  if (!daily.ok) return { ok: false, code: daily.classified.code, message: daily.message };

  const rows: DailyRow[] = [];
  const seen = new Set<string>();
  for (const result of daily.value.results) {
    const row = result as { segments?: { date?: unknown }; metrics?: GaqlMetrics };
    const dateKey = row.segments?.date;
    if (typeof dateKey !== "string" || seen.has(dateKey)) continue;
    seen.add(dateKey);
    rows.push({ dateKey, ...rawMetricsFromGaql(row.metrics) });
  }
  rows.sort((a, b) => a.dateKey.localeCompare(b.dateKey));

  // A failed keyword read is `null` — "not read", which the advice layer SKIPS
  // with a reason. It is never an empty list, which would read as "no keywords".
  let keywords: ReportKeyword[] | null = null;
  if (kw.ok) {
    keywords = [];
    for (const result of kw.value.results) {
      const row = result as {
        adGroupCriterion?: { keyword?: { text?: unknown; matchType?: unknown } };
        metrics?: GaqlMetrics;
      };
      const text = row.adGroupCriterion?.keyword?.text;
      if (typeof text !== "string" || !text.trim()) continue;
      const raw = rawMetricsFromGaql(row.metrics);
      keywords.push({
        text: text.trim(),
        matchType:
          typeof row.adGroupCriterion?.keyword?.matchType === "string" ? row.adGroupCriterion.keyword.matchType : "UNSPECIFIED",
        impressions: raw.impressions ?? undefined,
        clicks: raw.clicks ?? undefined,
        costMicros: raw.costMicros ?? undefined,
        conversions: raw.conversions ?? undefined,
      });
    }
  }
  return { ok: true, daily: rows, keywords };
}

// ── one campaign's header: name, status, type, budget ──────────────────────
//
// For the Assistant's context. A READ, TRANSIENT, one row. A REMOVED campaign
// is returned (with that status) rather than hidden, so a question about one
// can be answered truthfully instead of being "not found".

export interface GoogleCampaignHeader {
  name: string;
  status: string;
  channelType: string | null;
  dailyBudgetMicros: number | null;
  budgetShared: boolean;
}

export type GoogleCampaignHeaderResult =
  | { ok: true; header: GoogleCampaignHeader | null }
  | { ok: false; message: string; code: string };

export async function readGoogleCampaignHeader(input: {
  workspaceId: string;
  customerId: string;
  campaignId: string;
}): Promise<GoogleCampaignHeaderResult> {
  if (!/^\d{1,20}$/.test(input.customerId) || !/^\d{1,20}$/.test(input.campaignId)) {
    return { ok: false, code: "bad_id", message: "That campaign id is not usable." };
  }
  const found = await searchGoogleAds(
    { workspaceId: input.workspaceId },
    {
      customerId: input.customerId,
      query:
        "SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, " +
        "campaign_budget.amount_micros, campaign_budget.explicitly_shared FROM campaign " +
        `WHERE campaign.id = ${input.campaignId} LIMIT 1`,
    },
  );
  if (!found.ok) return { ok: false, code: found.classified.code, message: found.message };
  const row = found.value.results[0] as
    | {
        campaign?: { name?: unknown; status?: unknown; advertisingChannelType?: unknown };
        campaignBudget?: { amountMicros?: unknown; explicitlyShared?: unknown };
      }
    | undefined;
  if (!row) return { ok: true, header: null };
  const micros = row.campaignBudget?.amountMicros;
  const n = typeof micros === "string" && /^\d+$/.test(micros) ? Number(micros) : typeof micros === "number" ? micros : null;
  return {
    ok: true,
    header: {
      name: typeof row.campaign?.name === "string" && row.campaign.name.trim() ? row.campaign.name : "(unnamed campaign)",
      status: typeof row.campaign?.status === "string" ? row.campaign.status : "UNKNOWN",
      channelType: typeof row.campaign?.advertisingChannelType === "string" ? row.campaign.advertisingChannelType : null,
      dailyBudgetMicros: n !== null && Number.isSafeInteger(n) && n > 0 ? n : null,
      budgetShared: row.campaignBudget?.explicitlyShared !== false,
    },
  };
}
