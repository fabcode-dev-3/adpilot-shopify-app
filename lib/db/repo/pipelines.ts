import { connectMongo } from "../mongo";
import { Pipeline, type PipelineAttrs } from "../models";
import type {
  CampaignObjective,
  AppStore,
  CampaignType,
  PipelineStage,
} from "../../domain/vocabulary";
import { toSetUnset, isEmptyUpdate } from "../update";

// ─────────────────────────────────────────────────────────────────────────────
// Pipelines. `workspaceId` is the first argument of every function here, which
// is what makes the tenancy filter impossible to forget (decision D9).
//
// THE STAGE ONLY EVER MOVES FORWARD, AND THIS FILE IS WHERE THAT IS ENFORCED.
// CLAUDE.md's rule: "Never advance a pipeline backwards — an earlier step must
// not drag a later pipeline back; re-reading keywords is not un-writing ad
// copy." A `stage` field with a plain setter would break that on the first
// concurrent request: the keywords route finishing after the copy route would
// write `keywords_ready` over `copy_ready` and lose a merchant's generated ads.
//
// `advanceStage` is a CONDITIONAL `findOneAndUpdate` — it only writes when the
// current stage is strictly earlier — so the ordering is decided by the
// database rather than by whichever request happens to arrive last.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The forward order. A stage's index is its position; a write to an equal or
 * earlier stage is refused.
 *
 * `launch_failed` sits at the same rank as `launch_pending` deliberately: a
 * failed launch must be retryable, so it has to be possible to move from
 * `launch_failed` back to `launch_pending` and forward again. It is the one
 * place the "forward only" rule bends, and it bends because a terminal failure
 * state that cannot be retried would strand a pipeline permanently.
 */
export const PIPELINE_STAGE_ORDER: Readonly<Record<PipelineStage, number>> = {
  draft: 0,
  keywords_ready: 1,
  copy_ready: 2,
  launch_pending: 3,
  launch_failed: 3,
  launched: 4,
};

export function isForwardStage(from: PipelineStage, to: PipelineStage): boolean {
  return PIPELINE_STAGE_ORDER[to] >= PIPELINE_STAGE_ORDER[from];
}

/** Stages strictly earlier than `stage`, for the conditional update's filter. */
function stagesBefore(stage: PipelineStage): PipelineStage[] {
  const rank = PIPELINE_STAGE_ORDER[stage];
  return (Object.keys(PIPELINE_STAGE_ORDER) as PipelineStage[]).filter(
    (candidate) => PIPELINE_STAGE_ORDER[candidate] <= rank,
  );
}

export async function listPipelines(
  workspaceId: string,
  limit = 50,
): Promise<PipelineAttrs[]> {
  await connectMongo();
  return Pipeline.find({ workspaceId })
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(limit, 1), 200))
    .lean<PipelineAttrs[]>();
}

/**
 * One pipeline. `{ _id, workspaceId }` — NEVER `_id` alone.
 *
 * Tenancy invariant 3: "A document id is never an authorization check." A
 * pipeline id is a UUID, which makes guessing impractical and is not a
 * permission model.
 */
export async function findPipeline(
  workspaceId: string,
  pipelineId: string,
): Promise<PipelineAttrs | null> {
  await connectMongo();
  return Pipeline.findOne({ _id: pipelineId, workspaceId }).lean<PipelineAttrs>();
}

export async function createPipeline(
  workspaceId: string,
  input: {
    name: string;
    campaignType: CampaignType;
    objective: CampaignObjective;
    budgetDailyMicros: number;
    landingPageUrl?: string;
    locationCode?: number;
    feedLabel?: string;
    appStore?: AppStore;
    appId?: string;
    businessName?: string;
    youtubeVideoId?: string;
  },
): Promise<PipelineAttrs> {
  await connectMongo();
  const now = new Date();
  const created = await Pipeline.create({
    workspaceId,
    name: input.name,
    campaignType: input.campaignType,
    objective: input.objective,
    stage: "draft",
    budgetDailyMicros: input.budgetDailyMicros,
    landingPageUrl: input.landingPageUrl,
    locationCode: input.locationCode,
    feedLabel: input.feedLabel,
    appStore: input.appStore,
    appId: input.appId,
    businessName: input.businessName,
    youtubeVideoId: input.youtubeVideoId,
    createdAt: now,
    updatedAt: now,
  });
  return created.toObject() as PipelineAttrs;
}

export async function updatePipeline(
  workspaceId: string,
  pipelineId: string,
  patch: {
    name?: string;
    objective?: CampaignObjective;
    budgetDailyMicros?: number;
    landingPageUrl?: string | null;
    locationCode?: number | null;
    /** The ceiling the budget check's "Apply Bid Cap" writes. */
    bidCapMicros?: number | null;
    /** The four the keyword step's research settings grid edits. */
    targetCplMicros?: number | null;
    aovMicros?: number | null;
    targetRoas?: number | null;
    targetMarketName?: string | null;
    /** Shopping: the Merchant Center feed label. */
    feedLabel?: string | null;
    /** Local store visits and YouTube: the business name shown on the ads. */
    businessName?: string | null;
    /** YouTube: the video, by its 11-character id. */
    youtubeVideoId?: string | null;
    /** App promotion: the app, always written as a pair. Draft only. */
    appStore?: "google_play" | "apple_app_store";
    appId?: string;
  },
): Promise<PipelineAttrs | null> {
  await connectMongo();

  const update = toSetUnset({ ...patch, updatedAt: new Date() });
  if (isEmptyUpdate(update)) return findPipeline(workspaceId, pipelineId);

  return Pipeline.findOneAndUpdate({ _id: pipelineId, workspaceId }, update, {
    new: true,
  }).lean<PipelineAttrs>();
}

/**
 * Move the stage forward, or do nothing.
 *
 * Returns null when the pipeline is missing OR when the stage would have moved
 * backwards — the caller treats both as "not advanced", because in neither case
 * did the write happen and in neither case is anything wrong. A caller that
 * needs to tell them apart re-reads.
 */
export async function advanceStage(
  workspaceId: string,
  pipelineId: string,
  stage: PipelineStage,
): Promise<PipelineAttrs | null> {
  await connectMongo();
  return Pipeline.findOneAndUpdate(
    {
      _id: pipelineId,
      workspaceId,
      // The condition that makes the ordering the database's decision.
      stage: { $in: stagesBefore(stage) },
    },
    { $set: { stage, updatedAt: new Date() } },
    { new: true },
  ).lean<PipelineAttrs>();
}

/**
 * Record a classified launch failure.
 *
 * The CODE only, never a provider message — the same rule the connection's
 * `lastErrorCode` follows, for the same reason.
 */
export async function markPipelineLaunchFailed(
  workspaceId: string,
  pipelineId: string,
  code: string,
  message?: string | null,
): Promise<void> {
  await connectMongo();
  const now = new Date();
  await Pipeline.updateOne(
    { _id: pipelineId, workspaceId },
    {
      $set: { stage: "launch_failed", lastErrorCode: code, lastErrorAt: now, updatedAt: now, ...messageSet(message) },
      ...(message ? {} : { $unset: { lastErrorMessage: "" } }),
    },
  );
}

/**
 * Record a classified failure WITHOUT moving the stage.
 *
 * For a RELAUNCH. `markPipelineLaunchFailed` sets `stage: "launch_failed"`,
 * which is right for a build that never launched and wrong for one that did:
 * the campaign this pipeline launched still exists in our records, and dragging
 * the stage back to `launch_failed` would make every screen read the build as
 * never having launched at all — the "never advance a pipeline backwards" rule,
 * broken by the error path rather than by a step.
 *
 * So the code is recorded (the merchant still needs to know why the relaunch
 * failed) and the stage is left exactly where the successful launch put it.
 */
export async function recordPipelineError(
  workspaceId: string,
  pipelineId: string,
  code: string,
  message?: string | null,
): Promise<void> {
  await connectMongo();
  const now = new Date();
  await Pipeline.updateOne(
    { _id: pipelineId, workspaceId },
    {
      $set: { lastErrorCode: code, lastErrorAt: now, updatedAt: now, ...messageSet(message) },
      ...(message ? {} : { $unset: { lastErrorMessage: "" } }),
    },
  );
}

export async function clearPipelineError(
  workspaceId: string,
  pipelineId: string,
): Promise<void> {
  await connectMongo();
  await Pipeline.updateOne(
    { _id: pipelineId, workspaceId },
    { $set: { updatedAt: new Date() }, $unset: { lastErrorCode: "", lastErrorMessage: "", lastErrorAt: "" } },
  );
}

/** The failure sentence to store: trimmed and capped, or nothing. */
function messageSet(message?: string | null): { lastErrorMessage?: string } {
  const text = message?.trim();
  return text ? { lastErrorMessage: text.slice(0, 600) } : {};
}

export async function deletePipeline(
  workspaceId: string,
  pipelineId: string,
): Promise<number> {
  await connectMongo();
  const result = await Pipeline.deleteOne({ _id: pipelineId, workspaceId });
  return result.deletedCount ?? 0;
}

/** Part of the workspace-deletion cascade. */
export async function deletePipelinesForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const result = await Pipeline.deleteMany({ workspaceId });
  return result.deletedCount ?? 0;
}
