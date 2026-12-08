import { connectMongo } from "../mongo";
import { OptimizerLog, type OptimizerLogAttrs } from "../models";

// ─────────────────────────────────────────────────────────────────────────────
// Optimizer run history. Append-only, workspace-scoped.
//
// APPEND-ONLY BY DESIGN: a run is a thing that happened on a date, so there is
// no update and no upsert here. Two runs on the same day are two runs and the
// log says so — collapsing them would hide the one case worth seeing, which is
// somebody pressing the button repeatedly because the answer is not what they
// expected.
//
// Every function takes `workspaceId` FIRST and every query carries it, so the
// tenancy clause cannot be forgotten at a call site — invariant 1.
// ─────────────────────────────────────────────────────────────────────────────

/** Runs kept per campaign on a read. The table is a history, not an archive. */
export const MAX_OPTIMIZER_LOG_ROWS = 30;

/** Finding titles copied onto a row. The detail lives in the live analysis. */
export const MAX_LOGGED_FINDING_TITLES = 6;

export interface OptimizerRunInput {
  windowFrom: string;
  windowTo: string;
  daysWithData: number;
  impressions?: number;
  clicks?: number;
  costMicros?: number;
  conversions?: number;
  conversionValueMicros?: number;
  findingCount: number;
  criticalCount: number;
  summary: string;
  findingTitles: string[];
}

/**
 * Records one run.
 *
 * `actionTaken` is NOT a parameter, and that is the D1 guarantee expressed in a
 * signature rather than in a comment: there is no way to call this and claim a
 * campaign was paused or a budget raised, because nothing in this build does
 * either. A future manual pause writes its own row through its own function,
 * after the platform call that justifies it.
 */
export async function recordOptimizerRun(
  workspaceId: string,
  campaignId: string,
  input: OptimizerRunInput,
): Promise<OptimizerLogAttrs> {
  await connectMongo();
  const row = await OptimizerLog.create({
    workspaceId,
    campaignId,
    ranAt: new Date(),
    windowFrom: input.windowFrom,
    windowTo: input.windowTo,
    daysWithData: input.daysWithData,
    impressions: input.impressions,
    clicks: input.clicks,
    costMicros: input.costMicros,
    conversions: input.conversions,
    conversionValueMicros: input.conversionValueMicros,
    actionTaken: "reported",
    findingCount: input.findingCount,
    criticalCount: input.criticalCount,
    summary: input.summary,
    findingTitles: input.findingTitles.slice(0, MAX_LOGGED_FINDING_TITLES),
  });
  return row.toObject() as OptimizerLogAttrs;
}

/** This campaign's runs, newest first. */
export async function listOptimizerRuns(
  workspaceId: string,
  campaignId: string,
  limit = MAX_OPTIMIZER_LOG_ROWS,
): Promise<OptimizerLogAttrs[]> {
  await connectMongo();
  return OptimizerLog.find({ workspaceId, campaignId })
    .sort({ ranAt: -1 })
    .limit(Math.max(1, Math.min(limit, MAX_OPTIMIZER_LOG_ROWS)))
    .lean<OptimizerLogAttrs[]>();
}

/** Every run for a workspace's campaigns. The cascade's one caller. */
export async function deleteOptimizerRunsForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const result = await OptimizerLog.deleteMany({ workspaceId });
  return result.deletedCount ?? 0;
}

/** One campaign's runs, for the pipeline cascade. */
export async function deleteOptimizerRunsForCampaign(
  workspaceId: string,
  campaignId: string,
): Promise<number> {
  await connectMongo();
  const result = await OptimizerLog.deleteMany({ workspaceId, campaignId });
  return result.deletedCount ?? 0;
}

/**
 * The §3.5.4 13-month sweep (D2), PER WORKSPACE.
 *
 * Workspace-scoped like `purgeReportsForWorkspace` rather than global, because
 * the retention job fans out one run per Workspace and a global delete inside a
 * per-tenant job would make one tenant's sweep silently do another's work.
 */
export async function purgeOptimizerRunsForWorkspace(
  workspaceId: string,
  cutoff: Date,
): Promise<number> {
  await connectMongo();
  const result = await OptimizerLog.deleteMany({ workspaceId, ranAt: { $lt: cutoff } });
  return result.deletedCount ?? 0;
}
