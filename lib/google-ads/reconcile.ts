import { searchGoogleAds } from "./api";
import type { CampaignLocalStatus } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// RECONCILIATION — "is what we think is true, still true on the account?"
//
// ── WHY A CAMPAIGN'S REAL STATUS IS NEVER STORED AS TRUTH ──
//
// §3.5.2 classes live campaign status as TRANSIENT, and `Campaign.localStatus`
// is documented as "as we last knew it" for that reason. A merchant can pause,
// resume, remove or re-budget a campaign in the Google Ads UI at any moment, and
// nothing tells us. So anything that shows a merchant "this campaign is live
// right now" has to RE-READ, and this module is that read.
//
// ── THE THREE THINGS A LIVE PROBE OF A REAL ACCOUNT TAUGHT THE REFERENCE ──
//
// None of these is obvious from the documentation, and each one is a wrong
// answer waiting to happen:
//
//  1. GAQL RETURNS REMOVED CAMPAIGNS. A `SELECT … FROM campaign` came back with
//     50 rows, every one `status = REMOVED`, and adding `WHERE campaign.status
//     != 'REMOVED'` returned zero. So "a row came back" does NOT mean "the
//     campaign is still there" — treating presence as row-existence reports
//     every deleted campaign as alive.
//  2. A campaign id that does not exist returns ZERO ROWS, not an error. That is
//     the only clean "it is gone" signal available.
//  3. A NON-NUMERIC id THROWS at the API rather than returning nothing. So an id
//     that cannot be a Google campaign id must be classified WITHOUT querying —
//     and as `unknown`, never as `missing`, because nothing was learned.
//
// ── A FAILED READ IS NOT A FINDING, AND HERE IT IS EXPENSIVE ──
//
// `unknown` is a first-class outcome and it BLOCKS AND CONCLUDES NOTHING. The
// temptation is to treat an unreadable campaign as a removed one and let the
// merchant relaunch — which, if the read failed because Google was briefly
// unavailable, creates a SECOND live campaign spending the same budget. So
// `canRelaunch` is true in exactly one case: Google was reached, and Google said
// the campaign is gone.
//
// ── WHAT IS READ, AND WHAT IS DELIBERATELY NOT ──
//
// Ids, names, statuses and the budget amount WE set. No metrics (those are
// `CampaignReport`, as bounded aggregates), no whole campaign object, no raw
// GAQL row is persisted. The row is read, classified, and discarded.
// ─────────────────────────────────────────────────────────────────────────────

/** Google's own campaign status, as a name rather than the wire enum integer. */
export type GoogleCampaignStatus = "ENABLED" | "PAUSED" | "REMOVED" | "UNKNOWN";

export type PresenceState =
  /** Nothing stored locally to check — no campaign row, or no Google id on it. */
  | "no_campaign"
  /** Read succeeded: the campaign is there and is not REMOVED. */
  | "present"
  /** Read succeeded: Google still returns it, as REMOVED. */
  | "removed"
  /** Read succeeded: Google returned no row for this id at all. */
  | "missing"
  /** The read did not complete, or the id could not be queried. */
  | "unknown";

export interface CampaignPresence {
  state: PresenceState;
  googleCampaignId: string | null;
  /** Google's status when a row came back; null when none did or the read failed. */
  googleStatus: GoogleCampaignStatus | null;
  /** The campaign's name ON GOOGLE — proof of what was actually read. */
  campaignName: string | null;
  /**
   * True ONLY when Google was successfully read AND answered that the campaign
   * is gone. THE ONLY FIELD A RELAUNCH MAY BE GATED ON. See the header.
   */
  canRelaunch: boolean;
  /** Whether Google was actually reached and answered about this id. */
  verified: boolean;
  /** One sentence, safe to render as-is. */
  message: string;
  /** Why the check could not complete — null when it did. */
  unavailableReason: string | null;
}

/**
 * Google's `CampaignStatus` enum, transcribed rather than imported.
 *
 * The REST transport returns the NAME (`"ENABLED"`), but a client library
 * returns the wire integer, and stored fixtures from either exist. Both are
 * accepted; anything else is `UNKNOWN` rather than coerced — a status we cannot
 * read must not become a status we assert.
 */
const STATUS_BY_CODE: Readonly<Record<number, GoogleCampaignStatus>> = {
  2: "ENABLED",
  3: "PAUSED",
  4: "REMOVED",
};

export function normalizeCampaignStatus(
  status: number | string | null | undefined,
): GoogleCampaignStatus {
  if (typeof status === "number") return STATUS_BY_CODE[status] ?? "UNKNOWN";
  if (typeof status === "string") {
    const upper = status.trim().toUpperCase();
    if (upper === "ENABLED" || upper === "PAUSED" || upper === "REMOVED") return upper;
    const asNumber = Number(upper);
    if (Number.isInteger(asNumber)) return STATUS_BY_CODE[asNumber] ?? "UNKNOWN";
  }
  return "UNKNOWN";
}

/** The Google status as OUR stored vocabulary. `UNKNOWN` maps to `unknown`. */
export function toLocalStatus(status: GoogleCampaignStatus): CampaignLocalStatus {
  switch (status) {
    case "ENABLED":
      return "enabled";
    case "PAUSED":
      return "paused";
    case "REMOVED":
      return "removed";
    case "UNKNOWN":
      return "unknown";
  }
}

/** True when an id could possibly be a Google campaign id. See point 3 above. */
export function isQueryableCampaignId(id: string | null | undefined): boolean {
  return typeof id === "string" && /^\d+$/.test(id.trim());
}

export interface PresenceRow {
  id: string | number | null;
  name: string | null;
  status: number | string | null;
}

/**
 * Classifies a presence read. **PURE** — the network half is `readPresence`.
 *
 * Split so every branch below is testable against a literal instead of only by
 * arranging a live ad account, which is how points 1–3 in the header came to be
 * wrong in the first place.
 */
export function classifyPresence(input: {
  googleCampaignId: string | null;
  /** The rows the read returned. Empty means Google answered "no such campaign". */
  rows: readonly PresenceRow[];
  /** Set when the read did not complete. Forces `unknown`. */
  unavailableReason?: string | null;
}): CampaignPresence {
  const id = input.googleCampaignId?.trim() || null;

  if (!id) {
    return {
      state: "no_campaign",
      googleCampaignId: null,
      googleStatus: null,
      campaignName: null,
      canRelaunch: false,
      verified: false,
      message: "No campaign has been launched for this build yet.",
      unavailableReason: null,
    };
  }

  if (!isQueryableCampaignId(id)) {
    return {
      state: "unknown",
      googleCampaignId: id,
      googleStatus: null,
      campaignName: null,
      // NOT `missing`. An unqueryable id teaches us nothing about a real
      // campaign, and letting a relaunch through here would be a double-spend
      // decided by a malformed string.
      canRelaunch: false,
      verified: false,
      message:
        "The stored campaign identifier is not one Google Ads can be asked about, so this " +
        "campaign's live status could not be checked.",
      unavailableReason: "unqueryable_campaign_id",
    };
  }

  if (input.unavailableReason) {
    return {
      state: "unknown",
      googleCampaignId: id,
      googleStatus: null,
      campaignName: null,
      canRelaunch: false,
      verified: false,
      message:
        "Google Ads could not be reached to check this campaign, so nothing is known about " +
        "its current state. It has not been assumed to be gone.",
      unavailableReason: input.unavailableReason,
    };
  }

  // POINT 2: zero rows is Google's clean "it does not exist" answer, and it is
  // the ONLY thing that sets `canRelaunch`.
  if (input.rows.length === 0) {
    return {
      state: "missing",
      googleCampaignId: id,
      googleStatus: null,
      campaignName: null,
      canRelaunch: true,
      verified: true,
      message:
        "Google Ads has no campaign with this identifier any more. It was deleted outside " +
        "this app, so nothing is spending and this build can be launched again.",
      unavailableReason: null,
    };
  }

  const row = input.rows[0];
  const status = normalizeCampaignStatus(row.status);
  const name = typeof row.name === "string" ? row.name : null;

  // POINT 1: a row came back and it may still be REMOVED.
  if (status === "REMOVED") {
    return {
      state: "removed",
      googleCampaignId: id,
      googleStatus: status,
      campaignName: name,
      // A removed campaign is genuinely gone and cannot be revived — Google
      // treats REMOVED as terminal and read-only — so relaunching is correct.
      canRelaunch: true,
      verified: true,
      message:
        "This campaign was removed in Google Ads. Removal is permanent there, so nothing is " +
        "spending and this build can be launched again as a new campaign.",
      unavailableReason: null,
    };
  }

  return {
    state: "present",
    googleCampaignId: id,
    googleStatus: status,
    campaignName: name,
    canRelaunch: false,
    verified: true,
    message:
      status === "ENABLED"
        ? `This campaign is live in Google Ads${name ? ` as "${name}"` : ""} and is spending.`
        : `This campaign exists in Google Ads${name ? ` as "${name}"` : ""} and is paused, so it ` +
          "is not spending.",
    unavailableReason: null,
  };
}

/**
 * Reads a campaign's presence from the account.
 *
 * The GAQL deliberately does NOT filter out REMOVED — see point 1. Filtering
 * would collapse "removed" and "missing" into one answer, and they are different
 * facts: a removed campaign was deleted deliberately, a missing one never
 * existed under this id, and only the first tells the merchant something about
 * their own account.
 */
export async function readCampaignPresence(input: {
  workspaceId: string;
  customerId: string;
  googleCampaignId: string | null;
}): Promise<CampaignPresence> {
  const id = input.googleCampaignId?.trim() || null;
  if (!id || !isQueryableCampaignId(id)) {
    return classifyPresence({ googleCampaignId: id, rows: [] , unavailableReason: id ? "unqueryable_campaign_id" : null });
  }

  const found = await searchGoogleAds(
    { workspaceId: input.workspaceId },
    {
      customerId: input.customerId,
      // Ids, name and status only. No metric is selected: metrics are a
      // different read with a different retention answer, and pulling them here
      // would put Google-authored numbers in a code path that stores nothing.
      query:
        "SELECT campaign.id, campaign.name, campaign.status " +
        `FROM campaign WHERE campaign.id = ${id} LIMIT 1`,
    },
  );

  if (!found.ok) {
    return classifyPresence({
      googleCampaignId: id,
      rows: [],
      // The CLASSIFIED code, never the provider's message — the same rule the
      // launch path holds.
      unavailableReason: found.classified.code,
    });
  }

  const rows = found.value.results.map((result) => {
    const row = result as { campaign?: { id?: unknown; name?: unknown; status?: unknown } };
    return {
      id: typeof row.campaign?.id === "string" || typeof row.campaign?.id === "number" ? row.campaign.id : null,
      name: typeof row.campaign?.name === "string" ? row.campaign.name : null,
      status:
        typeof row.campaign?.status === "string" || typeof row.campaign?.status === "number"
          ? row.campaign.status
          : null,
    } satisfies PresenceRow;
  });

  return classifyPresence({ googleCampaignId: id, rows });
}

// ─────────────────────────────────────────────────────────────────────────────
// STRUCTURE RECONCILIATION
//
// Presence answers "does the campaign exist". This answers "does what we
// recorded match what is there" — which matters after an ADOPTED launch, where
// we recorded only the one ad group the reconcile read could see, and after any
// edit a merchant made in the Google Ads UI.
// ─────────────────────────────────────────────────────────────────────────────

export interface RecordedAdGroup {
  googleAdGroupId: string;
  name: string;
}

export interface LiveAdGroup {
  googleAdGroupId: string;
  name: string;
  status: GoogleCampaignStatus;
}

export interface StructureDrift {
  /** Ad groups on the account that we have no record of. */
  unrecorded: LiveAdGroup[];
  /** Ad groups we recorded that no longer exist on the account. */
  vanished: RecordedAdGroup[];
  /** Ad groups whose name we recorded differently from the live one. */
  renamed: { googleAdGroupId: string; recordedName: string; liveName: string }[];
  /** True when everything we recorded matches what is there. */
  inSync: boolean;
}

/**
 * Compares what we recorded against what the account holds. **PURE.**
 *
 * REPORTED, NEVER SILENTLY REPAIRED. It is tempting to have this write the
 * differences back, and that would be wrong in both directions: an ad group we
 * do not know about may have been created deliberately by the merchant in the
 * Google Ads UI, and deleting our record of a vanished one destroys the only
 * trace that this app created it. So the drift is surfaced and the merchant —
 * or an explicit repair action — decides.
 *
 * A RENAME IS NOT AN ERROR. It is listed because a merchant who renamed an ad
 * group in Google Ads should see that this app still calls it something else,
 * not because either name is wrong.
 */
export function compareStructure(
  recorded: readonly RecordedAdGroup[],
  live: readonly LiveAdGroup[],
): StructureDrift {
  const recordedById = new Map(recorded.map((group) => [group.googleAdGroupId, group]));
  const liveById = new Map(live.map((group) => [group.googleAdGroupId, group]));

  const unrecorded = live.filter(
    (group) => !recordedById.has(group.googleAdGroupId) && group.status !== "REMOVED",
  );
  const vanished = recorded.filter((group) => !liveById.has(group.googleAdGroupId));

  const renamed: StructureDrift["renamed"] = [];
  for (const group of recorded) {
    const liveGroup = liveById.get(group.googleAdGroupId);
    if (liveGroup && liveGroup.name !== group.name) {
      renamed.push({
        googleAdGroupId: group.googleAdGroupId,
        recordedName: group.name,
        liveName: liveGroup.name,
      });
    }
  }

  return {
    unrecorded,
    vanished,
    renamed,
    inSync: unrecorded.length === 0 && vanished.length === 0 && renamed.length === 0,
  };
}

/** Reads the campaign's live ad groups. Ids, names and statuses only. */
export async function readCampaignStructure(input: {
  workspaceId: string;
  customerId: string;
  googleCampaignId: string;
}): Promise<{ ok: true; adGroups: LiveAdGroup[] } | { ok: false; reason: string }> {
  if (!isQueryableCampaignId(input.googleCampaignId)) {
    return { ok: false, reason: "unqueryable_campaign_id" };
  }

  const found = await searchGoogleAds(
    { workspaceId: input.workspaceId },
    {
      customerId: input.customerId,
      query:
        "SELECT ad_group.id, ad_group.name, ad_group.status FROM ad_group " +
        `WHERE campaign.id = ${input.googleCampaignId} LIMIT 200`,
    },
  );

  if (!found.ok) return { ok: false, reason: found.classified.code };

  const adGroups: LiveAdGroup[] = [];
  for (const result of found.value.results) {
    const row = result as { adGroup?: { id?: unknown; name?: unknown; status?: unknown } };
    const id =
      typeof row.adGroup?.id === "string"
        ? row.adGroup.id
        : typeof row.adGroup?.id === "number"
          ? String(row.adGroup.id)
          : null;
    if (!id) continue;
    adGroups.push({
      googleAdGroupId: id,
      name: typeof row.adGroup?.name === "string" ? row.adGroup.name : "",
      status: normalizeCampaignStatus(
        typeof row.adGroup?.status === "string" || typeof row.adGroup?.status === "number"
          ? row.adGroup.status
          : null,
      ),
    });
  }

  return { ok: true, adGroups };
}

/**
 * What a merchant should be told about drift.
 *
 * Says NOTHING when everything matches, rather than "in sync" — a reconcile that
 * announces itself on every load trains people to ignore it, and the one time it
 * has something to say is the time it needs to be read.
 */
export function describeDrift(drift: StructureDrift): string | null {
  if (drift.inSync) return null;

  const parts: string[] = [];
  if (drift.unrecorded.length > 0) {
    parts.push(
      `${drift.unrecorded.length} ad group${drift.unrecorded.length === 1 ? "" : "s"} exist in ` +
        "Google Ads that this app has no record of — most likely added in the Google Ads UI",
    );
  }
  if (drift.vanished.length > 0) {
    parts.push(
      `${drift.vanished.length} ad group${drift.vanished.length === 1 ? "" : "s"} this app ` +
        "created no longer exist in Google Ads",
    );
  }
  if (drift.renamed.length > 0) {
    parts.push(
      `${drift.renamed.length} ad group${drift.renamed.length === 1 ? " has" : "s have"} been ` +
        "renamed in Google Ads",
    );
  }

  return (
    `${parts.join("; ")}. Nothing was changed — this is a comparison, and Google Ads is the ` +
    "account of record."
  );
}
