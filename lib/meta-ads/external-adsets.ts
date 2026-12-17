import { readMetaCampaignAdSets, setMetaObjectStatus, type MetaApiResult, type MetaCampaignAdSet } from "./api";
import { findMetaConnection } from "../db/repo/connections";
import { acquireMetaActionLock, releaseMetaActionLock } from "../db/repo/meta-action-locks";
import { appendAuditLog } from "../db/repo/audit";

// ─────────────────────────────────────────────────────────────────────────────
// PAUSE / RESUME ONE AD SET of a Meta campaign AutoAds AI did not create.
//
// Nothing is stored; one audit row (`campaign.structure_status_changed`). The id
// must come from the live read of THIS campaign on the connected ad account.
// Meta is written first (D1). Resuming an ad set does not resume its campaign.
// ─────────────────────────────────────────────────────────────────────────────

export interface ExistingMetaAdSet {
  id: string;
  name: string;
  status: string;
  effectiveStatus: string | null;
}

type Failure = { ok: false; code: string; message: string; httpStatus: number };
export type AdSetsResult<T> = ({ ok: true } & T) | Failure;
const refuse = (code: string, message: string, httpStatus = 409): Failure => ({ ok: false, code, message, httpStatus });
const normalizeId = (id: unknown): string | null =>
  typeof id === "string" && /^(act_)?\d{1,30}$/.test(id) ? id.replace(/^act_/, "") : null;

export interface ExternalAdSetPorts {
  now: () => Date;
  findConnection: typeof findMetaConnection;
  readAdSets: (
    workspaceId: string,
    metaCampaignId: string,
  ) => Promise<MetaApiResult<{ adSets: MetaCampaignAdSet[]; truncated: boolean }>>;
  setStatus: typeof setMetaObjectStatus;
  acquireLock: typeof acquireMetaActionLock;
  releaseLock: typeof releaseMetaActionLock;
  audit: typeof appendAuditLog;
}

export function defaultExternalAdSetPorts(): ExternalAdSetPorts {
  return {
    now: () => new Date(),
    findConnection: findMetaConnection,
    readAdSets: readMetaCampaignAdSets,
    setStatus: setMetaObjectStatus,
    acquireLock: acquireMetaActionLock,
    releaseLock: releaseMetaActionLock,
    audit: appendAuditLog,
  };
}

// Shares the lock the campaign controls and the targeting edit take.
const lockKey = (campaignId: string) => `ext.${campaignId}`;

async function prepare(ports: ExternalAdSetPorts, workspaceId: string, campaignId: string) {
  if (!/^\d{1,32}$/.test(campaignId)) return refuse("bad_id", "That campaign id is not usable.", 400);
  const connection = await ports.findConnection(workspaceId);
  if (!connection || !connection.accessTokenEnc || !connection.adAccountId) {
    return refuse("no_connection", "This workspace's Meta connection is not usable, so nothing was sent to Meta.");
  }
  const read = await ports.readAdSets(workspaceId, campaignId);
  if (!read.ok) {
    return refuse(
      read.classified.code,
      `${read.message} AutoAds AI could not read this campaign's ad sets, so nothing was changed. That is not the same as there being none.`,
      502,
    );
  }
  const connected = normalizeId(connection.adAccountId);
  const adSets = read.value.adSets.filter((a) => normalizeId(a.accountId) === connected && String(a.campaignId) === campaignId);
  if (read.value.adSets.length > 0 && adSets.length === 0) {
    return refuse("account_mismatch", "This campaign is not on the ad account this workspace is connected to, so nothing was changed.", 404);
  }
  return { ok: true as const, adSets, truncated: read.value.truncated };
}

export async function listExternalMetaAdSets(
  workspaceId: string,
  campaignId: string,
  ports: ExternalAdSetPorts = defaultExternalAdSetPorts(),
): Promise<AdSetsResult<{ adSets: ExistingMetaAdSet[]; truncated: boolean; note: string }>> {
  const prep = await prepare(ports, workspaceId, campaignId);
  if (!prep.ok) return prep;
  return {
    ok: true,
    adSets: prep.adSets
      .filter((a) => a.status !== "DELETED" && a.status !== "ARCHIVED")
      .map((a) => ({ id: a.id, name: a.name, status: a.status, effectiveStatus: a.effectiveStatus })),
    truncated: prep.truncated,
    note: "Ad sets read live just now, excluding deleted and archived ones. Nothing was stored.",
  };
}

export async function setExternalAdSetStatus(
  workspaceId: string,
  campaignId: string,
  adSetId: string,
  change: "pause" | "enable",
  actorUserId: string,
  ports: ExternalAdSetPorts = defaultExternalAdSetPorts(),
): Promise<AdSetsResult<{ status: "ACTIVE" | "PAUSED"; message: string }>> {
  if (!/^\d{1,32}$/.test(adSetId)) return refuse("bad_id", "That ad set id is not usable.", 400);
  const token = await ports.acquireLock(workspaceId, lockKey(campaignId), "adset_status", ports.now());
  if (!token) return refuse("action_in_progress", "Another change to this campaign is still running. Wait for it to finish.");
  try {
    const prep = await prepare(ports, workspaceId, campaignId);
    if (!prep.ok) return prep;
    const target = prep.adSets.find((a) => a.id === adSetId);
    if (!target) {
      return refuse("not_found", "That ad set is not on this campaign any more, so nothing was changed. Refresh the list.", 404);
    }
    if (target.status === "DELETED" || target.status === "ARCHIVED") {
      return refuse("removed", "Meta reports this ad set as deleted or archived, so nothing was changed.");
    }
    if (target.status !== "ACTIVE" && target.status !== "PAUSED") {
      return refuse("status_unrecognised", `Meta reports a status AutoAds AI does not recognise (${target.status}), so nothing was changed.`);
    }
    const want = change === "pause" ? "PAUSED" : "ACTIVE";
    if (target.status === want) {
      return refuse("no_change", `This ad set is already ${want === "PAUSED" ? "paused" : "active"}, so nothing was changed.`);
    }
    const detail = { external: true, metaCampaignId: campaignId, level: "ad_set", adSetId, name: target.name, from: target.status, to: want };
    const sent = await ports.setStatus({ workspaceId, metaObjectId: adSetId, status: want });
    if (!sent.ok) {
      await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.structure_status_changed", outcome: "failure", platform: "meta", detail: { ...detail, code: sent.classified.code } });
      return refuse(sent.classified.code, `${sent.message} The ad set was not changed.`, 502);
    }
    await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.structure_status_changed", outcome: "success", platform: "meta", detail });
    return {
      ok: true,
      status: want,
      message: `${want === "PAUSED" ? "Paused" : "Resumed"} "${target.name}" on Meta. The campaign itself keeps its own status.`,
    };
  } finally {
    await ports.releaseLock(workspaceId, lockKey(campaignId), token);
  }
}
