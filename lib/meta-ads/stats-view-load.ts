import { findMetaCampaign } from "../db/repo/meta-campaigns";
import { findMetaInsightSync, listMetaInsights } from "../db/repo/meta-insights";
import type { MetaCampaignAttrs } from "../db/models/MetaCampaign";
import { addDaysToKey, META_REFRESH_DAYS, type MetaStatsWindow } from "./insights";
import { buildMetaStatsView, type InsightRowInput, type MetaStatsView, type SyncInput } from "./stats-view";

// ─────────────────────────────────────────────────────────────────────────────
// The Meta stats view, READ FROM THE DATABASE ONLY. One loader for the page and
// the GET route, so the two cannot disagree. No Graph call, no spend.
// ─────────────────────────────────────────────────────────────────────────────

export interface LoadedMetaStats {
  campaign: MetaCampaignAttrs;
  view: MetaStatsView;
}

export async function loadMetaStatsView(
  workspaceId: string,
  campaignId: string,
  days: MetaStatsWindow,
  now: Date = new Date(),
): Promise<LoadedMetaStats | null> {
  const campaign = await findMetaCampaign(workspaceId, campaignId);
  if (!campaign) return null;

  const sync = await findMetaInsightSync(workspaceId, campaign._id);
  const until = sync?.until ?? null;
  const since = until ? addDaysToKey(until, -(META_REFRESH_DAYS - 1)) : undefined;
  const [daily, windows] = until
    ? await Promise.all([
        listMetaInsights(workspaceId, campaign._id, { grain: "day", since, until }),
        listMetaInsights(workspaceId, campaign._id, { grain: "window", level: "campaign", periodKey: `last_${days}d` }),
      ])
    : [[], []];

  const syncInput: SyncInput | null = sync
    ? {
        attemptedAt: sync.attemptedAt,
        fetchedAt: sync.fetchedAt ?? null,
        outcome: sync.outcome as SyncInput["outcome"],
        failures: (sync.failures ?? []).map((f) => ({ part: f.part, code: f.code })),
        truncated: Boolean(sync.truncated),
        until: sync.until ?? null,
        currencyCode: sync.currencyCode ?? null,
        timeZone: sync.timeZone ?? null,
        effectiveStatus: sync.effectiveStatus ?? null,
      }
    : null;

  const rows: InsightRowInput[] = [...daily, ...windows].map((row) => ({
    level: row.level,
    grain: row.grain,
    objectId: row.objectId,
    objectName: row.objectName ?? null,
    parentId: row.parentId ?? null,
    parentName: row.parentName ?? null,
    periodKey: row.periodKey,
    since: row.since,
    until: row.until,
    spendMicros: row.spendMicros ?? null,
    impressions: row.impressions ?? null,
    reach: row.reach ?? null,
    clicks: row.clicks ?? null,
    linkClicks: row.linkClicks ?? null,
    purchases: row.purchases ?? null,
    purchaseValueMicros: row.purchaseValueMicros ?? null,
  }));

  return { campaign, view: buildMetaStatsView({ days, sync: syncInput, rows, now }) };
}
