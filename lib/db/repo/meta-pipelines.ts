import { connectMongo } from "../mongo";
import { MetaPipeline, type MetaPipelineAttrs } from "../models";
import type { CampaignObjective, MetaPipelineStage } from "../../domain/vocabulary";
import type { CtaType } from "../../creative/concepts";
import { toSetUnset, isEmptyUpdate } from "../update";
import { setMetaAdCreative } from "./meta-ad-plans";
import type { MetaAdPlanAttrs } from "../models";

// ─────────────────────────────────────────────────────────────────────────────
// Meta pipelines. `workspaceId` is the first argument of every function, which
// is what makes the tenancy filter impossible to forget (decision D9).
//
// THE STAGE ONLY MOVES FORWARD, enforced here with the same conditional
// `findOneAndUpdate` the Google stage machine uses — and for the same reason:
// two concurrent requests must not let the creative route finishing after the
// launch route drag a launched pipeline back to `creative_ready`.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The forward order.
 *
 * `launch_failed` shares a rank with `launch_pending` so a failed launch is
 * RETRYABLE — the same bend in the rule, for the same reason, as the Google
 * side: a terminal state that cannot be re-entered strands a pipeline forever.
 */
export const META_PIPELINE_STAGE_ORDER: Readonly<Record<MetaPipelineStage, number>> = {
  draft: 0,
  creative_ready: 1,
  launch_pending: 2,
  launch_failed: 2,
  launched: 3,
};

function stagesUpTo(stage: MetaPipelineStage): MetaPipelineStage[] {
  const rank = META_PIPELINE_STAGE_ORDER[stage];
  return (Object.keys(META_PIPELINE_STAGE_ORDER) as MetaPipelineStage[]).filter(
    (candidate) => META_PIPELINE_STAGE_ORDER[candidate] <= rank,
  );
}

export async function listMetaPipelines(
  workspaceId: string,
  limit = 50,
): Promise<MetaPipelineAttrs[]> {
  await connectMongo();
  return MetaPipeline.find({ workspaceId })
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(limit, 1), 200))
    .lean<MetaPipelineAttrs[]>();
}

/** `{ _id, workspaceId }` — NEVER `_id` alone (tenancy invariant 3). */
export async function findMetaPipeline(
  workspaceId: string,
  metaPipelineId: string,
): Promise<MetaPipelineAttrs | null> {
  await connectMongo();
  return MetaPipeline.findOne({ _id: metaPipelineId, workspaceId }).lean<MetaPipelineAttrs>();
}

export async function createMetaPipeline(
  workspaceId: string,
  input: {
    name: string;
    objective: CampaignObjective;
    budgetDailyMicros: number;
    landingPageUrl?: string;
    locationCode?: number;
  },
): Promise<MetaPipelineAttrs> {
  await connectMongo();
  const now = new Date();
  const created = await MetaPipeline.create({
    workspaceId,
    name: input.name,
    campaignType: "meta_ad",
    objective: input.objective,
    stage: "draft",
    budgetDailyMicros: input.budgetDailyMicros,
    landingPageUrl: input.landingPageUrl,
    locationCode: input.locationCode,
    createdAt: now,
    updatedAt: now,
  });
  return created.toObject() as MetaPipelineAttrs;
}

export async function updateMetaPipeline(
  workspaceId: string,
  metaPipelineId: string,
  patch: {
    name?: string;
    objective?: CampaignObjective;
    budgetDailyMicros?: number;
    landingPageUrl?: string | null;
    locationCode?: number | null;
  },
): Promise<MetaPipelineAttrs | null> {
  await connectMongo();
  const update = toSetUnset({ ...patch, updatedAt: new Date() });
  if (isEmptyUpdate(update)) return findMetaPipeline(workspaceId, metaPipelineId);
  return MetaPipeline.findOneAndUpdate({ _id: metaPipelineId, workspaceId }, update, {
    new: true,
  }).lean<MetaPipelineAttrs>();
}

/**
 * Store the ad's creative text.
 *
 * ── IT WRITES THE **AD**, NOT THE CAMPAIGN (Step 6g) ──
 *
 * Step 6c kept the creative on `MetaPipeline`, because a campaign had one of
 * everything and the Ad had no identity. Step 6g gives the Ad its own row and
 * the fields move with it — an Ad that did not own its own copy could never be
 * the thing a second ad varied.
 *
 * **This function is re-pointed rather than replaced, and that is the point.**
 * Its two callers — the merchant's own editor and "use this AI variant" — are
 * unchanged, so D59's guarantee survives the move without either of them being
 * edited: one implementation, so the text on the ad is always the text that
 * will be sent. `MetaPipeline`'s own creative fields are now READ-ONLY legacy;
 * `adPlanFromRow` falls back to them for a campaign written before this step
 * and nothing writes them again.
 *
 * Validated by `lib/meta-ads/ad-creative.ts` BEFORE it reaches here — this
 * repository does not validate, because a repository that quietly rewrote a
 * merchant's copy would make the reported warnings a lie.
 */
export async function setMetaCreative(
  workspaceId: string,
  metaPipelineId: string,
  creative: {
    primaryText: string;
    headline: string;
    description: string;
    callToAction: CtaType;
  },
): Promise<MetaAdPlanAttrs> {
  return setMetaAdCreative(workspaceId, metaPipelineId, creative);
}

/**
 * Move the stage forward, or do nothing.
 *
 * Returns null when the pipeline is missing OR the stage would have moved
 * backwards — the caller treats both as "not advanced", because in neither case
 * did the write happen.
 */
export async function advanceMetaPipelineStage(
  workspaceId: string,
  metaPipelineId: string,
  stage: MetaPipelineStage,
): Promise<MetaPipelineAttrs | null> {
  await connectMongo();
  return MetaPipeline.findOneAndUpdate(
    { _id: metaPipelineId, workspaceId, stage: { $in: stagesUpTo(stage) } },
    { $set: { stage, updatedAt: new Date() } },
    { new: true },
  ).lean<MetaPipelineAttrs>();
}

/**
 * Record that a Meta campaign this build created was DELETED on Meta and is being
 * replaced. `$addToSet`, so repeating it after a crash changes nothing. Native
 * driver, for the reason on the schema field.
 */
export async function recordReplacedMetaCampaign(
  workspaceId: string,
  metaPipelineId: string,
  replacedMetaCampaignId: string,
): Promise<number> {
  await connectMongo();
  await MetaPipeline.collection.updateOne(
    { _id: metaPipelineId as never, workspaceId },
    {
      $addToSet: { previousMetaCampaignIds: replacedMetaCampaignId },
      $set: { updatedAt: new Date() },
    },
  );
  const row = await MetaPipeline.findOne({ _id: metaPipelineId, workspaceId })
    .select({ previousMetaCampaignIds: 1 })
    .lean<{ previousMetaCampaignIds?: string[] }>();
  return row?.previousMetaCampaignIds?.length ?? 0;
}

/**
 * Put a launched (or failed) build back to `creative_ready` so it can be launched
 * again, and clear the old failure. Conditional on the stage, so a build that is
 * mid-launch is never reopened.
 */
export async function reopenMetaPipelineForLaunch(
  workspaceId: string,
  metaPipelineId: string,
): Promise<boolean> {
  await connectMongo();
  const result = await MetaPipeline.updateOne(
    { _id: metaPipelineId, workspaceId, stage: { $in: ["launched", "launch_failed", "creative_ready"] } },
    {
      $set: { stage: "creative_ready", updatedAt: new Date() },
      $unset: { lastErrorCode: "", lastErrorAt: "" },
    },
  );
  return result.matchedCount > 0;
}

/** The CODE only, never a provider message. */
export async function markMetaPipelineLaunchFailed(
  workspaceId: string,
  metaPipelineId: string,
  code: string,
): Promise<void> {
  await connectMongo();
  const now = new Date();
  await MetaPipeline.updateOne(
    { _id: metaPipelineId, workspaceId },
    { $set: { stage: "launch_failed", lastErrorCode: code, lastErrorAt: now, updatedAt: now } },
  );
}

export async function deleteMetaPipelinesForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const result = await MetaPipeline.deleteMany({ workspaceId });
  return result.deletedCount ?? 0;
}

/**
 * Remove ONE Meta build. `{ _id, workspaceId }`, never `_id` alone.
 *
 * Called by `deleteMetaPipelineCascade` AFTER everything that hangs off this
 * pipeline is gone, so a failure part-way leaves the parent — and therefore the
 * only row that can find the children — rather than orphans.
 */
export async function deleteMetaPipeline(
  workspaceId: string,
  metaPipelineId: string,
): Promise<number> {
  await connectMongo();
  const result = await MetaPipeline.deleteOne({ _id: metaPipelineId, workspaceId });
  return result.deletedCount ?? 0;
}
