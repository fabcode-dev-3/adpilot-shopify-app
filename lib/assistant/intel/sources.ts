import { findCampaign } from "../../db/repo/campaigns";
import { findGoogleConnection } from "../../db/repo/connections";
import { findPipeline } from "../../db/repo/pipelines";
import type { CampaignObjective } from "../../domain/vocabulary";
import { countKeywords, countLaunchableKeywords } from "../../db/repo/campaign-build";
import { countMetaCampaignObjects } from "../../db/repo/meta-campaigns";
import { resolveWindow, type StatsWindow } from "../../google-ads/stats/window";
import {
  readAdGroupMetrics,
  readAdMetrics,
  readKeywordMetrics,
  type AdGroupMetricRow,
  type AdMetricRow,
  type KeywordMetricRow,
} from "../../google-ads/stats/entity-reads";
import { findMetaInsightSync, listMetaInsights } from "../../db/repo/meta-insights";
import { addDaysToKey, META_REFRESH_DAYS, type MetaMetricTotals } from "../../meta-ads/insights";
import { resolveDateSpec, type DateSpec, type LiveRead, type WindowDays } from "./plan";

// ─────────────────────────────────────────────────────────────────────────────
// THE INTELLIGENCE LAYER'S READS — the ONE assistant module that reaches a live
// platform read, and only a read (a static test pins both).
//
// Everything is resolved from THIS workspace's own rows: the campaign
// `{ _id, workspaceId }`, its stored Google campaign id, this workspace's own
// connection (customer id, time zone). Nothing is taken from the model or the
// request. The reads go through `entity-reads.ts` → `searchGoogleAds`, the
// project's single metered door, and nothing returned here is stored.
// ─────────────────────────────────────────────────────────────────────────────

export type EntityRows =
  | { kind: "google_keyword_metrics"; rows: KeywordMetricRow[] }
  | { kind: "google_ad_group_metrics"; rows: AdGroupMetricRow[] }
  | { kind: "google_ad_metrics"; rows: AdMetricRow[] };

/** The campaign's own targets — so AutoAds AI's rules judge live rows exactly as the Stats page does. */
export interface AdviceTargets {
  objective: CampaignObjective;
  targetCostMicros: number | null;
  targetRoas: number | null;
  budgetDailyMicros: number | null;
}

export type EntityReadOutcome =
  | ({ ok: true; window: StatsWindow; truncated: boolean; source: "live_google"; targets: AdviceTargets } & EntityRows)
  | { ok: false; kind: LiveRead; category: DegradedCategory; reason: string };

/**
 * WHY a live read did not happen — one category per failure class, each with a
 * sentence that says what it means and what (if anything) the merchant can do.
 * The saved-data fallbacks are unchanged; this only makes the reason exact.
 */
export type DegradedCategory = "api_disabled" | "reconnect" | "no_access" | "rate_limited" | "not_connected" | "unavailable";

const DEGRADED: Record<DegradedCategory, string> = {
  api_disabled:
    "Live Google Ads figures are switched off for this AutoAds AI deployment — the Google Ads API is not enabled on its Google Cloud project. This is a setup issue on AutoAds AI's side, not a problem with your account.",
  reconnect: "AutoAds AI's access to your Google Ads account has expired or lacks a permission. Reconnect Google Ads in Connections to get live figures.",
  no_access: "Your Google Ads account refused AutoAds AI's read — the connected login may no longer have access to this account.",
  rate_limited: "Live Google Ads reads are briefly paused for this business (too many in a short time). Try again in a minute.",
  not_connected: "Google Ads is not connected for this business, so live figures could not be read.",
  unavailable: "Google Ads could not be read just now.",
};

/** A classified Google failure code (`GoogleAdsFailure.classified.code`) → its category. */
export function degradedCategoryFor(code: string): DegradedCategory {
  switch (code) {
    case "service_disabled":
      return "api_disabled";
    case "invalid_grant":
    case "unauthenticated":
    case "insufficient_scope":
      return "reconnect";
    case "permission_denied":
    case "account_suspended":
      return "no_access";
    case "rate_limited":
    case "rate_limited_locally":
      return "rate_limited";
    default:
      return "unavailable";
  }
}

export function degraded(kind: LiveRead, category: DegradedCategory): Extract<EntityReadOutcome, { ok: false }> {
  return { ok: false, kind, category, reason: DEGRADED[category] };
}

export interface CountFacts {
  google: { keywordsResearched: number; keywordsLaunchable: number } | null;
  meta: { adSets: number; ads: number } | null;
}

/** One saved Meta day for one object (campaign, ad set or ad). */
export interface MetaDailyRow {
  dateKey: string;
  objectName: string | null;
  parentName: string | null;
  totals: MetaMetricTotals;
}

export type MetaDailyOutcome =
  | {
      ok: true;
      level: "campaign" | "adset" | "ad";
      since: string;
      until: string;
      /** The named day, when the question named one. */
      date: string | null;
      rows: MetaDailyRow[];
      /** Objects left out of a trend because only the highest-spend few are shown. */
      omittedObjects: number;
      fetchedAt: string | null;
      currencyCode: string | null;
    }
  | { ok: false; reason: string };

/** A per-object trend shows at most this many objects (the highest-spend), so the facts stay bounded. */
export const MAX_TREND_OBJECTS = 5;

export interface IntelSources {
  /** One live, read-only Google entity read for the campaign the context resolved. */
  googleEntities(input: { workspaceId: string; campaignId: string; read: LiveRead; windowDays: WindowDays; date?: DateSpec | null; now: Date }): Promise<EntityReadOutcome>;
  /**
   * Saved Meta DAILY rows (the Meta Stats store) for one level — a bounded read,
   * no Graph call. A named day, or the last `days` of the stored range.
   */
  metaDaily(input: { workspaceId: string; campaignId: string; level: "campaign" | "adset" | "ad"; days: 7 | 14 | 30; date: DateSpec | null; now: Date }): Promise<MetaDailyOutcome>;
  /** Counts from AutoAds AI's saved structure — no platform call. */
  counts(input: { workspaceId: string; platform: "google" | "meta"; campaignId: string; pipelineId: string | null }): Promise<CountFacts>;
}

export const productionIntelSources: IntelSources = {
  async googleEntities({ workspaceId, campaignId, read, windowDays, date, now }) {
    const [campaign, connection] = await Promise.all([findCampaign(workspaceId, campaignId), findGoogleConnection(workspaceId)]);
    if (!campaign) return { ok: false, kind: read, category: "unavailable", reason: "That campaign is no longer recorded for this business." };
    if (!connection?.customerId) return degraded(read, "not_connected");
    let window = resolveWindow({ now, timeZone: connection.timeZone ?? null, days: windowDays });
    // A named day is a one-day window, resolved in the ACCOUNT's zone.
    if (date) {
      const day = resolveDateSpec(date, now, connection.timeZone ?? null);
      if (!day) return { ok: false, kind: read, category: "unavailable", reason: "That day has not finished yet, or is not a real date, so there are no figures for it." };
      window = { ...window, from: day, to: day, days: 1, label: day };
    }
    const input = { workspaceId, customerId: connection.customerId, googleCampaignId: campaign.googleCampaignId, window };
    // The same objective / targets `loadStatsView` passes to the rules.
    const pipeline = await findPipeline(workspaceId, campaign.pipelineId);
    const targets: AdviceTargets = {
      objective: pipeline?.objective ?? "website_traffic",
      targetCostMicros: pipeline?.targetCplMicros ?? null,
      targetRoas: pipeline?.targetRoas ?? null,
      budgetDailyMicros: campaign.budgetDailyMicros ?? null,
    };

    // The failure's CODE decides the sentence; Google's own message never reaches the facts.
    const failed = (code: string) => degraded(read, degradedCategoryFor(code));
    if (read === "google_keyword_metrics") {
      const r = await readKeywordMetrics(input);
      return r.ok ? { ok: true, kind: read, rows: r.rows, window, truncated: r.truncated, source: "live_google", targets } : failed(r.code);
    }
    if (read === "google_ad_group_metrics") {
      const r = await readAdGroupMetrics(input);
      return r.ok ? { ok: true, kind: read, rows: r.rows, window, truncated: r.truncated, source: "live_google", targets } : failed(r.code);
    }
    const r = await readAdMetrics(input);
    return r.ok ? { ok: true, kind: read, rows: r.rows, window, truncated: r.truncated, source: "live_google", targets } : failed(r.code);
  },

  async metaDaily({ workspaceId, campaignId, level, days, date, now }) {
    const sync = await findMetaInsightSync(workspaceId, campaignId);
    if (!sync?.until) return { ok: false, reason: "No Meta figures have been saved for this campaign yet — refresh Stats on the campaign page first." };
    const storedSince = addDaysToKey(sync.until, -(META_REFRESH_DAYS - 1));
    let since: string;
    let until: string;
    let day: string | null = null;
    if (date) {
      day = resolveDateSpec(date, now, sync.timeZone ?? null);
      if (!day) return { ok: false, reason: "That day has not finished yet, or is not a real date, so there are no figures for it." };
      if (day < storedSince || day > sync.until) {
        return { ok: false, reason: `AutoAds AI keeps Meta daily figures for ${storedSince} to ${sync.until} (the last Stats refresh); ${day} is outside that range.` };
      }
      since = day;
      until = day;
    } else {
      until = sync.until;
      since = addDaysToKey(until, -(days - 1));
    }
    const stored = await listMetaInsights(workspaceId, campaignId, { grain: "day", level, since, until });
    let rows: MetaDailyRow[] = stored.map((r) => ({
      dateKey: r.since,
      objectName: r.objectName ?? null,
      parentName: r.parentName ?? null,
      totals: {
        spendMicros: r.spendMicros ?? null,
        impressions: r.impressions ?? null,
        reach: null, // not additive across days — never summed or shown per day
        clicks: r.clicks ?? null,
        linkClicks: r.linkClicks ?? null,
        purchases: r.purchases ?? null,
        purchaseValueMicros: r.purchaseValueMicros ?? null,
      },
    }));
    let omittedObjects = 0;
    if (level !== "campaign" && !day) {
      // A trend keeps the highest-spend objects only — bounded, and stated.
      const spend = new Map<string, number>();
      for (const r of rows) spend.set(r.objectName ?? "", (spend.get(r.objectName ?? "") ?? 0) + (r.totals.spendMicros ?? 0));
      const keep = new Set([...spend.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, MAX_TREND_OBJECTS).map(([n]) => n));
      omittedObjects = Math.max(0, spend.size - keep.size);
      rows = rows.filter((r) => keep.has(r.objectName ?? ""));
    }
    return {
      ok: true,
      level,
      since,
      until,
      date: day,
      rows,
      omittedObjects,
      fetchedAt: sync.fetchedAt ? new Date(sync.fetchedAt).toISOString() : null,
      currencyCode: sync.currencyCode ?? null,
    };
  },

  async counts({ workspaceId, platform, campaignId, pipelineId }) {
    if (platform === "google") {
      if (!pipelineId) return { google: null, meta: null };
      const [keywordsResearched, keywordsLaunchable] = await Promise.all([
        countKeywords(workspaceId, pipelineId),
        countLaunchableKeywords(workspaceId, pipelineId),
      ]);
      return { google: { keywordsResearched, keywordsLaunchable }, meta: null };
    }
    return { google: null, meta: await countMetaCampaignObjects(workspaceId, campaignId) };
  },
};
