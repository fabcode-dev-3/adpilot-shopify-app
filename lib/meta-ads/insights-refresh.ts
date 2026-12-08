import {
  META_ATTRIBUTION_SETTING,
  META_INSIGHT_FIELDS,
  META_INSIGHT_LEVELS,
  META_REFRESH_DAYS,
  META_STATS_WINDOWS,
  localStatusFromMeta,
  normalizeInsightRow,
  sanitizeMetaStatus,
  todayInTimeZone,
  windowPeriodKey,
  windowRange,
  type MetaInsightLevel,
  type NormalizedInsightRow,
} from "./insights";
import {
  readAdAccount,
  readMetaCampaignStatus,
  readMetaInsightsPage,
  type MetaApiResult,
  type MetaInsightsPage,
  type MetaInsightsRequest,
  type MetaObjectStatus,
  type MetaAdAccount,
} from "./api";
import {
  findMetaCampaign,
  markMetaCampaignStatusUnconfirmed,
  setMetaCampaignLocalStatus,
} from "../db/repo/meta-campaigns";
import { findMetaConnection } from "../db/repo/connections";
import {
  deleteStaleMetaInsights,
  saveMetaInsightSync,
  upsertMetaInsights,
  type MetaInsightWrite,
  type MetaInsightSyncWrite,
} from "../db/repo/meta-insights";
import type { MetaCampaignAttrs } from "../db/models/MetaCampaign";

// ─────────────────────────────────────────────────────────────────────────────
// REFRESH ONE META CAMPAIGN'S STATS — the ONLY thing on the stats page that
// calls Meta, and only when a merchant presses Refresh.
//
//   1. the ad account's own currency and timezone (never a hard-coded one)
//   2. the campaign's LIVE status → `localStatus` + `statusConfirmedAt`;
//      a failed read → `unknown`, confirmation cleared, never `removed`
//   3. daily rows at campaign, ad-set and ad level, for the last 30 days
//   4. one campaign row per 7/14/30-day window, for REACH (not additive)
//   5. normalise → upsert (idempotent) → prune only what a COMPLETE part covered
//   6. record the outcome — complete / partial / failed, and which part
//
// Every Graph call is a READ through the metered `callMetaGraph` door. Nothing
// here changes anything on the merchant's Meta account.
// ─────────────────────────────────────────────────────────────────────────────

/** A read that keeps asking for more pages stops here, and says so. */
export const MAX_INSIGHT_PAGES = 20;

export interface InsightsRefreshPorts {
  now: () => Date;
  newBatchId: () => string;
  findCampaign: (workspaceId: string, campaignId: string) => Promise<MetaCampaignAttrs | null>;
  findConnection: typeof findMetaConnection;
  readAccount: (workspaceId: string, adAccountId: string) => Promise<MetaApiResult<MetaAdAccount>>;
  readStatus: (workspaceId: string, metaCampaignId: string) => Promise<MetaApiResult<MetaObjectStatus>>;
  readInsightsPage: (request: MetaInsightsRequest) => Promise<MetaApiResult<MetaInsightsPage>>;
  setStatusConfirmed: typeof setMetaCampaignLocalStatus;
  markStatusUnconfirmed: typeof markMetaCampaignStatusUnconfirmed;
  upsertRows: typeof upsertMetaInsights;
  deleteStale: typeof deleteStaleMetaInsights;
  saveSync: typeof saveMetaInsightSync;
}

export function defaultInsightsRefreshPorts(): InsightsRefreshPorts {
  return {
    now: () => new Date(),
    newBatchId: () => crypto.randomUUID(),
    findCampaign: findMetaCampaign,
    findConnection: findMetaConnection,
    readAccount: readAdAccount,
    readStatus: readMetaCampaignStatus,
    readInsightsPage: readMetaInsightsPage,
    setStatusConfirmed: setMetaCampaignLocalStatus,
    markStatusUnconfirmed: markMetaCampaignStatusUnconfirmed,
    upsertRows: upsertMetaInsights,
    deleteStale: deleteStaleMetaInsights,
    saveSync: saveMetaInsightSync,
  };
}

export type InsightsRefreshResult =
  | { ok: true; outcome: "complete" | "partial"; failures: { part: string; code: string }[]; rowsWritten: number }
  | { ok: false; code: string; message: string; status: number };

interface ReadAllResult {
  ok: boolean;
  rows: unknown[];
  truncated: boolean;
  code: string | null;
  message: string | null;
}

async function readAll(ports: InsightsRefreshPorts, request: Omit<MetaInsightsRequest, "after">): Promise<ReadAllResult> {
  const rows: unknown[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_INSIGHT_PAGES; page += 1) {
    const result = await ports.readInsightsPage({ ...request, after });
    if (!result.ok) {
      return { ok: false, rows, truncated: false, code: result.classified.code, message: result.message };
    }
    rows.push(...result.value.rows);
    after = result.value.after;
    if (after === null) return { ok: true, rows, truncated: false, code: null, message: null };
  }
  // Meta still had more — the rows read are kept, and the part is NOT complete.
  return { ok: true, rows, truncated: true, code: null, message: null };
}

function utcDay(dateKey: string): Date {
  return new Date(`${dateKey}T00:00:00.000Z`);
}

export async function refreshMetaCampaignInsights(
  workspaceId: string,
  campaignId: string,
  ports: InsightsRefreshPorts = defaultInsightsRefreshPorts(),
): Promise<InsightsRefreshResult> {
  const campaign = await ports.findCampaign(workspaceId, campaignId);
  if (!campaign) {
    return { ok: false, code: "not_found", message: "That Meta campaign was not found.", status: 404 };
  }
  const connection = await ports.findConnection(workspaceId);
  // Only a stored credential and a chosen ad account are required. A connection
  // marked `error` by an unrelated failure (a launch refusal) can still read its
  // own stats; if the token really is dead, Meta says so and that is reported.
  if (!connection || !connection.accessTokenEnc || !connection.adAccountId) {
    return {
      ok: false,
      code: "no_connection",
      message:
        "This workspace's Meta connection is not usable right now, so nothing was read. Check the " +
        "Meta connection, then refresh again. The figures below are from the last successful refresh.",
      status: 409,
    };
  }

  const now = ports.now();
  const batch = ports.newBatchId();

  // ── 1. the ad account's own currency and timezone ──────────────────────
  const account = await ports.readAccount(workspaceId, connection.adAccountId);
  const currencyCode = account.ok ? account.value.currencyCode : null;
  const timeZone = account.ok ? account.value.timeZone : null;
  const today = timeZone ? todayInTimeZone(now, timeZone) : null;
  if (!account.ok || !currencyCode || !timeZone || !today) {
    await ports.saveSync(workspaceId, campaignId, failedSync(campaign, now, "account", account.ok ? "unknown" : account.classified.code));
    return {
      ok: false,
      code: account.ok ? "unknown" : account.classified.code,
      message: account.ok
        ? "Meta did not report this ad account's currency and timezone, so the figures could not be dated or priced. Nothing was changed."
        : `${account.message} Nothing was changed; the figures below are from the last successful refresh.`,
      status: 502,
    };
  }

  // ── 2. the live status ─────────────────────────────────────────────────
  const failures: { part: string; code: string }[] = [];
  let effectiveStatus: string | null = null;
  const status = await ports.readStatus(workspaceId, campaign.metaCampaignId);
  if (status.ok) {
    const local = localStatusFromMeta(status.value.status);
    effectiveStatus = sanitizeMetaStatus(status.value.effectiveStatus);
    if (local === "unknown") await ports.markStatusUnconfirmed(workspaceId, campaignId);
    else await ports.setStatusConfirmed(workspaceId, campaignId, local, ports.now());
  } else {
    await ports.markStatusUnconfirmed(workspaceId, campaignId);
    failures.push({ part: "status", code: status.classified.code });
  }

  // ── 3. daily rows, all three levels ────────────────────────────────────
  const range = windowRange(META_REFRESH_DAYS, today);
  const rows: MetaInsightWrite[] = [];
  let truncated = false;
  const completeParts: { level: MetaInsightLevel; grain: "day" | "window" }[] = [];

  const toWrite = (row: NormalizedInsightRow, grain: "day" | "window", periodKey: string): MetaInsightWrite => ({
    campaignId,
    metaPipelineId: campaign.metaPipelineId,
    level: row.level,
    grain,
    objectId: row.objectId,
    objectName: row.objectName,
    parentId: row.parentId,
    parentName: row.parentName,
    periodKey,
    since: row.dateStart,
    until: row.dateStop,
    date: grain === "day" ? utcDay(row.dateStart) : now,
    currencyCode,
    timeZone,
    attributionSetting: META_ATTRIBUTION_SETTING,
    spendMicros: row.spendMicros,
    impressions: row.impressions,
    reach: row.reach,
    clicks: row.clicks,
    linkClicks: row.linkClicks,
    purchases: row.purchases,
    purchaseValueMicros: row.purchaseValueMicros,
    purchaseActionType: row.purchaseActionType,
    syncBatchId: batch,
    fetchedAt: now,
  });

  for (const level of META_INSIGHT_LEVELS) {
    const read = await readAll(ports, {
      workspaceId,
      metaObjectId: campaign.metaCampaignId,
      level,
      fields: META_INSIGHT_FIELDS[level],
      since: range.since,
      until: range.until,
      daily: true,
    });
    for (const raw of read.rows) {
      const row = normalizeInsightRow(raw, level);
      if (row && row.dateStart === row.dateStop) rows.push(toWrite(row, "day", row.dateStart));
    }
    if (!read.ok) failures.push({ part: `daily_${level}`, code: read.code ?? "unknown" });
    else if (read.truncated) {
      truncated = true;
      failures.push({ part: `daily_${level}`, code: "truncated" });
    } else completeParts.push({ level, grain: "day" });
  }

  // ── 4. campaign window rows, for reach ─────────────────────────────────
  let windowsComplete = true;
  for (const days of META_STATS_WINDOWS) {
    const window = windowRange(days, today);
    const read = await readAll(ports, {
      workspaceId,
      metaObjectId: campaign.metaCampaignId,
      level: "campaign",
      fields: META_INSIGHT_FIELDS.campaign,
      since: window.since,
      until: window.until,
      daily: false,
    });
    for (const raw of read.rows) {
      const row = normalizeInsightRow(raw, "campaign");
      if (row) rows.push(toWrite(row, "window", windowPeriodKey(days)));
    }
    if (!read.ok) {
      windowsComplete = false;
      failures.push({ part: `window_${days}d`, code: read.code ?? "unknown" });
    }
  }
  if (windowsComplete) completeParts.push({ level: "campaign", grain: "window" });

  // ── 5. persist, then prune only what a complete part covered ───────────
  const written = await ports.upsertRows(workspaceId, rows);
  for (const part of completeParts) {
    await ports.deleteStale(workspaceId, {
      campaignId,
      level: part.level,
      grain: part.grain,
      since: range.since,
      until: range.until,
      keepBatchId: batch,
    });
  }

  // ── 6. the outcome ─────────────────────────────────────────────────────
  const readAnything = completeParts.length > 0 || rows.length > 0;
  const outcome: "complete" | "partial" | "failed" =
    failures.length === 0 ? "complete" : readAnything ? "partial" : "failed";
  if (outcome === "failed") {
    await ports.saveSync(workspaceId, campaignId, {
      ...failedSync(campaign, ports.now(), "insights", failures[0]?.code ?? "unknown"),
      failures,
    } as MetaInsightSyncWrite);
  } else await ports.saveSync(workspaceId, campaignId, {
    metaPipelineId: campaign.metaPipelineId,
    attemptedAt: ports.now(),
    fetchedAt: readAnything ? now : null,
    outcome,
    failures,
    truncated,
    since: range.since,
    until: range.until,
    currencyCode,
    timeZone,
    attributionSetting: META_ATTRIBUTION_SETTING,
    effectiveStatus,
    syncBatchId: batch,
  } as MetaInsightSyncWrite);

  if (outcome === "failed") {
    return {
      ok: false,
      code: failures[0]?.code ?? "unknown",
      message:
        "Meta's reporting could not be read, so nothing was updated. The figures below are from " +
        "the last successful refresh.",
      status: 502,
    };
  }
  return { ok: true, outcome, failures, rowsWritten: written };
}

function failedSync(campaign: MetaCampaignAttrs, now: Date, part: string, code: string): MetaInsightSyncWrite {
  // A failed refresh records the ATTEMPT and leaves the previous figures alone.
  // `fetchedAt` is not touched here — `saveSync` $sets only what it is given, so
  // the previous successful refresh time survives.
  return {
    metaPipelineId: campaign.metaPipelineId,
    attemptedAt: now,
    outcome: "failed",
    failures: [{ part, code }],
  } as unknown as MetaInsightSyncWrite;
}
