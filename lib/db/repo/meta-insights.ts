import { connectMongo } from "../mongo";
import {
  MetaInsight,
  MetaInsightSync,
  type MetaInsightAttrs,
  type MetaInsightSyncAttrs,
} from "../models/MetaInsight";
import type { MetaInsightGrain, MetaInsightLevel } from "../../meta-ads/insights";

// ─────────────────────────────────────────────────────────────────────────────
// SAVED META INSIGHTS. `workspaceId` first on every function, and in every
// filter — a campaign id is never an authorization check (invariant 3).
// ─────────────────────────────────────────────────────────────────────────────

export interface MetaInsightWrite {
  campaignId: string;
  metaPipelineId: string;
  level: MetaInsightLevel;
  grain: MetaInsightGrain;
  objectId: string;
  objectName: string | null;
  parentId: string | null;
  parentName: string | null;
  periodKey: string;
  since: string;
  until: string;
  date: Date;
  currencyCode: string;
  timeZone: string;
  attributionSetting: string;
  spendMicros: number | null;
  impressions: number | null;
  reach: number | null;
  clicks: number | null;
  linkClicks: number | null;
  purchases: number | null;
  purchaseValueMicros: number | null;
  purchaseActionType: string | null;
  syncBatchId: string;
  fetchedAt: Date;
}

/** Idempotent: one row per object per period, updated in place. */
export async function upsertMetaInsights(workspaceId: string, rows: readonly MetaInsightWrite[]): Promise<number> {
  if (rows.length === 0) return 0;
  await connectMongo();
  const result = await MetaInsight.bulkWrite(
    rows.map((row) => ({
      updateOne: {
        filter: {
          workspaceId,
          campaignId: row.campaignId,
          level: row.level,
          grain: row.grain,
          objectId: row.objectId,
          periodKey: row.periodKey,
        },
        update: {
          $set: { ...row, workspaceId },
          $setOnInsert: { _id: crypto.randomUUID() },
        },
        upsert: true,
      },
    })),
    { ordered: false },
  );
  return (result.upsertedCount ?? 0) + (result.modifiedCount ?? 0);
}

/**
 * Remove rows of ONE level and grain, inside the range a COMPLETE read covered,
 * that this read did not return — an ad removed since, or a day Meta no longer
 * reports. Never called for a part that failed: a failed read proves nothing.
 */
export async function deleteStaleMetaInsights(
  workspaceId: string,
  input: {
    campaignId: string;
    level: MetaInsightLevel;
    grain: MetaInsightGrain;
    since: string;
    until: string;
    keepBatchId: string;
  },
): Promise<number> {
  await connectMongo();
  const result = await MetaInsight.deleteMany({
    workspaceId,
    campaignId: input.campaignId,
    level: input.level,
    grain: input.grain,
    ...(input.grain === "day" ? { since: { $gte: input.since }, until: { $lte: input.until } } : {}),
    syncBatchId: { $ne: input.keepBatchId },
  });
  return result.deletedCount ?? 0;
}

export async function listMetaInsights(
  workspaceId: string,
  campaignId: string,
  query: { grain: MetaInsightGrain; level?: MetaInsightLevel; since?: string; until?: string; periodKey?: string },
): Promise<MetaInsightAttrs[]> {
  await connectMongo();
  return MetaInsight.find({
    workspaceId,
    campaignId,
    grain: query.grain,
    ...(query.level ? { level: query.level } : {}),
    ...(query.periodKey ? { periodKey: query.periodKey } : {}),
    ...(query.since || query.until
      ? { since: { ...(query.since ? { $gte: query.since } : {}), ...(query.until ? { $lte: query.until } : {}) } }
      : {}),
  })
    .sort({ since: 1, objectId: 1 })
    .limit(20_000)
    .lean<MetaInsightAttrs[]>();
}

// ── sync state ─────────────────────────────────────────────────────────────

export async function findMetaInsightSync(
  workspaceId: string,
  campaignId: string,
): Promise<MetaInsightSyncAttrs | null> {
  await connectMongo();
  return MetaInsightSync.findOne({ workspaceId, campaignId }).lean<MetaInsightSyncAttrs>();
}

export type MetaInsightSyncWrite = Omit<
  MetaInsightSyncAttrs,
  "_id" | "workspaceId" | "campaignId"
>;

export async function saveMetaInsightSync(
  workspaceId: string,
  campaignId: string,
  sync: MetaInsightSyncWrite,
): Promise<MetaInsightSyncAttrs | null> {
  await connectMongo();
  return MetaInsightSync.findOneAndUpdate(
    { workspaceId, campaignId },
    { $set: { ...sync, workspaceId, campaignId }, $setOnInsert: { _id: crypto.randomUUID() } },
    { upsert: true, new: true },
  ).lean<MetaInsightSyncAttrs>();
}

// ── retention and cascade ─────────────────────────────────────────────────

/** The 13-month sweep (D2). */
export async function purgeMetaInsightsForWorkspace(workspaceId: string, cutoff: Date): Promise<number> {
  await connectMongo();
  const result = await MetaInsight.deleteMany({ workspaceId, date: { $lt: cutoff } });
  return result.deletedCount ?? 0;
}

/** Part of the workspace-deletion cascade. */
export async function deleteMetaInsightsForWorkspace(
  workspaceId: string,
): Promise<{ insights: number; syncs: number }> {
  await connectMongo();
  const [insights, syncs] = await Promise.all([
    MetaInsight.deleteMany({ workspaceId }),
    MetaInsightSync.deleteMany({ workspaceId }),
  ]);
  return { insights: insights.deletedCount ?? 0, syncs: syncs.deletedCount ?? 0 };
}

/** Part of the Meta pipeline cascade. */
export async function deleteMetaInsightsForPipeline(
  workspaceId: string,
  metaPipelineId: string,
): Promise<{ insights: number; syncs: number }> {
  await connectMongo();
  const [insights, syncs] = await Promise.all([
    MetaInsight.deleteMany({ workspaceId, metaPipelineId }),
    MetaInsightSync.deleteMany({ workspaceId, metaPipelineId }),
  ]);
  return { insights: insights.deletedCount ?? 0, syncs: syncs.deletedCount ?? 0 };
}
