import { mutateGoogleAds, searchGoogleAds } from "./api";
import { readLiveGoogleCampaign } from "./external-controls";
import { appendAuditLog } from "../db/repo/audit";
import { findGoogleConnection } from "../db/repo/connections";
import { acquireMetaActionLock, releaseMetaActionLock } from "../db/repo/meta-action-locks";
import { collapseWhitespace, describeProblem, validateRsaAssets } from "../copy/rsa";

// ─────────────────────────────────────────────────────────────────────────────
// RESPONSIVE SEARCH AD COPY ON A GOOGLE CAMPAIGN ADPILOT DID NOT CREATE.
//
// NOTHING IS STORED. Ads are read live; the only local write is one audit row
// (`campaign.ad_copy_changed`) carrying the old and the new text, which the
// merchant typed or already had on their own ad.
//
// What makes this edit different from a keyword edit, and why it is guarded harder:
//   · editing a live RSA sends it back through Google's ad review, and Google
//     cannot restore the previous text — so the route needs `confirm: true` and the
//     UI shows old and new side by side before the second press;
//   · the merchant's own words are VALIDATED, never fixed: the same rules a launch
//     enforces (`validateRsaAssets`) refuse an over-long or duplicate line with the
//     reason, and nothing is truncated or invented;
//   · an RSA with PINNED assets is refused. A pin attaches to a position, and an
//     edit that adds or removes a line would silently move it;
//   · "no change" is judged against the LIVE text, not the request;
//   · validate-only first, then one mutate (`partialFailure: false`).
//
// Only responsive search ads are touched. Other ad types are not listed.
// ─────────────────────────────────────────────────────────────────────────────

const READ_LIMIT = 100;

export interface ExistingAd {
  adId: string;
  adGroupId: string;
  adGroupName: string;
  status: "ENABLED" | "PAUSED";
  headlines: string[];
  descriptions: string[];
  /** True when any asset is pinned to a position — such an ad is read-only here. */
  hasPins: boolean;
}

type Failure = { ok: false; code: string; message: string; httpStatus: number };
export type AdsResult<T> = ({ ok: true } & T) | Failure;

function refuse(code: string, message: string, httpStatus = 409): Failure {
  return { ok: false, code, message, httpStatus };
}

const isId = (v: string) => /^\d{1,20}$/.test(v);
const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);

export async function readCampaignRsas(
  workspaceId: string,
  customerId: string,
  campaignId: string,
): Promise<{ ok: true; ads: ExistingAd[]; truncated: boolean } | { ok: false; code: string; message: string }> {
  const found = await searchGoogleAds(
    { workspaceId },
    {
      customerId,
      query:
        "SELECT ad_group.id, ad_group.name, ad_group_ad.ad.id, ad_group_ad.status, " +
        "ad_group_ad.ad.responsive_search_ad.headlines, ad_group_ad.ad.responsive_search_ad.descriptions " +
        `FROM ad_group_ad WHERE campaign.id = ${campaignId} ` +
        "AND ad_group_ad.ad.type = 'RESPONSIVE_SEARCH_AD' AND ad_group_ad.status != 'REMOVED' " +
        `LIMIT ${READ_LIMIT}`,
    },
  );
  if (!found.ok) return { ok: false, code: found.classified.code, message: found.message };
  const ads: ExistingAd[] = [];
  for (const result of found.value.results) {
    const row = result as {
      adGroup?: { id?: unknown; name?: unknown };
      adGroupAd?: {
        status?: unknown;
        ad?: { id?: unknown; responsiveSearchAd?: { headlines?: unknown; descriptions?: unknown } };
      };
    };
    const adId = str(row.adGroupAd?.ad?.id);
    const adGroupId = str(row.adGroup?.id);
    const status = row.adGroupAd?.status;
    if (!adId || !isId(adId) || !adGroupId || !isId(adGroupId)) continue;
    if (status !== "ENABLED" && status !== "PAUSED") continue; // an unrecognised status is not guessed
    let hasPins = false;
    const texts = (value: unknown): string[] | null => {
      if (!Array.isArray(value)) return null;
      const out: string[] = [];
      for (const item of value) {
        const asset = item as { text?: unknown; pinnedField?: unknown };
        if (typeof asset?.text !== "string") return null;
        const pin = asset.pinnedField;
        if (typeof pin === "string" && pin !== "UNSPECIFIED" && pin !== "UNKNOWN") hasPins = true;
        out.push(asset.text);
      }
      return out;
    };
    const headlines = texts(row.adGroupAd?.ad?.responsiveSearchAd?.headlines);
    const descriptions = texts(row.adGroupAd?.ad?.responsiveSearchAd?.descriptions);
    if (!headlines || !descriptions) continue; // a shape we cannot read in full is not offered for editing
    ads.push({
      adId,
      adGroupId,
      adGroupName: typeof row.adGroup?.name === "string" ? row.adGroup.name : "Ad group",
      status,
      headlines,
      descriptions,
      hasPins,
    });
  }
  return { ok: true, ads, truncated: found.value.results.length >= READ_LIMIT };
}

export interface ExternalAdsPorts {
  now: () => Date;
  findConnection: typeof findGoogleConnection;
  readCampaign: typeof readLiveGoogleCampaign;
  readAds: typeof readCampaignRsas;
  mutate: typeof mutateGoogleAds;
  acquireLock: typeof acquireMetaActionLock;
  releaseLock: typeof releaseMetaActionLock;
  audit: typeof appendAuditLog;
}

export function defaultExternalAdsPorts(): ExternalAdsPorts {
  return {
    now: () => new Date(),
    findConnection: findGoogleConnection,
    readCampaign: readLiveGoogleCampaign,
    readAds: readCampaignRsas,
    mutate: mutateGoogleAds,
    acquireLock: acquireMetaActionLock,
    releaseLock: releaseMetaActionLock,
    audit: appendAuditLog,
  };
}

const lockKey = (campaignId: string) => `g.${campaignId}`;

async function prepare(
  ports: ExternalAdsPorts,
  workspaceId: string,
  campaignId: string,
): Promise<{ ok: true; customerId: string } | Failure> {
  if (!isId(campaignId)) return refuse("bad_id", "That campaign id is not usable.", 400);
  const connection = await ports.findConnection(workspaceId);
  if (!connection?.customerId || !isId(connection.customerId)) {
    return refuse("no_connection", "Connect a Google Ads account first, so nothing was sent to Google.");
  }
  const live = await ports.readCampaign(workspaceId, connection.customerId, campaignId);
  if (!live.ok) return refuse(live.code, `${live.message} AutoAds AI could not read this campaign, so nothing was sent to Google.`, 502);
  if (!live.campaign) return refuse("not_found", "That campaign was not found on the connected account.", 404);
  if (live.campaign.status === "REMOVED") return refuse("removed", "Google reports this campaign as removed, so nothing was changed.");
  return { ok: true, customerId: connection.customerId };
}

export async function listExternalAds(
  workspaceId: string,
  campaignId: string,
  ports: ExternalAdsPorts = defaultExternalAdsPorts(),
): Promise<AdsResult<{ ads: ExistingAd[]; truncated: boolean; note: string }>> {
  const prep = await prepare(ports, workspaceId, campaignId);
  if (!prep.ok) return prep;
  const read = await ports.readAds(workspaceId, prep.customerId, campaignId);
  if (!read.ok) return refuse(read.code, `${read.message} The ads could not be read, which is not the same as there being none.`, 502);
  return {
    ok: true,
    ads: read.ads,
    truncated: read.truncated,
    note: "Responsive search ads only, read live just now. Editing an ad sends it back through Google's ad review, and Google cannot restore the previous text. Nothing was stored.",
  };
}

export const MAX_LINE_CHARS = 200;

const sameLines = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((line, i) => collapseWhitespace(line) === collapseWhitespace(b[i] ?? ""));

export async function updateExternalAdCopy(
  workspaceId: string,
  campaignId: string,
  adId: string,
  copy: { headlines: readonly string[]; descriptions: readonly string[] },
  actorUserId: string,
  ports: ExternalAdsPorts = defaultExternalAdsPorts(),
): Promise<AdsResult<{ message: string }> & { problems?: string[] }> {
  if (!isId(adId)) return refuse("bad_id", "That ad id is not usable.", 400);
  const headlines = copy.headlines.map(collapseWhitespace);
  const descriptions = copy.descriptions.map(collapseWhitespace);
  if ([...headlines, ...descriptions].some((line) => line.length > MAX_LINE_CHARS)) {
    return refuse("too_long", "One of those lines is far longer than Google allows. Nothing was sent.", 400);
  }
  // The merchant's own words are validated, never fixed: refuse with every reason at once.
  const problems = validateRsaAssets({ headlines, descriptions }).map(describeProblem);
  if (problems.length > 0) {
    return { ...refuse("invalid_copy", "Google would refuse this copy, so nothing was sent.", 422), problems };
  }

  const token = await ports.acquireLock(workspaceId, lockKey(campaignId), "ads", ports.now());
  if (!token) return refuse("action_in_progress", "Another change to this campaign is still running. Wait for it to finish.");

  try {
    const prep = await prepare(ports, workspaceId, campaignId);
    if (!prep.ok) return prep;

    const live = await ports.readAds(workspaceId, prep.customerId, campaignId);
    if (!live.ok) return refuse(live.code, `${live.message} AutoAds AI could not read the current ads, so nothing was changed.`, 502);

    // Only an ad the live read of THIS campaign returned.
    const ad = live.ads.find((a) => a.adId === adId);
    if (!ad) return refuse("not_found", "That ad is not on this campaign any more, so nothing was changed. Refresh the list.", 404);
    if (ad.hasPins) {
      return refuse("pinned", "This ad has pinned headlines or descriptions, so it can't be edited here without moving the pins. Edit it in Google Ads.");
    }
    if (sameLines(ad.headlines, headlines) && sameLines(ad.descriptions, descriptions)) {
      return refuse("no_change", "That is the text the ad already has, so nothing was changed.");
    }

    const operations = [
      {
        adOperation: {
          update: {
            resourceName: `customers/${prep.customerId}/ads/${adId}`,
            responsiveSearchAd: {
              headlines: headlines.map((text) => ({ text })),
              descriptions: descriptions.map((text) => ({ text })),
            },
          },
          updateMask: "responsive_search_ad.headlines,responsive_search_ad.descriptions",
        },
      },
    ];
    let failure: { code: string; message: string } | null = null;
    for (const validateOnly of [true, false]) {
      const result = await ports.mutate(
        { workspaceId },
        { customerId: prep.customerId, body: { mutateOperations: operations, partialFailure: false, validateOnly, responseContentType: "RESOURCE_NAME_ONLY" } },
      );
      if (!result.ok) {
        failure = { code: result.classified.code, message: result.message };
        break;
      }
    }

    const detail = {
      external: true,
      googleCampaignId: campaignId,
      adGroupName: ad.adGroupName,
      before: { headlines: ad.headlines, descriptions: ad.descriptions },
      after: { headlines, descriptions },
    };
    if (failure) {
      await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.ad_copy_changed", outcome: "failure", platform: "google", detail: { ...detail, code: failure.code } });
      return refuse(failure.code, `${failure.message} The ad was not changed.`, 502);
    }
    await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.ad_copy_changed", outcome: "success", platform: "google", detail });
    return { ok: true, message: "Updated the ad on Google Ads. Google will review the new text before it serves." };
  } finally {
    await ports.releaseLock(workspaceId, lockKey(campaignId), token);
  }
}
