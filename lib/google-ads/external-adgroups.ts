import { mutateGoogleAds, searchGoogleAds } from "./api";
import { readLiveGoogleCampaign } from "./external-controls";
import { appendAuditLog } from "../db/repo/audit";
import { findGoogleConnection } from "../db/repo/connections";
import { acquireMetaActionLock, releaseMetaActionLock } from "../db/repo/meta-action-locks";

// ─────────────────────────────────────────────────────────────────────────────
// PAUSE / ENABLE ONE AD GROUP of a Google campaign AutoAds AI did not create.
//
// Nothing is stored; the only local write is one audit row
// (`campaign.structure_status_changed`). The id acted on must come from the live
// read of THIS campaign. Enabling an ad group does NOT enable its campaign — if
// the campaign is paused the ad group still serves nothing, and the reply says
// so. Validate-only first, then the real mutate. Removal is not offered here.
// ─────────────────────────────────────────────────────────────────────────────

export type AdGroupStatus = "ENABLED" | "PAUSED";
export interface ExistingAdGroup {
  id: string;
  name: string;
  status: string;
}

type Failure = { ok: false; code: string; message: string; httpStatus: number };
export type AdGroupsResult<T> = ({ ok: true } & T) | Failure;
const refuse = (code: string, message: string, httpStatus = 409): Failure => ({ ok: false, code, message, httpStatus });
const isId = (v: string) => /^\d{1,20}$/.test(v);

export interface ExternalAdGroupPorts {
  now: () => Date;
  findConnection: typeof findGoogleConnection;
  readCampaign: typeof readLiveGoogleCampaign;
  readAdGroups: (
    workspaceId: string,
    customerId: string,
    campaignId: string,
  ) => Promise<{ ok: true; adGroups: ExistingAdGroup[]; truncated: boolean } | { ok: false; code: string; message: string }>;
  mutate: typeof mutateGoogleAds;
  acquireLock: typeof acquireMetaActionLock;
  releaseLock: typeof releaseMetaActionLock;
  audit: typeof appendAuditLog;
}

export async function readCampaignAdGroups(workspaceId: string, customerId: string, campaignId: string) {
  const LIMIT = 100;
  const found = await searchGoogleAds(
    { workspaceId },
    {
      customerId,
      query:
        "SELECT ad_group.id, ad_group.name, ad_group.status FROM ad_group " +
        `WHERE campaign.id = ${campaignId} AND ad_group.status != 'REMOVED' ORDER BY ad_group.name LIMIT ${LIMIT}`,
    },
  );
  if (!found.ok) return { ok: false as const, code: found.classified.code, message: found.message };
  const adGroups: ExistingAdGroup[] = [];
  for (const row of found.value.results as { adGroup?: { id?: unknown; name?: unknown; status?: unknown } }[]) {
    const g = row.adGroup;
    const id = g?.id === undefined ? "" : String(g.id);
    if (!isId(id)) continue;
    adGroups.push({
      id,
      name: typeof g?.name === "string" && g.name ? g.name : "(unnamed ad group)",
      status: typeof g?.status === "string" ? g.status : "UNKNOWN",
    });
  }
  return { ok: true as const, adGroups, truncated: found.value.results.length >= LIMIT };
}

export function defaultExternalAdGroupPorts(): ExternalAdGroupPorts {
  return {
    now: () => new Date(),
    findConnection: findGoogleConnection,
    readCampaign: readLiveGoogleCampaign,
    readAdGroups: readCampaignAdGroups,
    mutate: mutateGoogleAds,
    acquireLock: acquireMetaActionLock,
    releaseLock: releaseMetaActionLock,
    audit: appendAuditLog,
  };
}

const lockKey = (campaignId: string) => `g.${campaignId}`;

async function prepare(ports: ExternalAdGroupPorts, workspaceId: string, campaignId: string) {
  if (!isId(campaignId)) return refuse("bad_id", "That campaign id is not usable.", 400);
  const connection = await ports.findConnection(workspaceId);
  if (!connection?.customerId || !isId(connection.customerId)) {
    return refuse("no_connection", "Connect a Google Ads account first, so nothing was sent to Google.");
  }
  const live = await ports.readCampaign(workspaceId, connection.customerId, campaignId);
  if (!live.ok) return refuse(live.code, `${live.message} AutoAds AI could not read this campaign, so nothing was sent to Google.`, 502);
  if (!live.campaign) return refuse("not_found", "That campaign was not found on the connected account.", 404);
  if (live.campaign.status === "REMOVED") return refuse("removed", "Google reports this campaign as removed, so nothing was changed.");
  return { ok: true as const, customerId: connection.customerId, campaignStatus: live.campaign.status };
}

export async function listExternalAdGroups(
  workspaceId: string,
  campaignId: string,
  ports: ExternalAdGroupPorts = defaultExternalAdGroupPorts(),
): Promise<AdGroupsResult<{ adGroups: ExistingAdGroup[]; truncated: boolean; note: string }>> {
  const prep = await prepare(ports, workspaceId, campaignId);
  if (!prep.ok) return prep;
  const read = await ports.readAdGroups(workspaceId, prep.customerId, campaignId);
  if (!read.ok) {
    return refuse(read.code, `${read.message} The ad groups could not be read, which is not the same as there being none.`, 502);
  }
  return {
    ok: true,
    adGroups: read.adGroups,
    truncated: read.truncated,
    note: "Ad groups read live just now, excluding removed ones. Nothing was stored.",
  };
}

export async function setExternalAdGroupStatus(
  workspaceId: string,
  campaignId: string,
  adGroupId: string,
  change: "pause" | "enable",
  actorUserId: string,
  ports: ExternalAdGroupPorts = defaultExternalAdGroupPorts(),
): Promise<AdGroupsResult<{ status: AdGroupStatus; message: string }>> {
  if (!isId(adGroupId)) return refuse("bad_id", "That ad group id is not usable.", 400);
  const token = await ports.acquireLock(workspaceId, lockKey(campaignId), "adgroup_status", ports.now());
  if (!token) return refuse("action_in_progress", "Another change to this campaign is still running. Wait for it to finish.");
  try {
    const prep = await prepare(ports, workspaceId, campaignId);
    if (!prep.ok) return prep;
    const live = await ports.readAdGroups(workspaceId, prep.customerId, campaignId);
    if (!live.ok) return refuse(live.code, `${live.message} AutoAds AI could not read the ad groups, so nothing was changed.`, 502);
    const target = live.adGroups.find((g) => g.id === adGroupId);
    if (!target) {
      return refuse("not_found", "That ad group is not on this campaign any more, so nothing was changed. Refresh the list.", 404);
    }
    const want: AdGroupStatus = change === "pause" ? "PAUSED" : "ENABLED";
    if (target.status !== "ENABLED" && target.status !== "PAUSED") {
      return refuse("status_unrecognised", `Google reports a status AutoAds AI does not recognise (${target.status}), so nothing was changed.`);
    }
    if (target.status === want) {
      return refuse("no_change", `This ad group is already ${want === "PAUSED" ? "paused" : "enabled"}, so nothing was changed.`);
    }
    const operation = {
      adGroupOperation: {
        update: { resourceName: `customers/${prep.customerId}/adGroups/${adGroupId}`, status: want },
        updateMask: "status",
      },
    };
    const detail = { external: true, googleCampaignId: campaignId, level: "ad_group", adGroupId, name: target.name, from: target.status, to: want };
    for (const validateOnly of [true, false]) {
      const sent = await ports.mutate(
        { workspaceId },
        { customerId: prep.customerId, body: { mutateOperations: [operation], partialFailure: false, validateOnly, responseContentType: "RESOURCE_NAME_ONLY" } },
      );
      if (!sent.ok) {
        await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.structure_status_changed", outcome: "failure", platform: "google", detail: { ...detail, code: sent.classified.code } });
        return refuse(sent.classified.code, `${sent.message} The ad group was not changed.`, 502);
      }
    }
    await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.structure_status_changed", outcome: "success", platform: "google", detail });
    const note = want === "ENABLED" && prep.campaignStatus !== "ENABLED" ? " The campaign itself is not enabled, so this ad group still serves nothing." : "";
    return { ok: true, status: want, message: `${want === "PAUSED" ? "Paused" : "Enabled"} "${target.name}" on Google Ads.${note}` };
  } finally {
    await ports.releaseLock(workspaceId, lockKey(campaignId), token);
  }
}
