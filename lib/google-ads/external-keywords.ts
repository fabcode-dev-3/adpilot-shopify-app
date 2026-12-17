import { mutateGoogleAds, searchGoogleAds } from "./api";
import { readLiveGoogleCampaign } from "./external-controls";
import { readCampaignNegatives } from "./external-negatives";
import { appendAuditLog } from "../db/repo/audit";
import { findGoogleConnection } from "../db/repo/connections";
import { acquireMetaActionLock, releaseMetaActionLock } from "../db/repo/meta-action-locks";
import { KEYWORD_MATCH_TYPE_VALUES, type KeywordMatchType } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// KEYWORDS ON A GOOGLE CAMPAIGN ADPILOT DID NOT CREATE: list, pause / enable,
// remove, and add to an existing ad group.
//
// NOTHING IS STORED. Keywords are read live and returned; the only local write is
// one audit row (`campaign.keywords_changed`).
//
// Same discipline as the negatives edit, with the differences a POSITIVE keyword
// brings:
//   · every id acted on must come from the live read of THIS campaign, and the
//     ad group it sits in is taken from that read — never from the request;
//   · an ADD may only target an ad group the live read of this campaign returned,
//     and never a keyword the campaign already has (same text + match type, even
//     if paused) or one an existing campaign-level negative would silently block;
//   · REMOVE is irreversible (Google cannot restore a removed criterion), so the
//     route and the UI make it a separate, stated action from PAUSE;
//   · validate-only first, then ONE atomic mutate (`partialFailure: false`).
// ─────────────────────────────────────────────────────────────────────────────

export const MAX_KEYWORDS_PER_REQUEST = 20;
const READ_LIMIT = 1_000;

export type KeywordStatus = "ENABLED" | "PAUSED";

export interface ExistingKeyword {
  criterionId: string;
  adGroupId: string;
  adGroupName: string;
  text: string;
  matchType: KeywordMatchType;
  status: KeywordStatus;
}

type Failure = { ok: false; code: string; message: string; httpStatus: number };
export type KeywordsResult<T> = ({ ok: true } & T) | Failure;

function refuse(code: string, message: string, httpStatus = 409): Failure {
  return { ok: false, code, message, httpStatus };
}

const MATCH_FROM_GOOGLE: Readonly<Record<string, KeywordMatchType>> = { EXACT: "exact", PHRASE: "phrase", BROAD: "broad" };
const MATCH_TO_GOOGLE: Readonly<Record<KeywordMatchType, string>> = { exact: "EXACT", phrase: "PHRASE", broad: "BROAD" };
const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
const isId = (v: string) => /^\d{1,20}$/.test(v);

export async function readCampaignKeywords(
  workspaceId: string,
  customerId: string,
  campaignId: string,
): Promise<{ ok: true; keywords: ExistingKeyword[]; truncated: boolean } | { ok: false; code: string; message: string }> {
  const found = await searchGoogleAds(
    { workspaceId },
    {
      customerId,
      query:
        "SELECT ad_group.id, ad_group.name, ad_group_criterion.criterion_id, ad_group_criterion.keyword.text, " +
        "ad_group_criterion.keyword.match_type, ad_group_criterion.status FROM ad_group_criterion " +
        `WHERE campaign.id = ${campaignId} AND ad_group_criterion.type = 'KEYWORD' ` +
        "AND ad_group_criterion.negative = FALSE AND ad_group_criterion.status != 'REMOVED' " +
        `LIMIT ${READ_LIMIT}`,
    },
  );
  if (!found.ok) return { ok: false, code: found.classified.code, message: found.message };
  const keywords: ExistingKeyword[] = [];
  for (const result of found.value.results) {
    const row = result as {
      adGroup?: { id?: unknown; name?: unknown };
      adGroupCriterion?: { criterionId?: unknown; status?: unknown; keyword?: { text?: unknown; matchType?: unknown } };
    };
    const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);
    const criterionId = str(row.adGroupCriterion?.criterionId);
    const adGroupId = str(row.adGroup?.id);
    const text = row.adGroupCriterion?.keyword?.text;
    const match = MATCH_FROM_GOOGLE[String(row.adGroupCriterion?.keyword?.matchType)];
    const status = row.adGroupCriterion?.status;
    if (!criterionId || !isId(criterionId) || !adGroupId || !isId(adGroupId)) continue;
    if (typeof text !== "string" || !text.trim() || !match) continue;
    if (status !== "ENABLED" && status !== "PAUSED") continue; // an unrecognised status is not guessed
    keywords.push({
      criterionId,
      adGroupId,
      adGroupName: typeof row.adGroup?.name === "string" ? row.adGroup.name : "Ad group",
      text,
      matchType: match,
      status,
    });
  }
  return { ok: true, keywords, truncated: found.value.results.length >= READ_LIMIT };
}

export interface ExternalKeywordsPorts {
  now: () => Date;
  findConnection: typeof findGoogleConnection;
  readCampaign: typeof readLiveGoogleCampaign;
  readKeywords: typeof readCampaignKeywords;
  readNegatives: typeof readCampaignNegatives;
  mutate: typeof mutateGoogleAds;
  acquireLock: typeof acquireMetaActionLock;
  releaseLock: typeof releaseMetaActionLock;
  audit: typeof appendAuditLog;
}

export function defaultExternalKeywordsPorts(): ExternalKeywordsPorts {
  return {
    now: () => new Date(),
    findConnection: findGoogleConnection,
    readCampaign: readLiveGoogleCampaign,
    readKeywords: readCampaignKeywords,
    readNegatives: readCampaignNegatives,
    mutate: mutateGoogleAds,
    acquireLock: acquireMetaActionLock,
    releaseLock: releaseMetaActionLock,
    audit: appendAuditLog,
  };
}

const lockKey = (campaignId: string) => `g.${campaignId}`;

async function send(
  ports: ExternalKeywordsPorts,
  workspaceId: string,
  customerId: string,
  operations: Record<string, unknown>[],
): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  for (const validateOnly of [true, false]) {
    const result = await ports.mutate(
      { workspaceId },
      { customerId, body: { mutateOperations: operations, partialFailure: false, validateOnly, responseContentType: "RESOURCE_NAME_ONLY" } },
    );
    if (!result.ok) return { ok: false, code: result.classified.code, message: result.message };
  }
  return { ok: true };
}

async function prepare(
  ports: ExternalKeywordsPorts,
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

// ── list ────────────────────────────────────────────────────────────────────

export async function listExternalKeywords(
  workspaceId: string,
  campaignId: string,
  ports: ExternalKeywordsPorts = defaultExternalKeywordsPorts(),
): Promise<KeywordsResult<{ keywords: ExistingKeyword[]; truncated: boolean; note: string }>> {
  const prep = await prepare(ports, workspaceId, campaignId);
  if (!prep.ok) return prep;
  const read = await ports.readKeywords(workspaceId, prep.customerId, campaignId);
  if (!read.ok) return refuse(read.code, `${read.message} The keywords could not be read, which is not the same as there being none.`, 502);
  return {
    ok: true,
    keywords: read.keywords,
    truncated: read.truncated,
    note: "Keywords read live just now, across every ad group, excluding removed ones. Nothing was stored.",
  };
}

// ── pause / enable / remove ─────────────────────────────────────────────────

export type KeywordChange = "pause" | "enable" | "remove";

export async function changeExternalKeywords(
  workspaceId: string,
  campaignId: string,
  change: KeywordChange,
  criterionIds: readonly string[],
  actorUserId: string,
  ports: ExternalKeywordsPorts = defaultExternalKeywordsPorts(),
): Promise<KeywordsResult<{ changed: number; message: string }>> {
  const ids = [...new Set(criterionIds)];
  if (ids.length === 0) return refuse("empty", "Choose at least one keyword.", 400);
  if (ids.length > MAX_KEYWORDS_PER_REQUEST) return refuse("too_many", `Change at most ${MAX_KEYWORDS_PER_REQUEST} keywords at a time.`, 400);
  if (ids.some((id) => !isId(id))) return refuse("bad_id", "One of those ids is not usable.", 400);

  const token = await ports.acquireLock(workspaceId, lockKey(campaignId), "keywords", ports.now());
  if (!token) return refuse("action_in_progress", "Another change to this campaign is still running. Wait for it to finish.");

  try {
    const prep = await prepare(ports, workspaceId, campaignId);
    if (!prep.ok) return prep;

    const live = await ports.readKeywords(workspaceId, prep.customerId, campaignId);
    if (!live.ok) return refuse(live.code, `${live.message} AutoAds AI could not read the current keywords, so nothing was changed.`, 502);

    // Only an id the live read of THIS campaign returned; its ad group comes from that read.
    const known = new Map(live.keywords.map((k) => [k.criterionId, k]));
    if (ids.some((id) => !known.has(id))) {
      return refuse("not_found", "One of those keywords is not on this campaign any more, so nothing was changed. Refresh the list.", 404);
    }
    const targets = ids.map((id) => known.get(id)!);
    if (change !== "remove") {
      const want: KeywordStatus = change === "pause" ? "PAUSED" : "ENABLED";
      if (targets.every((k) => k.status === want)) {
        return refuse("no_change", `Those keywords are already ${want === "PAUSED" ? "paused" : "enabled"}, so nothing was changed.`);
      }
    }

    const resource = (k: ExistingKeyword) => `customers/${prep.customerId}/adGroupCriteria/${k.adGroupId}~${k.criterionId}`;
    const operations = targets.map((k) =>
      change === "remove"
        ? { adGroupCriterionOperation: { remove: resource(k) } }
        : {
            adGroupCriterionOperation: {
              update: { resourceName: resource(k), status: change === "pause" ? "PAUSED" : "ENABLED" },
              updateMask: "status",
            },
          },
    );
    const sent = await send(ports, workspaceId, prep.customerId, operations);
    const detail = { external: true, googleCampaignId: campaignId, change, count: targets.length, keywords: targets.map((k) => k.text) };
    if (!sent.ok) {
      await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.keywords_changed", outcome: "failure", platform: "google", detail: { ...detail, code: sent.code } });
      return refuse(sent.code, `${sent.message} No keywords were changed.`, 502);
    }
    await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.keywords_changed", outcome: "success", platform: "google", detail });
    const verb = change === "pause" ? "Paused" : change === "enable" ? "Enabled" : "Removed";
    return { ok: true, changed: targets.length, message: `${verb} ${targets.length} keyword${targets.length === 1 ? "" : "s"} on Google Ads.` };
  } finally {
    await ports.releaseLock(workspaceId, lockKey(campaignId), token);
  }
}

// ── add ─────────────────────────────────────────────────────────────────────

export interface KeywordToAdd {
  adGroupId: string;
  text: string;
  matchType: KeywordMatchType;
}

export interface RejectedKeyword {
  text: string;
  matchType: string;
  reason: "duplicate" | "blocked_by_negative" | "unknown_ad_group" | "invalid";
  message: string;
}

export type AddKeywordsResult =
  | { ok: true; added: number; message: string }
  | (Failure & { rejected?: RejectedKeyword[] });

export async function addExternalKeywords(
  workspaceId: string,
  campaignId: string,
  items: readonly KeywordToAdd[],
  actorUserId: string,
  ports: ExternalKeywordsPorts = defaultExternalKeywordsPorts(),
): Promise<AddKeywordsResult> {
  if (items.length === 0) return refuse("empty", "Enter at least one keyword.", 400);
  if (items.length > MAX_KEYWORDS_PER_REQUEST) return refuse("too_many", `Add at most ${MAX_KEYWORDS_PER_REQUEST} keywords at a time.`, 400);
  if (items.some((i) => typeof i.text !== "string" || !KEYWORD_MATCH_TYPE_VALUES.includes(i.matchType) || !isId(String(i.adGroupId)))) {
    return refuse("bad_input", "Each keyword needs text, a match type of broad, phrase or exact, and an ad group.", 400);
  }

  const token = await ports.acquireLock(workspaceId, lockKey(campaignId), "keywords", ports.now());
  if (!token) return refuse("action_in_progress", "Another change to this campaign is still running. Wait for it to finish.");

  try {
    const prep = await prepare(ports, workspaceId, campaignId);
    if (!prep.ok) return prep;

    const [live, negatives] = await Promise.all([
      ports.readKeywords(workspaceId, prep.customerId, campaignId),
      ports.readNegatives(workspaceId, prep.customerId, campaignId),
    ]);
    if (!live.ok) return refuse(live.code, `${live.message} AutoAds AI could not read the current keywords, so nothing was added.`, 502);
    if (!negatives.ok) {
      return refuse(negatives.code, `${negatives.message} AutoAds AI could not read this campaign's negatives to check against, so nothing was added.`, 502);
    }
    if (live.truncated || negatives.truncated) {
      return refuse("too_large", "This campaign has more keywords or negatives than AutoAds AI can read in full, so nothing was added.");
    }

    const adGroups = new Set(live.keywords.map((k) => k.adGroupId));
    const have = new Set(live.keywords.map((k) => `${k.adGroupId}|${normalize(k.text)}|${k.matchType}`));
    const blocked = new Set(negatives.negatives.map((n) => normalize(n.text)));
    const rejected: RejectedKeyword[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      const text = item.text.trim();
      const key = `${item.adGroupId}|${normalize(text)}|${item.matchType}`;
      const base = { text: item.text, matchType: item.matchType };
      if (!text || text.length > 80 || /[!@%,*=<>[\]{}()\\|;:"]/.test(text)) {
        rejected.push({ ...base, reason: "invalid", message: "Keywords can't be empty, longer than 80 characters or contain symbols such as ! @ % , * ( ) [ ]." });
      } else if (!adGroups.has(item.adGroupId)) {
        rejected.push({ ...base, reason: "unknown_ad_group", message: "That ad group has no keywords on this campaign that AutoAds AI could read, so it can't be targeted here." });
      } else if (have.has(key) || seen.has(key)) {
        rejected.push({ ...base, reason: "duplicate", message: "This ad group already has that keyword with that match type." });
      } else if (blocked.has(normalize(text))) {
        rejected.push({ ...base, reason: "blocked_by_negative", message: "A negative keyword on this campaign has the same text, so this keyword would never serve." });
      }
      seen.add(key);
    }
    if (rejected.length > 0) {
      return { ...refuse("refused", `${rejected.length} of these ${rejected.length === 1 ? "was" : "were"} refused, so nothing was added.`, 422), rejected };
    }

    const sent = await send(
      ports,
      workspaceId,
      prep.customerId,
      items.map((i) => ({
        adGroupCriterionOperation: {
          create: {
            adGroup: `customers/${prep.customerId}/adGroups/${i.adGroupId}`,
            status: "ENABLED",
            keyword: { text: i.text.trim(), matchType: MATCH_TO_GOOGLE[i.matchType] },
          },
        },
      })),
    );
    const detail = { external: true, googleCampaignId: campaignId, change: "add", count: items.length, keywords: items.map((i) => i.text.trim()) };
    if (!sent.ok) {
      await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.keywords_changed", outcome: "failure", platform: "google", detail: { ...detail, code: sent.code } });
      return refuse(sent.code, `${sent.message} No keywords were added.`, 502);
    }
    await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.keywords_changed", outcome: "success", platform: "google", detail });
    return { ok: true, added: items.length, message: `Added ${items.length} keyword${items.length === 1 ? "" : "s"} to the campaign on Google Ads.` };
  } finally {
    await ports.releaseLock(workspaceId, lockKey(campaignId), token);
  }
}
