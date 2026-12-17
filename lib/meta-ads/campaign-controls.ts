import { localStatusFromMeta } from "./insights";
import { readMetaCampaignStatus, setMetaObjectStatus, type MetaApiResult, type MetaObjectStatus } from "./api";
import { findMetaConnection } from "../db/repo/connections";
import {
  findMetaAdForCampaign,
  findMetaAdSetForCampaign,
  findMetaCampaign,
  markMetaCampaignStatusUnconfirmed,
  recordMetaChange,
  setMetaAdLocalStatus,
  setMetaAdSetLocalStatus,
  setMetaCampaignLocalStatus,
} from "../db/repo/meta-campaigns";
import { findMetaPipeline } from "../db/repo/meta-pipelines";
import { acquireMetaActionLock, releaseMetaActionLock } from "../db/repo/meta-action-locks";
import type { MetaCampaignAttrs } from "../db/models/MetaCampaign";

// ─────────────────────────────────────────────────────────────────────────────
// MANUAL PAUSE / RESUME FOR ONE LAUNCHED META CAMPAIGN.
//
// ── META FIRST, ALWAYS (D1) ──
//
// Every action starts by READING the campaign's live status from Meta, and a
// local status is written only after the Meta write it describes SUCCEEDED,
// with the instant it did. A failed Meta call changes nothing locally — the
// merchant is never told spend stopped when it did not.
//
// ── RESUME ACTIVATES ALL THREE, BOTTOM UP ──
//
// Launch creates the campaign, ad set and ad PAUSED, so a resume must activate
// all three (D53). They are activated ad → ad set → campaign: delivery needs
// the campaign active, so nothing can serve until the LAST step succeeds, and a
// failure part-way leaves the campaign paused — never live with a paused child
// that the screen does not mention. Pause needs only the campaign: a paused
// campaign serves nothing whatever its children say.
//
// ── NOT A SOURCE OF TRUTH ──
//
// `localStatus` stays a confirmed SNAPSHOT. An unreadable or unrecognised live
// status is `unknown` — never `removed` — and no action is taken on it.
//
// ── ISOLATION ──
//
// The campaign is read `{ _id, workspaceId }`; every Graph call runs on THIS
// workspace's credential; and Meta's own `account_id` for the campaign must
// match the workspace's connected ad account, or nothing is sent.
// ─────────────────────────────────────────────────────────────────────────────

export type MetaCampaignAction = "pause" | "resume";

export interface ControlPorts {
  now: () => Date;
  findCampaign: (workspaceId: string, campaignId: string) => Promise<MetaCampaignAttrs | null>;
  findConnection: typeof findMetaConnection;
  findPipeline: typeof findMetaPipeline;
  findAdSet: typeof findMetaAdSetForCampaign;
  findAd: typeof findMetaAdForCampaign;
  readStatus: (workspaceId: string, metaCampaignId: string) => Promise<MetaApiResult<MetaObjectStatus>>;
  setStatus: typeof setMetaObjectStatus;
  setCampaignStatus: typeof setMetaCampaignLocalStatus;
  setAdSetStatus: typeof setMetaAdSetLocalStatus;
  setAdStatus: typeof setMetaAdLocalStatus;
  markUnconfirmed: typeof markMetaCampaignStatusUnconfirmed;
  recordChange: typeof recordMetaChange;
  acquireLock: typeof acquireMetaActionLock;
  releaseLock: typeof releaseMetaActionLock;
}

export function defaultControlPorts(): ControlPorts {
  return {
    now: () => new Date(),
    findCampaign: findMetaCampaign,
    findConnection: findMetaConnection,
    findPipeline: findMetaPipeline,
    findAdSet: findMetaAdSetForCampaign,
    findAd: findMetaAdForCampaign,
    readStatus: readMetaCampaignStatus,
    setStatus: setMetaObjectStatus,
    setCampaignStatus: setMetaCampaignLocalStatus,
    setAdSetStatus: setMetaAdSetLocalStatus,
    setAdStatus: setMetaAdLocalStatus,
    markUnconfirmed: markMetaCampaignStatusUnconfirmed,
    recordChange: recordMetaChange,
    acquireLock: acquireMetaActionLock,
    releaseLock: releaseMetaActionLock,
  };
}

export type ControlResult =
  | { ok: true; status: "paused" | "enabled"; changed: boolean; message: string }
  | { ok: false; code: string; message: string; httpStatus: number };

function refuse(code: string, message: string, httpStatus: number): ControlResult {
  return { ok: false, code, message, httpStatus };
}

function normalizeAccount(id: unknown): string | null {
  return typeof id === "string" && /^(act_)?\d{1,30}$/.test(id) ? id.replace(/^act_/, "") : null;
}

export async function controlMetaCampaign(
  workspaceId: string,
  campaignId: string,
  action: MetaCampaignAction,
  actorUserId: string,
  ports: ControlPorts = defaultControlPorts(),
): Promise<ControlResult> {
  const campaign = await ports.findCampaign(workspaceId, campaignId);
  if (!campaign) return refuse("not_found", "That Meta campaign was not found.", 404);

  const connection = await ports.findConnection(workspaceId);
  if (!connection || !connection.accessTokenEnc || !connection.adAccountId) {
    return refuse("no_connection", "This workspace's Meta connection is not usable, so nothing was sent to Meta.", 409);
  }

  // A launch still running owns the campaign's objects — do not race it.
  const pipeline = await ports.findPipeline(workspaceId, campaign.metaPipelineId);
  if (pipeline?.stage === "launch_pending") {
    return refuse("launching", "This campaign is still being launched. Wait for the launch to finish.", 409);
  }

  // ── ONE ACTION AT A TIME ──────────────────────────────────────────────
  const token = await ports.acquireLock(workspaceId, campaign._id, action, ports.now());
  if (!token) {
    return refuse("action_in_progress", "Another pause or resume for this campaign is still running. Wait for it to finish.", 409);
  }

  try {
    // ── 1. THE LIVE STATUS, FROM META ─────────────────────────────────
    const live = await ports.readStatus(workspaceId, campaign.metaCampaignId);
    if (!live.ok) {
      await ports.markUnconfirmed(workspaceId, campaign._id);
      return refuse(
        live.classified.code,
        `${live.message} AutoAds AI could not read this campaign's live status, so nothing was sent to Meta.`,
        502,
      );
    }

    // ── 2. THE SAME AD ACCOUNT ─────────────────────────────────────────
    const liveAccount = normalizeAccount(live.value.accountId);
    const connectedAccount = normalizeAccount(connection.adAccountId);
    if (liveAccount === null || connectedAccount === null || liveAccount !== connectedAccount) {
      return refuse(
        "account_mismatch",
        "This campaign does not belong to the ad account this workspace is connected to now, so nothing was sent to Meta.",
        409,
      );
    }

    const current = localStatusFromMeta(live.value.status);
    const confirmedAt = ports.now();
    if (current === "unknown") {
      await ports.markUnconfirmed(workspaceId, campaign._id);
      return refuse("status_unknown", "Meta reported a status AutoAds AI does not recognise, so nothing was changed.", 409);
    }
    if (current === "removed") {
      await ports.setCampaignStatus(workspaceId, campaign._id, "removed", confirmedAt);
      return refuse("removed", "Meta reports this campaign as deleted or archived. It cannot be paused or resumed.", 409);
    }

    // ALREADY PAUSED on Meta — record the confirmed snapshot, change nothing.
    // (Resume does NOT short-circuit on an ACTIVE campaign: its ad set or ad can
    // still be paused, so all three are set active; that is harmless if they are.)
    if (action === "pause" && current === "paused") {
      await ports.setCampaignStatus(workspaceId, campaign._id, "paused", confirmedAt);
      return { ok: true, status: "paused", changed: false, message: "This campaign is already paused on Meta." };
    }

    return action === "pause"
      ? await pause(workspaceId, campaign, actorUserId, ports)
      : await resume(workspaceId, campaign, actorUserId, ports);
  } finally {
    await ports.releaseLock(workspaceId, campaign._id, token);
  }
}

async function pause(
  workspaceId: string,
  campaign: MetaCampaignAttrs,
  actorUserId: string,
  ports: ControlPorts,
): Promise<ControlResult> {
  const result = await ports.setStatus({ workspaceId, metaObjectId: campaign.metaCampaignId, status: "PAUSED" });
  if (!result.ok || !result.value.success) {
    const code = result.ok ? "unknown" : result.classified.code;
    await ports.recordChange(workspaceId, {
      campaignId: campaign._id,
      metaPipelineId: campaign.metaPipelineId,
      kind: "campaign_paused",
      outcome: "failed",
      errorCode: code,
      metaResourceId: campaign.metaCampaignId,
      actorUserId,
      detail: { level: "campaign" },
    });
    return refuse(code, `${result.ok ? "Meta did not confirm the change." : result.message} The campaign was not paused.`, 502);
  }
  await ports.setCampaignStatus(workspaceId, campaign._id, "paused", ports.now());
  await ports.recordChange(workspaceId, {
    campaignId: campaign._id,
    metaPipelineId: campaign.metaPipelineId,
    kind: "campaign_paused",
    outcome: "applied",
    metaResourceId: campaign.metaCampaignId,
    actorUserId,
    detail: { level: "campaign" },
  });
  return { ok: true, status: "paused", changed: true, message: "Paused on Meta. The campaign has stopped delivering." };
}

async function resume(
  workspaceId: string,
  campaign: MetaCampaignAttrs,
  actorUserId: string,
  ports: ControlPorts,
): Promise<ControlResult> {
  const [adSet, ad] = await Promise.all([
    ports.findAdSet(workspaceId, campaign._id),
    ports.findAd(workspaceId, campaign._id),
  ]);
  if (!adSet || !ad) {
    return refuse(
      "incomplete_launch",
      "This campaign's ad set or ad was never created, so it cannot be resumed. Finish the launch first.",
      409,
    );
  }

  // Bottom up: nothing can serve until the campaign itself is activated last.
  const steps: { level: "ad" | "ad_set" | "campaign"; metaId: string }[] = [
    { level: "ad", metaId: ad.metaAdId },
    { level: "ad_set", metaId: adSet.metaAdSetId },
    { level: "campaign", metaId: campaign.metaCampaignId },
  ];
  const activated: string[] = [];

  for (const step of steps) {
    const result = await ports.setStatus({ workspaceId, metaObjectId: step.metaId, status: "ACTIVE" });
    if (!result.ok || !result.value.success) {
      const code = result.ok ? "unknown" : result.classified.code;
      await ports.recordChange(workspaceId, {
        campaignId: campaign._id,
        metaPipelineId: campaign.metaPipelineId,
        kind: "campaign_resumed",
        outcome: "failed",
        errorCode: code,
        metaResourceId: step.metaId,
        actorUserId,
        detail: { failedLevel: step.level, activated },
      });
      return refuse(
        code,
        `${result.ok ? "Meta did not confirm the change." : result.message} The campaign was NOT resumed and is still ` +
          "paused, so nothing is spending." +
          (activated.length ? ` Already set active on Meta: ${activated.join(" and ")} — they serve nothing while the campaign is paused.` : ""),
        502,
      );
    }
    // That object's own change is confirmed — record it before the next call.
    const at = ports.now();
    if (step.level === "ad") await ports.setAdStatus(workspaceId, ad._id, "enabled", at);
    if (step.level === "ad_set") await ports.setAdSetStatus(workspaceId, adSet._id, "enabled", at);
    if (step.level === "campaign") await ports.setCampaignStatus(workspaceId, campaign._id, "enabled", at);
    activated.push(step.level === "ad_set" ? "the ad set" : `the ${step.level}`);
  }

  await ports.recordChange(workspaceId, {
    campaignId: campaign._id,
    metaPipelineId: campaign.metaPipelineId,
    kind: "campaign_resumed",
    outcome: "applied",
    metaResourceId: campaign.metaCampaignId,
    actorUserId,
    detail: { activated: ["ad", "ad_set", "campaign"] },
  });
  return {
    ok: true,
    status: "enabled",
    changed: true,
    message: "Resumed on Meta: the campaign, ad set and ad are active. It can now spend its daily budget.",
  };
}
