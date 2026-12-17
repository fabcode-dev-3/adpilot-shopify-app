import { findGoogleConnection, findMetaConnection } from "../db/repo/connections";
import { listCampaigns } from "../db/repo/campaigns";
import { listMetaCampaigns } from "../db/repo/meta-campaigns";
import {
  listAccountCampaigns,
  readAccountCampaignMetrics,
  readGoogleCampaignDetail,
  readGoogleCampaignHeader,
} from "../google-ads/account-campaigns";
import {
  listAdAccountCampaigns,
  readAccountCampaignInsights,
  readAdAccount,
  readCampaignInsightsPreset,
  readMetaCampaignBudget,
  readMetaCampaignHeader,
  readMetaCampaignStatus,
} from "../meta-ads/api";
import { buildMetaExistingReport, type ExistingReport } from "./existing-report";
import { META_INSIGHT_FIELDS } from "../meta-ads/insights";
import {
  metricsByMetaCampaign,
  metricsFromGoogle,
  type BreakdownRow,
  type DetailDay,
  type ExistingCampaignMetrics,
  type ExistingMetricsWindow,
} from "./existing-metrics";
import { sumMetrics } from "../google-ads/stats/derived";
import { minorUnitExponent } from "../meta-ads/budget";

// ─────────────────────────────────────────────────────────────────────────────
// LIVE READS FOR A CAMPAIGN THAT ALREADY EXISTS ON THE AD ACCOUNT — for the
// Assistant. They live HERE, not under `lib/assistant/`, because the Assistant is
// forbidden from importing a platform transport (its boundary test); it gets
// these through the port in `lib/assistant/external/sources.ts`.
//
// Everything is TRANSIENT: read, returned, never stored. Every read is the
// workspace's own credential through the one metered door per platform, and a
// campaign outside the connected account comes back as `notFound`, which is the
// same answer a nonexistent id gets.
// ─────────────────────────────────────────────────────────────────────────────

export interface ExistingHeader {
  name: string;
  /** The platform's own status word, exactly as reported now. */
  status: string;
  /** Google channel type or Meta objective, as the platform names it. */
  typeLabel: string | null;
  dailyBudgetMicros: number | null;
  /** Google only: a budget shared with other campaigns. */
  budgetShared: boolean;
  currencyCode: string | null;
}

export type ExistingHeaderResult =
  | { ok: true; header: ExistingHeader }
  | { ok: false; notFound: boolean; message: string };

const strip = (id: unknown) => String(id ?? "").replace(/^act_/, "");

export async function readExistingHeader(
  workspaceId: string,
  platform: "google" | "meta",
  campaignId: string,
): Promise<ExistingHeaderResult> {
  if (platform === "google") {
    const connection = await findGoogleConnection(workspaceId);
    if (!connection?.customerId) return { ok: false, notFound: false, message: "Google Ads is not connected." };
    const read = await readGoogleCampaignHeader({ workspaceId, customerId: connection.customerId, campaignId });
    if (!read.ok) return { ok: false, notFound: false, message: read.message };
    if (!read.header) return { ok: false, notFound: true, message: "That campaign was not found." };
    return {
      ok: true,
      header: {
        name: read.header.name,
        status: read.header.status,
        typeLabel: read.header.channelType,
        dailyBudgetMicros: read.header.dailyBudgetMicros,
        budgetShared: read.header.budgetShared,
        currencyCode: connection.currencyCode ?? null,
      },
    };
  }

  const connection = await findMetaConnection(workspaceId);
  if (!connection?.accessTokenEnc || !connection.adAccountId) {
    return { ok: false, notFound: false, message: "Meta is not connected." };
  }
  const read = await readMetaCampaignHeader(workspaceId, campaignId);
  if (!read.ok) return { ok: false, notFound: false, message: read.message };
  // The campaign must be on the connected ad account — otherwise it is "not found".
  if (strip(read.value.accountId) !== strip(connection.adAccountId)) {
    return { ok: false, notFound: true, message: "That campaign was not found." };
  }
  const minor = read.value.dailyBudgetMinorUnits;
  const currency = connection.currencyCode ?? null;
  let exponent = 2;
  try {
    exponent = minorUnitExponent(currency ?? "");
  } catch {
    exponent = -1;
  }
  return {
    ok: true,
    header: {
      name: read.value.name,
      status: read.value.status,
      typeLabel: read.value.objective,
      dailyBudgetMicros: minor !== null && exponent >= 0 ? Math.round((minor / 10 ** exponent) * 1_000_000) : null,
      budgetShared: false,
      currencyCode: currency,
    },
  };
}

export interface ExistingFacts {
  /** What the window covers, in words. */
  windowLabel: string;
  totals: ExistingCampaignMetrics;
  series: DetailDay[];
  breakdownLabel: "Ad groups" | "Ad sets";
  breakdown: BreakdownRow[];
  /** Part of the read that failed — never presented as "no data". */
  errors: string[];
  /** Meta only: the rule-based findings, advice only. Google needs an objective we do not have. */
  report: ExistingReport | null;
}

export type ExistingFactsResult = { ok: true; facts: ExistingFacts } | { ok: false; message: string };

export async function readExistingFacts(input: {
  workspaceId: string;
  platform: "google" | "meta";
  campaignId: string;
  days: ExistingMetricsWindow;
  /** The summary decision is the Assistant's; the report is asked not to call a model. */
}): Promise<ExistingFactsResult> {
  const { workspaceId, platform, campaignId, days } = input;

  if (platform === "google") {
    const connection = await findGoogleConnection(workspaceId);
    if (!connection?.customerId) return { ok: false, message: "Google Ads is not connected." };
    const detail = await readGoogleCampaignDetail({ workspaceId, customerId: connection.customerId, campaignId, days });
    const errors: string[] = [];
    if (!detail.series.ok) errors.push(`The daily figures could not be read: ${detail.series.message}`);
    if (!detail.adGroups.ok) errors.push(`The ad group figures could not be read: ${detail.adGroups.message}`);
    const series = detail.series.ok ? detail.series.days : [];
    const totals = sumMetrics(
      series.map((d) => ({
        impressions: d.impressions,
        clicks: d.clicks,
        costMicros: d.costMicros,
        conversions: d.conversions,
        conversionValueMicros: d.conversionValueMicros,
      })),
    );
    return {
      ok: true,
      facts: {
        windowLabel: `The last ${days} days, in the ad account's timezone, excluding today.`,
        totals: metricsFromGoogle(totals),
        series,
        breakdownLabel: "Ad groups",
        breakdown: detail.adGroups.ok ? detail.adGroups.rows : [],
        errors,
        report: null,
      },
    };
  }

  // Meta: the report builder already reads everything the rules need (daily
  // figures, a window row, ad sets). `withSummary: false` — the Assistant writes
  // its own answer, so no second model call is made for a summary.
  const built = await buildMetaExistingReport(
    workspaceId,
    campaignId,
    {
      now: () => new Date(),
      findConnection: findMetaConnection,
      readStatus: readMetaCampaignStatus,
      readAccount: readAdAccount,
      readBudget: readMetaCampaignBudget,
      readInsights: readCampaignInsightsPreset,
      summarize: async () => ({ ok: false, code: "unsupported", message: "", retryable: false }) as never,
    },
    { withSummary: false },
  );
  if (!built.ok) return { ok: false, message: built.message };
  const figures = built.report.figures;
  return {
    ok: true,
    facts: {
      windowLabel: built.report.windowLabel,
      totals: figures?.totals ?? {
        spendMicros: null, impressions: null, clicks: null, ctr: null,
        cpcMicros: null, conversions: null, costPerConversionMicros: null, roas: null,
      },
      series: figures?.series ?? [],
      breakdownLabel: "Ad sets",
      breakdown: figures?.breakdown ?? [],
      errors: built.report.caveats.filter((c) => /did not read/.test(c)),
      report: built.report,
    },
  };
}

// ── the whole list, for "what campaigns do I have?" ──────────────────────────
//
// One row per campaign on the connected ad account, with the window's figures
// when they could be read. TRANSIENT, like everything here. A failed metrics read
// never costs the list, and a failed list read is a stated failure — never an
// empty list.

export interface ExistingListRow {
  name: string;
  status: string;
  typeLabel: string | null;
  dailyBudgetMicros: number | null;
  /** True when this workspace launched it through AutoAds AI. */
  managedByAdsPilot: boolean;
  /** Null = no row in the window, which is NOT a measured zero. */
  metrics: ExistingCampaignMetrics | null;
}

export type ExistingListResult =
  | {
      ok: true;
      currencyCode: string | null;
      truncated: boolean;
      windowDays: ExistingMetricsWindow;
      rows: ExistingListRow[];
      /** Why figures are missing, when the list read but the metrics did not. */
      metricsError: string | null;
    }
  | { ok: false; message: string };

const META_PRESET_FOR = { 7: "last_7d", 14: "last_14d", 30: "last_30d" } as const;

export async function readExistingList(input: {
  workspaceId: string;
  platform: "google" | "meta";
  days: ExistingMetricsWindow;
}): Promise<ExistingListResult> {
  const { workspaceId, platform, days } = input;

  if (platform === "google") {
    const connection = await findGoogleConnection(workspaceId);
    if (!connection?.customerId) return { ok: false, message: "Google Ads is not connected." };
    const [live, ours, metrics] = await Promise.all([
      listAccountCampaigns({ workspaceId, customerId: connection.customerId }),
      listCampaigns(workspaceId, 200),
      readAccountCampaignMetrics({ workspaceId, customerId: connection.customerId, days }),
    ]);
    if (!live.ok) return { ok: false, message: live.message };
    const ourIds = new Set(ours.map((c) => c.googleCampaignId));
    return {
      ok: true,
      currencyCode: connection.currencyCode ?? null,
      truncated: live.truncated,
      windowDays: days,
      metricsError: metrics.ok ? null : metrics.message,
      rows: live.campaigns.map((c) => ({
        name: c.name,
        status: c.status,
        typeLabel: c.channelType,
        dailyBudgetMicros: c.dailyBudgetMicros,
        managedByAdsPilot: ourIds.has(c.id),
        metrics: metrics.ok ? (metrics.byCampaign[c.id] ?? null) : null,
      })),
    };
  }

  const connection = await findMetaConnection(workspaceId);
  if (!connection?.accessTokenEnc || !connection.adAccountId) return { ok: false, message: "Meta is not connected." };
  const [live, ours, insights] = await Promise.all([
    listAdAccountCampaigns(workspaceId, connection.adAccountId),
    listMetaCampaigns(workspaceId, 200),
    readAccountCampaignInsights(workspaceId, connection.adAccountId, META_PRESET_FOR[days], META_INSIGHT_FIELDS.campaign),
  ]);
  if (!live.ok) return { ok: false, message: live.message };
  const ourIds = new Set(ours.map((c) => c.metaCampaignId));
  const byCampaign = insights.ok ? metricsByMetaCampaign(insights.value.rows) : null;
  const currency = connection.currencyCode ?? null;
  let exponent = -1;
  try {
    exponent = minorUnitExponent(currency ?? "");
  } catch {
    exponent = -1;
  }
  return {
    ok: true,
    currencyCode: currency,
    truncated: live.value.truncated,
    windowDays: days,
    metricsError: insights.ok ? null : insights.message,
    rows: live.value.campaigns.map((c) => ({
      name: c.name,
      status: c.status,
      typeLabel: c.objective,
      dailyBudgetMicros:
        c.dailyBudgetMinorUnits !== null && exponent >= 0
          ? Math.round((c.dailyBudgetMinorUnits / 10 ** exponent) * 1_000_000)
          : null,
      managedByAdsPilot: ourIds.has(c.id),
      metrics: byCampaign ? (byCampaign[c.id] ?? null) : null,
    })),
  };
}
