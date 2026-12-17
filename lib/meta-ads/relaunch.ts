import { readMetaCampaignStatus, type MetaApiResult, type MetaObjectStatus } from "./api";
import { findMetaConnection } from "../db/repo/connections";
import {
  deleteMetaLaunchRecordForPipeline,
  findMetaCampaign,
  markMetaCampaignStatusUnconfirmed,
  recordMetaChange,
  setMetaCampaignLocalStatus,
} from "../db/repo/meta-campaigns";
import {
  findMetaPipeline,
  recordReplacedMetaCampaign,
  reopenMetaPipelineForLaunch,
} from "../db/repo/meta-pipelines";
import { deleteMetaInsightsForPipeline } from "../db/repo/meta-insights";
import { deleteMetaRecommendationsForPipeline } from "../db/repo/meta-recommendations";
import { acquireMetaActionLock, releaseMetaActionLock } from "../db/repo/meta-action-locks";
import { appendAuditLog } from "../db/repo/audit";
import { localStatusFromMeta } from "./insights";
import type { MetaCampaignAttrs } from "../db/models";

// ─────────────────────────────────────────────────────────────────────────────
// PREPARING A RELAUNCH OF A META CAMPAIGN THAT WAS DELETED ON META.
//
// A relaunch is a NEW campaign, so there is nothing to resume: Meta's delete is
// terminal. What this does is the part that has to be right before any launch:
// confirm, from Meta itself, that the campaign is really gone, and clear the
// checkpoints that point at it — because the launch ADOPTS a stored campaign id
// first, and adopting a deleted one would "launch" onto nothing.
//
// IT CREATES NOTHING ON META. The launch itself is the ordinary Preview & launch
// flow (readiness, Meta's own validate pass, the queue), reached next. A relaunch
// that bypassed it would be a second launch door with its own rules.
//
// ── ONLY A VERIFIED DELETE QUALIFIES ──
//
//   DELETED   → eligible.
//   ARCHIVED  → refused. An archived campaign is not gone and Meta can restore
//               it, so relaunching beside it risks two campaigns spending one
//               budget.
//   ACTIVE / PAUSED → refused, and the stored status is corrected from this
//               confirmed read.
//   unreadable / unrecognised → refused. A failed read is never a finding, and
//               here the finding costs real money.
//
// ── WHAT IS CLEARED, AND WHAT IS KEPT ──
//
// The old campaign's checkpoint rows and its SAVED stats, analysis and
// recommendations are removed (a new campaign must not inherit a dead one's
// figures). The deleted campaign's id is kept on the build, which is what gives
// the next campaign a distinct name. The 24-month change log is untouched.
// ─────────────────────────────────────────────────────────────────────────────

export interface RelaunchPorts {
  now: () => Date;
  findCampaign: (workspaceId: string, campaignId: string) => Promise<MetaCampaignAttrs | null>;
  findPipeline: typeof findMetaPipeline;
  findConnection: typeof findMetaConnection;
  readStatus: (workspaceId: string, metaCampaignId: string) => Promise<MetaApiResult<MetaObjectStatus>>;
  setCampaignStatus: typeof setMetaCampaignLocalStatus;
  markUnconfirmed: typeof markMetaCampaignStatusUnconfirmed;
  acquireLock: typeof acquireMetaActionLock;
  releaseLock: typeof releaseMetaActionLock;
  recordReplaced: typeof recordReplacedMetaCampaign;
  deleteInsights: typeof deleteMetaInsightsForPipeline;
  deleteRecommendations: typeof deleteMetaRecommendationsForPipeline;
  deleteLaunchRecord: typeof deleteMetaLaunchRecordForPipeline;
  reopenPipeline: typeof reopenMetaPipelineForLaunch;
  recordChange: typeof recordMetaChange;
  audit: typeof appendAuditLog;
}

export function defaultRelaunchPorts(): RelaunchPorts {
  return {
    now: () => new Date(),
    findCampaign: findMetaCampaign,
    findPipeline: findMetaPipeline,
    findConnection: findMetaConnection,
    readStatus: readMetaCampaignStatus,
    setCampaignStatus: setMetaCampaignLocalStatus,
    markUnconfirmed: markMetaCampaignStatusUnconfirmed,
    acquireLock: acquireMetaActionLock,
    releaseLock: releaseMetaActionLock,
    recordReplaced: recordReplacedMetaCampaign,
    deleteInsights: deleteMetaInsightsForPipeline,
    deleteRecommendations: deleteMetaRecommendationsForPipeline,
    deleteLaunchRecord: deleteMetaLaunchRecordForPipeline,
    reopenPipeline: reopenMetaPipelineForLaunch,
    recordChange: recordMetaChange,
    audit: appendAuditLog,
  };
}

export type MetaRelaunchResult =
  | {
      ok: true;
      metaPipelineId: string;
      replacedMetaCampaignId: string;
      relaunchCount: number;
      message: string;
    }
  | { ok: false; code: string; message: string; httpStatus: number };

function refuse(code: string, message: string, httpStatus = 409): MetaRelaunchResult {
  return { ok: false, code, message, httpStatus };
}

function normalizeAccount(id: unknown): string | null {
  const text = typeof id === "string" || typeof id === "number" ? String(id).replace(/^act_/, "") : "";
  return /^\d{1,20}$/.test(text) ? text : null;
}

export async function prepareMetaRelaunch(
  workspaceId: string,
  campaignId: string,
  actorUserId: string,
  ports: RelaunchPorts = defaultRelaunchPorts(),
): Promise<MetaRelaunchResult> {
  const campaign = await ports.findCampaign(workspaceId, campaignId);
  if (!campaign) return refuse("not_found", "That Meta campaign was not found.", 404);

  const pipeline = await ports.findPipeline(workspaceId, campaign.metaPipelineId);
  if (!pipeline) return refuse("not_found", "The campaign this belongs to was not found.", 404);
  if (pipeline.stage === "launch_pending") {
    return refuse("launching", "A launch for this campaign is still running. Wait for it to finish first.");
  }

  const connection = await ports.findConnection(workspaceId);
  if (!connection || !connection.accessTokenEnc || !connection.adAccountId) {
    return refuse("no_connection", "This workspace's Meta connection is not usable, so nothing was asked of Meta and nothing was changed.");
  }

  const token = await ports.acquireLock(workspaceId, campaign._id, "relaunch", ports.now());
  if (!token) return refuse("action_in_progress", "Another change to this campaign is still running. Wait for it to finish.");

  try {
    // ── 1. ASK META, NOT OUR OWN RECORD ──
    const live = await ports.readStatus(workspaceId, campaign.metaCampaignId);
    if (!live.ok) {
      await ports.markUnconfirmed(workspaceId, campaign._id);
      return refuse(
        live.classified.code,
        `${live.message} Meta could not be asked whether this campaign still exists, so nothing was changed. ` +
          "If you deleted it a while ago, Meta may no longer return it — in that case launch a new campaign from Campaigns instead.",
        502,
      );
    }

    // ── 2. THE SAME AD ACCOUNT ──
    const liveAccount = normalizeAccount(live.value.accountId);
    const connectedAccount = normalizeAccount(connection.adAccountId);
    if (liveAccount === null || connectedAccount === null || liveAccount !== connectedAccount) {
      return refuse("account_mismatch", "This campaign does not belong to the ad account this workspace is connected to now, so nothing was changed.");
    }

    // ── 3. ONLY A VERIFIED DELETE QUALIFIES ──
    const confirmedAt = ports.now();
    const rawStatus = typeof live.value.status === "string" ? live.value.status.toUpperCase() : "";
    if (rawStatus !== "DELETED") {
      const local = localStatusFromMeta(live.value.status);
      if (local === "unknown") {
        await ports.markUnconfirmed(workspaceId, campaign._id);
        return refuse("status_unknown", "Meta reported a status AutoAds AI does not recognise, so nothing was changed.");
      }
      await ports.setCampaignStatus(workspaceId, campaign._id, local, confirmedAt);
      if (rawStatus === "ARCHIVED") {
        return refuse(
          "archived",
          "This campaign is archived on Meta, not deleted. An archived campaign can be restored, so a relaunch would risk two campaigns spending one budget. Restore it, or delete it in Meta Ads Manager, then try again.",
        );
      }
      return refuse(
        "still_live",
        "Meta says this campaign still exists, so it cannot be relaunched. Its status here has been corrected from what Meta reported.",
      );
    }

    // ── 4. MARK IT REMOVED (a confirmed fact), THEN CLEAR WHAT POINTS AT IT ──
    await ports.setCampaignStatus(workspaceId, campaign._id, "removed", confirmedAt);

    // The replaced id is recorded FIRST: if this stops half-way, running it
    // again finishes the job ($addToSet) and the name is already distinct.
    const relaunchCount = await ports.recordReplaced(workspaceId, campaign.metaPipelineId, campaign.metaCampaignId);
    await ports.deleteInsights(workspaceId, campaign.metaPipelineId);
    await ports.deleteRecommendations(workspaceId, campaign.metaPipelineId);
    await ports.deleteLaunchRecord(workspaceId, campaign.metaPipelineId);
    await ports.reopenPipeline(workspaceId, campaign.metaPipelineId);

    await ports.recordChange(workspaceId, {
      campaignId: null,
      metaPipelineId: campaign.metaPipelineId,
      kind: "campaign_removed",
      outcome: "applied",
      metaResourceId: campaign.metaCampaignId,
      actorUserId,
      detail: { reconciled: true, relaunchPrepared: true, note: "read from Meta; nothing was changed on the account" },
    });
    await ports.audit({
      workspaceId,
      userId: actorUserId,
      action: "campaign.reconciled",
      outcome: "success",
      platform: "meta",
      detail: {
        relaunchPrepared: true,
        metaPipelineId: campaign.metaPipelineId,
        replacedMetaCampaignId: campaign.metaCampaignId,
        relaunchCount,
      },
    });

    return {
      ok: true,
      metaPipelineId: campaign.metaPipelineId,
      replacedMetaCampaignId: campaign.metaCampaignId,
      relaunchCount,
      message:
        "Meta confirms the campaign is deleted. The build is ready to launch again as a new campaign. " +
        "Nothing has been created yet — review it and press Launch.",
    };
  } finally {
    await ports.releaseLock(workspaceId, campaign._id, token);
  }
}
