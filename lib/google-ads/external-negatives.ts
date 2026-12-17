import { mutateGoogleAds, searchGoogleAds } from "./api";
import { readLiveGoogleCampaign } from "./external-controls";
import { appendAuditLog } from "../db/repo/audit";
import { findGoogleConnection } from "../db/repo/connections";
import { acquireMetaActionLock, releaseMetaActionLock } from "../db/repo/meta-action-locks";
import {
  buildCampaignVocabulary,
  filterSelfBlocking,
  googleNegativeMatchType,
  MAX_NEGATIVES_PER_CAMPAIGN,
  type RejectedNegative,
} from "../keywords/negatives";
import { KEYWORD_MATCH_TYPE_VALUES, type KeywordMatchType } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// CAMPAIGN-LEVEL NEGATIVE KEYWORDS ON A GOOGLE CAMPAIGN ADPILOT DID NOT CREATE.
//
// NOTHING IS STORED. The list is read live and returned; the only local write is
// one audit row (`campaign.negatives_changed`) naming the campaign id, the action
// and the merchant's own keyword text.
//
// WHY THIS IS THE FIRST EDIT, AND WHAT MAKES IT SAFE
//
// A negative only ever blocks traffic — it cannot overspend, and removing one is
// the exact reverse. But it has one silent failure mode (see `negatives.ts`): a
// negative that appears in the campaign's OWN keywords switches that keyword off
// inside Google with no warning from anyone. So an ADD:
//
//   1. reads the campaign's LIVE positive keywords and runs the SAME
//      `filterSelfBlocking` a generated negative goes through. If they cannot be
//      read in full, nothing is added — "we could not check" is not "it is safe";
//   2. refuses the WHOLE request if any item is refused, rather than sending a
//      subset the merchant did not confirm;
//   3. refuses a duplicate, and a campaign already at the product ceiling;
//   4. sends a VALIDATE-ONLY mutate first, so Google can refuse the exact batch;
//   5. is one ATOMIC mutate (`partialFailure: false`) — all of it or none of it.
//
// A REMOVE may only name a criterion id that the live read of THIS campaign
// returned, so an id for another campaign (or another account) is "not found".
//
// SHARED NEGATIVE LISTS ARE NOT TOUCHED. A campaign can also inherit negatives from
// a shared set; those apply to other campaigns too and are reported as out of scope.
// ─────────────────────────────────────────────────────────────────────────────

export const MAX_ADD_PER_REQUEST = 20;
export const MAX_REMOVE_PER_REQUEST = 20;
const READ_LIMIT = 500;
const POSITIVE_READ_LIMIT = 1_000;

export interface ExistingNegative {
  /** Google's criterion id — a resource id, configuration not secret. */
  criterionId: string;
  text: string;
  matchType: KeywordMatchType;
}

type Failure = { ok: false; code: string; message: string; httpStatus: number };
export type NegativesResult<T> = ({ ok: true } & T) | Failure;

function refuse(code: string, message: string, httpStatus = 409): Failure {
  return { ok: false, code, message, httpStatus };
}

const MATCH_FROM_GOOGLE: Readonly<Record<string, KeywordMatchType>> = {
  EXACT: "exact",
  PHRASE: "phrase",
  BROAD: "broad",
};

// ── reads ───────────────────────────────────────────────────────────────────

export async function readCampaignNegatives(
  workspaceId: string,
  customerId: string,
  campaignId: string,
): Promise<{ ok: true; negatives: ExistingNegative[]; truncated: boolean } | { ok: false; message: string; code: string }> {
  const found = await searchGoogleAds(
    { workspaceId },
    {
      customerId,
      query:
        "SELECT campaign_criterion.criterion_id, campaign_criterion.keyword.text, " +
        "campaign_criterion.keyword.match_type FROM campaign_criterion " +
        `WHERE campaign.id = ${campaignId} AND campaign_criterion.type = 'KEYWORD' ` +
        `AND campaign_criterion.negative = TRUE LIMIT ${READ_LIMIT}`,
    },
  );
  if (!found.ok) return { ok: false, code: found.classified.code, message: found.message };
  const negatives: ExistingNegative[] = [];
  for (const result of found.value.results) {
    const row = result as {
      campaignCriterion?: { criterionId?: unknown; keyword?: { text?: unknown; matchType?: unknown } };
    };
    const id = row.campaignCriterion?.criterionId;
    const idText = typeof id === "string" ? id : typeof id === "number" ? String(id) : null;
    const text = row.campaignCriterion?.keyword?.text;
    const match = MATCH_FROM_GOOGLE[String(row.campaignCriterion?.keyword?.matchType)];
    if (idText === null || !/^\d{1,20}$/.test(idText) || typeof text !== "string" || !text.trim() || !match) continue;
    negatives.push({ criterionId: idText, text, matchType: match });
  }
  return { ok: true, negatives, truncated: found.value.results.length >= READ_LIMIT };
}

/** The campaign's OWN keywords, every ad group, any status but removed. A negative must not block these. */
export async function readCampaignPositiveKeywords(
  workspaceId: string,
  customerId: string,
  campaignId: string,
): Promise<{ ok: true; keywords: string[]; complete: boolean } | { ok: false; message: string; code: string }> {
  const found = await searchGoogleAds(
    { workspaceId },
    {
      customerId,
      query:
        "SELECT ad_group_criterion.keyword.text FROM ad_group_criterion " +
        `WHERE campaign.id = ${campaignId} AND ad_group_criterion.type = 'KEYWORD' ` +
        "AND ad_group_criterion.negative = FALSE AND ad_group_criterion.status != 'REMOVED' " +
        `LIMIT ${POSITIVE_READ_LIMIT + 1}`,
    },
  );
  if (!found.ok) return { ok: false, code: found.classified.code, message: found.message };
  const keywords: string[] = [];
  for (const result of found.value.results) {
    const text = (result as { adGroupCriterion?: { keyword?: { text?: unknown } } }).adGroupCriterion?.keyword?.text;
    if (typeof text === "string" && text.trim()) keywords.push(text);
  }
  // More than we are willing to read means we cannot prove a negative is safe.
  return { ok: true, keywords: keywords.slice(0, POSITIVE_READ_LIMIT), complete: found.value.results.length <= POSITIVE_READ_LIMIT && !found.value.nextPageToken };
}

// ── ports ───────────────────────────────────────────────────────────────────

export interface ExternalNegativesPorts {
  now: () => Date;
  findConnection: typeof findGoogleConnection;
  readCampaign: typeof readLiveGoogleCampaign;
  readNegatives: typeof readCampaignNegatives;
  readPositives: typeof readCampaignPositiveKeywords;
  mutate: typeof mutateGoogleAds;
  acquireLock: typeof acquireMetaActionLock;
  releaseLock: typeof releaseMetaActionLock;
  audit: typeof appendAuditLog;
}

export function defaultExternalNegativesPorts(): ExternalNegativesPorts {
  return {
    now: () => new Date(),
    findConnection: findGoogleConnection,
    readCampaign: readLiveGoogleCampaign,
    readNegatives: readCampaignNegatives,
    readPositives: readCampaignPositiveKeywords,
    mutate: mutateGoogleAds,
    acquireLock: acquireMetaActionLock,
    releaseLock: releaseMetaActionLock,
    audit: appendAuditLog,
  };
}

const lockKey = (campaignId: string) => `g.${campaignId}`;

/** Validate-only first, then the real batch — Google can refuse the exact request before anything changes. */
async function send(
  ports: ExternalNegativesPorts,
  workspaceId: string,
  customerId: string,
  operations: Record<string, unknown>[],
): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  for (const validateOnly of [true, false]) {
    const result = await ports.mutate(
      { workspaceId },
      {
        customerId,
        body: { mutateOperations: operations, partialFailure: false, validateOnly, responseContentType: "RESOURCE_NAME_ONLY" },
      },
    );
    if (!result.ok) return { ok: false, code: result.classified.code, message: result.message };
  }
  return { ok: true };
}

async function prepare(
  ports: ExternalNegativesPorts,
  workspaceId: string,
  campaignId: string,
): Promise<{ ok: true; customerId: string } | Failure> {
  if (!/^\d{1,20}$/.test(campaignId)) return refuse("bad_id", "That campaign id is not usable.", 400);
  const connection = await ports.findConnection(workspaceId);
  if (!connection?.customerId || !/^\d{1,20}$/.test(connection.customerId)) {
    return refuse("no_connection", "Connect a Google Ads account first, so nothing was sent to Google.");
  }
  const live = await ports.readCampaign(workspaceId, connection.customerId, campaignId);
  if (!live.ok) return refuse(live.code, `${live.message} AutoAds AI could not read this campaign, so nothing was sent to Google.`, 502);
  if (!live.campaign) return refuse("not_found", "That campaign was not found on the connected account.", 404);
  if (live.campaign.status === "REMOVED") return refuse("removed", "Google reports this campaign as removed, so nothing was changed.");
  return { ok: true, customerId: connection.customerId };
}

// ── list ────────────────────────────────────────────────────────────────────

export async function listExternalNegatives(
  workspaceId: string,
  campaignId: string,
  ports: ExternalNegativesPorts = defaultExternalNegativesPorts(),
): Promise<NegativesResult<{ negatives: ExistingNegative[]; truncated: boolean; note: string }>> {
  const prep = await prepare(ports, workspaceId, campaignId);
  if (!prep.ok) return prep;
  const read = await ports.readNegatives(workspaceId, prep.customerId, campaignId);
  if (!read.ok) return refuse(read.code, `${read.message} The list could not be read, which is not the same as there being none.`, 502);
  return {
    ok: true,
    negatives: read.negatives,
    truncated: read.truncated,
    note: "Campaign-level negative keywords only, read live just now. Negatives from a shared list or set on an ad group are not shown. Nothing was stored.",
  };
}

// ── add ─────────────────────────────────────────────────────────────────────

export interface NegativeToAdd {
  text: string;
  matchType: KeywordMatchType;
}

export type AddNegativesResult =
  | { ok: true; added: number; negatives: { text: string; matchType: KeywordMatchType }[]; message: string }
  | (Failure & { rejected?: RejectedNegative[] });

export async function addExternalNegatives(
  workspaceId: string,
  campaignId: string,
  items: readonly NegativeToAdd[],
  actorUserId: string,
  ports: ExternalNegativesPorts = defaultExternalNegativesPorts(),
): Promise<AddNegativesResult> {
  if (items.length === 0) return refuse("empty", "Enter at least one negative keyword.", 400);
  if (items.length > MAX_ADD_PER_REQUEST) {
    return refuse("too_many", `Add at most ${MAX_ADD_PER_REQUEST} negative keywords at a time.`, 400);
  }
  if (items.some((i) => !KEYWORD_MATCH_TYPE_VALUES.includes(i.matchType) || typeof i.text !== "string")) {
    return refuse("bad_match_type", "Each negative needs text and a match type of broad, phrase or exact.", 400);
  }

  const token = await ports.acquireLock(workspaceId, lockKey(campaignId), "negatives", ports.now());
  if (!token) return refuse("action_in_progress", "Another change to this campaign is still running. Wait for it to finish.");

  try {
    const prep = await prepare(ports, workspaceId, campaignId);
    if (!prep.ok) return prep;

    const [existing, positives] = await Promise.all([
      ports.readNegatives(workspaceId, prep.customerId, campaignId),
      ports.readPositives(workspaceId, prep.customerId, campaignId),
    ]);
    if (!existing.ok) return refuse(existing.code, `${existing.message} AutoAds AI could not read the current negatives, so nothing was added.`, 502);
    if (!positives.ok) {
      return refuse(positives.code, `${positives.message} AutoAds AI could not read this campaign's own keywords to check the new negatives against them, so nothing was added.`, 502);
    }
    if (!positives.complete) {
      return refuse("too_many_keywords", "This campaign has too many keywords for AutoAds AI to check a negative against all of them, so nothing was added.");
    }
    if (existing.truncated) {
      return refuse("too_many_negatives", "This campaign has more negatives than AutoAds AI can read in full, so nothing was added.");
    }
    if (existing.negatives.length + items.length > MAX_NEGATIVES_PER_CAMPAIGN) {
      return refuse(
        "at_ceiling",
        `A campaign can carry at most ${MAX_NEGATIVES_PER_CAMPAIGN} negatives here (${existing.negatives.length} now). Remove some first.`,
      );
    }

    // THE SAME firewall a generated negative goes through, over the LIVE keywords.
    const { keep, rejected } = filterSelfBlocking(
      items,
      buildCampaignVocabulary({ keywords: positives.keywords }),
      existing.negatives,
    );
    if (rejected.length > 0) {
      // Never a silent subset: the merchant confirmed THIS list.
      return {
        ...refuse("refused", `${rejected.length} of these ${rejected.length === 1 ? "was" : "were"} refused, so nothing was added.`, 422),
        rejected,
      };
    }

    const sent = await send(
      ports,
      workspaceId,
      prep.customerId,
      keep.map((n) => ({
        campaignCriterionOperation: {
          create: {
            campaign: `customers/${prep.customerId}/campaigns/${campaignId}`,
            negative: true,
            keyword: { text: n.text, matchType: googleNegativeMatchType(n.matchType) },
          },
        },
      })),
    );
    const detail = { external: true, googleCampaignId: campaignId, change: "add", count: keep.length, keywords: keep.map((n) => n.text) };
    if (!sent.ok) {
      await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.negatives_changed", outcome: "failure", platform: "google", detail: { ...detail, code: sent.code } });
      return refuse(sent.code, `${sent.message} No negative keywords were added.`, 502);
    }
    await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.negatives_changed", outcome: "success", platform: "google", detail });
    return {
      ok: true,
      added: keep.length,
      negatives: keep.map((n) => ({ text: n.text, matchType: n.matchType })),
      message: `Added ${keep.length} negative keyword${keep.length === 1 ? "" : "s"} to the campaign on Google Ads.`,
    };
  } finally {
    await ports.releaseLock(workspaceId, lockKey(campaignId), token);
  }
}

// ── remove ──────────────────────────────────────────────────────────────────

export async function removeExternalNegatives(
  workspaceId: string,
  campaignId: string,
  criterionIds: readonly string[],
  actorUserId: string,
  ports: ExternalNegativesPorts = defaultExternalNegativesPorts(),
): Promise<NegativesResult<{ removed: number; message: string }>> {
  const ids = [...new Set(criterionIds)];
  if (ids.length === 0) return refuse("empty", "Choose at least one negative keyword to remove.", 400);
  if (ids.length > MAX_REMOVE_PER_REQUEST) return refuse("too_many", `Remove at most ${MAX_REMOVE_PER_REQUEST} at a time.`, 400);
  if (ids.some((id) => !/^\d{1,20}$/.test(id))) return refuse("bad_id", "One of those ids is not usable.", 400);

  const token = await ports.acquireLock(workspaceId, lockKey(campaignId), "negatives", ports.now());
  if (!token) return refuse("action_in_progress", "Another change to this campaign is still running. Wait for it to finish.");

  try {
    const prep = await prepare(ports, workspaceId, campaignId);
    if (!prep.ok) return prep;

    const live = await ports.readNegatives(workspaceId, prep.customerId, campaignId);
    if (!live.ok) return refuse(live.code, `${live.message} AutoAds AI could not read the current negatives, so nothing was removed.`, 502);

    // Only an id the live read of THIS campaign returned may be removed.
    const known = new Map(live.negatives.map((n) => [n.criterionId, n]));
    const missing = ids.filter((id) => !known.has(id));
    if (missing.length > 0) {
      return refuse("not_found", "One of those negative keywords is not on this campaign any more, so nothing was removed. Refresh the list.", 404);
    }

    const sent = await send(
      ports,
      workspaceId,
      prep.customerId,
      ids.map((id) => ({ campaignCriterionOperation: { remove: `customers/${prep.customerId}/campaignCriteria/${campaignId}~${id}` } })),
    );
    const detail = {
      external: true,
      googleCampaignId: campaignId,
      change: "remove",
      count: ids.length,
      keywords: ids.map((id) => known.get(id)!.text),
    };
    if (!sent.ok) {
      await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.negatives_changed", outcome: "failure", platform: "google", detail: { ...detail, code: sent.code } });
      return refuse(sent.code, `${sent.message} No negative keywords were removed.`, 502);
    }
    await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.negatives_changed", outcome: "success", platform: "google", detail });
    return { ok: true, removed: ids.length, message: `Removed ${ids.length} negative keyword${ids.length === 1 ? "" : "s"} from the campaign on Google Ads.` };
  } finally {
    await ports.releaseLock(workspaceId, lockKey(campaignId), token);
  }
}
