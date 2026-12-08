import { connectMongo } from "../mongo";
import {
  MetaAnalysis,
  MetaRecommendation,
  type MetaAnalysisAttrs,
  type MetaRecommendationAttrs,
} from "../models/MetaRecommendation";
import type { GeneratedRecommendation } from "../../meta-ads/analysis";

// ─────────────────────────────────────────────────────────────────────────────
// META RECOMMENDATIONS. `workspaceId` first on every function and in every
// filter; a recommendation id is never an authorization check (invariant 3).
// ─────────────────────────────────────────────────────────────────────────────

export interface RecommendationSyncResult {
  inserted: number;
  superseded: number;
}

/**
 * Replace this campaign's PENDING recommendations with a fresh analysis.
 *
 *   · a fingerprint already stored (any status) is left EXACTLY as it is — a
 *     decided recommendation is never re-raised, a pending one is not duplicated;
 *   · a new fingerprint is inserted pending;
 *   · a pending one the new analysis no longer proposes becomes `superseded`.
 * Decided rows (approved / dismissed) are never touched.
 */
export async function syncMetaRecommendations(
  workspaceId: string,
  input: {
    campaignId: string;
    metaPipelineId: string;
    windowSince: string | null;
    windowUntil: string | null;
    currencyCode: string | null;
    generated: readonly GeneratedRecommendation[];
    now: Date;
  },
): Promise<RecommendationSyncResult> {
  await connectMongo();
  let inserted = 0;
  if (input.generated.length > 0) {
    const result = await MetaRecommendation.bulkWrite(
      input.generated.map((rec) => ({
        updateOne: {
          filter: { workspaceId, campaignId: input.campaignId, fingerprint: rec.fingerprint },
          update: {
            $setOnInsert: {
              _id: crypto.randomUUID(),
              workspaceId,
              campaignId: input.campaignId,
              metaPipelineId: input.metaPipelineId,
              rule: rec.rule,
              type: rec.type,
              title: rec.title,
              rationale: rec.rationale,
              confidence: rec.confidence,
              confidenceReason: rec.confidenceReason,
              metrics: rec.metrics,
              proposedChange: rec.proposedChange,
              angle: rec.angle,
              windowSince: input.windowSince,
              windowUntil: input.windowUntil,
              currencyCode: input.currencyCode,
              fingerprint: rec.fingerprint,
              status: "pending",
              decidedAt: null,
              decidedByUserId: null,
              createdAt: input.now,
              updatedAt: input.now,
            },
          },
          upsert: true,
        },
      })),
      { ordered: false },
    );
    inserted = result.upsertedCount ?? 0;
  }

  const superseded = await MetaRecommendation.updateMany(
    {
      workspaceId,
      campaignId: input.campaignId,
      status: "pending",
      fingerprint: { $nin: input.generated.map((rec) => rec.fingerprint) },
    },
    { $set: { status: "superseded", updatedAt: input.now } },
  );
  return { inserted, superseded: superseded.modifiedCount ?? 0 };
}

export async function listMetaRecommendations(
  workspaceId: string,
  campaignId: string,
  limit = 50,
): Promise<MetaRecommendationAttrs[]> {
  await connectMongo();
  return MetaRecommendation.find({ workspaceId, campaignId })
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(limit, 1), 100))
    .lean<MetaRecommendationAttrs[]>();
}

export async function findMetaRecommendation(
  workspaceId: string,
  campaignId: string,
  recommendationId: string,
): Promise<MetaRecommendationAttrs | null> {
  await connectMongo();
  return MetaRecommendation.findOne({ _id: recommendationId, workspaceId, campaignId }).lean<MetaRecommendationAttrs>();
}

/**
 * Decide a PENDING recommendation — atomically. The filter carries
 * `status: "pending"`, so of two concurrent decisions exactly one matches; the
 * other gets null. Nothing is applied to Meta: this records a decision.
 */
export async function decideMetaRecommendation(
  workspaceId: string,
  input: {
    campaignId: string;
    recommendationId: string;
    decision: "approved" | "dismissed";
    userId: string;
    now: Date;
  },
): Promise<MetaRecommendationAttrs | null> {
  await connectMongo();
  return MetaRecommendation.findOneAndUpdate(
    { _id: input.recommendationId, workspaceId, campaignId: input.campaignId, status: "pending" },
    { $set: { status: input.decision, decidedAt: input.now, decidedByUserId: input.userId, updatedAt: input.now } },
    { new: true },
  ).lean<MetaRecommendationAttrs>();
}

// ── applying (Phase 3C) ───────────────────────────────────────────────────

/** A claim older than this is a crashed apply, and may be reclaimed. */
export const APPLY_CLAIM_STALE_MS = 5 * 60 * 1000;

/**
 * CLAIM a pending recommendation for application — atomically. Exactly one of
 * several concurrent callers gets the row; the rest get null. A decided,
 * superseded, applied or failed recommendation can never be claimed.
 */
export async function claimMetaRecommendationForApply(
  workspaceId: string,
  input: { campaignId: string; recommendationId: string; userId: string; now: Date },
): Promise<MetaRecommendationAttrs | null> {
  await connectMongo();
  return MetaRecommendation.findOneAndUpdate(
    {
      _id: input.recommendationId,
      workspaceId,
      campaignId: input.campaignId,
      $or: [
        { status: "pending" },
        { status: "applying", applyStartedAt: { $lt: new Date(input.now.getTime() - APPLY_CLAIM_STALE_MS) } },
      ],
    },
    { $set: { status: "applying", applyStartedAt: input.now, decidedByUserId: input.userId, updatedAt: input.now } },
    { new: true },
  ).lean<MetaRecommendationAttrs>();
}

/**
 * Settle a claimed recommendation — only the row still `applying` is touched.
 *   applied  the real action succeeded
 *   failed   the action was refused or Meta failed; nothing is marked as changed
 *   pending  nothing was attempted (e.g. another action held the lock) — retryable
 */
export async function settleMetaRecommendationApply(
  workspaceId: string,
  input: {
    campaignId: string;
    recommendationId: string;
    outcome: "applied" | "failed" | "pending";
    result?: Record<string, unknown> | null;
    error?: { code: string; message: string } | null;
    now: Date;
  },
): Promise<MetaRecommendationAttrs | null> {
  await connectMongo();
  const set: Record<string, unknown> = { status: input.outcome, updatedAt: input.now };
  if (input.outcome === "applied") {
    set.appliedAt = input.now;
    set.decidedAt = input.now;
    set.applyResult = input.result ?? null;
    set.applyError = null;
  } else if (input.outcome === "failed") {
    set.decidedAt = input.now;
    set.applyError = input.error ?? null;
  } else {
    set.applyStartedAt = null;
    set.decidedByUserId = null;
    set.applyError = input.error ?? null;
  }
  return MetaRecommendation.findOneAndUpdate(
    { _id: input.recommendationId, workspaceId, campaignId: input.campaignId, status: "applying" },
    { $set: set },
    { new: true },
  ).lean<MetaRecommendationAttrs>();
}

// ── the analysis snapshot ─────────────────────────────────────────────────

export type MetaAnalysisWrite = Omit<MetaAnalysisAttrs, "_id" | "workspaceId" | "campaignId">;

export async function saveMetaAnalysis(
  workspaceId: string,
  campaignId: string,
  analysis: MetaAnalysisWrite,
): Promise<MetaAnalysisAttrs | null> {
  await connectMongo();
  return MetaAnalysis.findOneAndUpdate(
    { workspaceId, campaignId },
    { $set: { ...analysis, workspaceId, campaignId }, $setOnInsert: { _id: crypto.randomUUID() } },
    { upsert: true, new: true },
  ).lean<MetaAnalysisAttrs>();
}

export async function findMetaAnalysis(workspaceId: string, campaignId: string): Promise<MetaAnalysisAttrs | null> {
  await connectMongo();
  return MetaAnalysis.findOne({ workspaceId, campaignId }).lean<MetaAnalysisAttrs>();
}

// ── retention and cascade ─────────────────────────────────────────────────

/** Settled recommendations older than the cutoff (90 days — §3.5.4's recommendation row). */
export async function purgeSettledMetaRecommendations(workspaceId: string, cutoff: Date): Promise<number> {
  await connectMongo();
  const result = await MetaRecommendation.deleteMany({
    workspaceId,
    status: { $in: ["approved", "dismissed", "superseded", "applied", "failed"] },
    updatedAt: { $lt: cutoff },
  });
  return result.deletedCount ?? 0;
}

export async function deleteMetaRecommendationsForWorkspace(
  workspaceId: string,
): Promise<{ recommendations: number; analyses: number }> {
  await connectMongo();
  const [recommendations, analyses] = await Promise.all([
    MetaRecommendation.deleteMany({ workspaceId }),
    MetaAnalysis.deleteMany({ workspaceId }),
  ]);
  return { recommendations: recommendations.deletedCount ?? 0, analyses: analyses.deletedCount ?? 0 };
}

export async function deleteMetaRecommendationsForPipeline(
  workspaceId: string,
  metaPipelineId: string,
): Promise<{ recommendations: number; analyses: number }> {
  await connectMongo();
  const [recommendations, analyses] = await Promise.all([
    MetaRecommendation.deleteMany({ workspaceId, metaPipelineId }),
    MetaAnalysis.deleteMany({ workspaceId, metaPipelineId }),
  ]);
  return { recommendations: recommendations.deletedCount ?? 0, analyses: analyses.deletedCount ?? 0 };
}
