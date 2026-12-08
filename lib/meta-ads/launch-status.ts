import { findMetaPipeline } from "../db/repo/meta-pipelines";
import {
  findMetaAdForCampaign,
  findMetaAdSetForCampaign,
  findMetaCampaignForPipeline,
} from "../db/repo/meta-campaigns";
import { listChanges } from "../db/repo/campaigns";
import { findJobRun } from "../db/repo/job-runs";
import { workerNotPickingUp } from "../queue/worker-health";
import { metaLaunchState, type MetaLaunchState, type MetaLaunchStep } from "./launch-state";

// ─────────────────────────────────────────────────────────────────────────────
// THE LAUNCH STATE, LOADED. Stored rows only — no Graph call, safe to poll.
//
// One loader for every screen that says whether a campaign launched — the
// status route the Launch modal polls, the Preview page and the campaign page —
// so they cannot disagree about the same pipeline.
// ─────────────────────────────────────────────────────────────────────────────

const STEP_OF_KIND: Readonly<Record<string, MetaLaunchStep>> = {
  campaign_created: "campaign",
  ad_set_created: "ad_set",
  ad_creative_created: "ad",
  ad_created: "ad",
};

export interface LoadedMetaLaunchState extends MetaLaunchState {
  /** True while launching and no worker has claimed the job after the grace period. */
  workerStalled: boolean;
  /** Meta's ids for what exists, so the screen can say exactly what is there. */
  metaIds: { campaign: string | null; adSet: string | null; ad: string | null };
}

export async function loadMetaLaunchState(
  workspaceId: string,
  metaPipelineId: string,
): Promise<LoadedMetaLaunchState | null> {
  const pipeline = await findMetaPipeline(workspaceId, metaPipelineId);
  if (!pipeline) return null;

  const campaign = await findMetaCampaignForPipeline(workspaceId, metaPipelineId);
  const [adSet, ad, job, changes] = await Promise.all([
    campaign ? findMetaAdSetForCampaign(workspaceId, campaign._id) : Promise.resolve(null),
    campaign ? findMetaAdForCampaign(workspaceId, campaign._id) : Promise.resolve(null),
    findJobRun(workspaceId, "meta_campaign.launch", metaPipelineId),
    campaign ? listChanges(workspaceId, { campaignId: campaign._id, limit: 20 }) : Promise.resolve([]),
  ]);

  // The most recent FAILED create names its own step (`detail.step`), or its kind does.
  const failure = changes.find((change) => change.outcome === "failed");
  const detailStep = (failure?.detail as { step?: string } | undefined)?.step;
  const failedStep: MetaLaunchStep | null =
    detailStep === "campaign" || detailStep === "ad_set"
      ? detailStep
      : detailStep === "ad_creative" || detailStep === "ad"
        ? "ad"
        : failure
          ? (STEP_OF_KIND[failure.kind] ?? null)
          : null;

  const state = metaLaunchState({
    stage: pipeline.stage,
    hasCampaign: Boolean(campaign),
    hasAdSet: Boolean(adSet),
    hasAd: Boolean(ad),
    lastErrorCode: pipeline.lastErrorCode ?? null,
    failedStep,
    jobStatus: job?.status ?? null,
  });

  return {
    ...state,
    workerStalled:
      state.state === "launching" &&
      workerNotPickingUp({ enqueuedAt: pipeline.updatedAt, claimedAt: job?.claimedAt, now: new Date() }),
    metaIds: {
      campaign: campaign?.metaCampaignId ?? null,
      adSet: adSet?.metaAdSetId ?? null,
      ad: ad?.metaAdId ?? null,
    },
  };
}
