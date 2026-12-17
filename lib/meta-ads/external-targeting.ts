import { readMetaCampaignAdSets, setMetaAdSetTargeting, type MetaApiResult, type MetaCampaignAdSet } from "./api";
import { META_AGE_CEILING, META_AGE_FLOOR } from "./ad-set-plan";
import { findMetaConnection } from "../db/repo/connections";
import { acquireMetaActionLock, releaseMetaActionLock } from "../db/repo/meta-action-locks";
import { appendAuditLog } from "../db/repo/audit";

// ─────────────────────────────────────────────────────────────────────────────
// AD-SET TARGETING (age, gender, countries) ON A META CAMPAIGN ADPILOT DID NOT
// CREATE.
//
// NOTHING IS STORED. Ad sets and their targeting are read live and returned; the
// only local write is one audit row (`campaign.targeting_changed`) with the
// before and after summaries.
//
// THE ONE THING THAT MAKES THIS DANGEROUS: a Graph write of `targeting` REPLACES
// the whole spec. An ad set a merchant built in Ads Manager typically carries
// interests, custom audiences, lookalikes and exclusions that this app neither
// shows nor models. Sending a freshly built targeting object would silently delete
// all of them and widen the audience — on live spend. So:
//
//   · the write is the FULL live object with ONLY the changed keys altered —
//     every other key is carried through byte for byte, and listed to the merchant
//     ("also targeted by: interests, custom_audiences — unchanged");
//   · COUNTRIES are editable only when the live geo block holds nothing but
//     `countries` and `location_types`. An ad set that also targets cities,
//     regions or radii is read-only for geography, with the reason — rewriting its
//     countries would drop them;
//   · the youngest age is held to AutoAds AI's 18 floor ONLY WHEN THE MERCHANT
//     CHANGES IT — an ad set already targeting 13+ is not blocked from an
//     unrelated edit, and this app never newly sends under-18;
//   · Meta's own validate-only pass runs first, then the write; a refusal from
//     either leaves the ad set as it was.
//
// A targeting change on a running ad set can send it back into Meta's learning
// phase. Meta decides that, not this app, so the UI says "may".
// ─────────────────────────────────────────────────────────────────────────────

export type Gender = "all" | "male" | "female";

export interface ExistingAdSet {
  id: string;
  name: string;
  status: string;
  effectiveStatus: string | null;
  ageMin: number;
  ageMax: number;
  gender: Gender;
  /** null when the geography is not just countries — see geoEditable. */
  countries: string[] | null;
  geoEditable: boolean;
  /** Why geography is read-only, when it is. */
  geoNote: string | null;
  advantageAudience: boolean;
  /** Top-level targeting keys beyond the ones editable here, so the merchant can see what is carried through. */
  alsoTargeted: string[];
}

const EDITABLE_KEYS = new Set(["age_min", "age_max", "age_range", "genders", "geo_locations", "targeting_automation"]);
const GEO_PLAIN_KEYS = new Set(["countries", "location_types"]);
// Echo keys Meta adds on read that carry no user choice; not worth listing.
const NOISE_KEYS = new Set(["targeting_optimization", "publisher_platforms", "facebook_positions", "instagram_positions", "messenger_positions", "audience_network_positions", "device_platforms", "locales_reached"]);

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export function summariseAdSet(raw: MetaCampaignAdSet): ExistingAdSet | null {
  const t = raw.targeting;
  if (!t) return null; // an ad set whose targeting cannot be read is not offered for editing
  const ageMin = typeof t.age_min === "number" ? t.age_min : 18;
  const ageMax = typeof t.age_max === "number" ? t.age_max : 65;
  const genders = Array.isArray(t.genders) ? t.genders.filter((g) => g === 1 || g === 2) : [];
  const gender: Gender = genders.length === 1 ? (genders[0] === 1 ? "male" : "female") : "all";

  const geo = isObject(t.geo_locations) ? t.geo_locations : null;
  let countries: string[] | null = null;
  let geoEditable = false;
  let geoNote: string | null = null;
  if (geo) {
    const extra = Object.keys(geo).filter((k) => !GEO_PLAIN_KEYS.has(k));
    const list = Array.isArray(geo.countries) ? geo.countries.filter((c): c is string => typeof c === "string") : [];
    if (extra.length === 0 && list.length > 0) {
      countries = list;
      geoEditable = true;
    } else if (extra.length > 0) {
      countries = list.length > 0 ? list : null;
      geoNote = `This ad set also targets ${extra.map((k) => k.replace(/_/g, " ")).join(", ")}, so countries can't be changed here without dropping them. Edit geography in Ads Manager.`;
    } else {
      geoNote = "This ad set has no country targeting AutoAds AI can read, so geography is read-only here.";
    }
  } else {
    geoNote = "This ad set has no country targeting AutoAds AI can read, so geography is read-only here.";
  }

  const auto = isObject(t.targeting_automation) ? t.targeting_automation : null;
  const alsoTargeted = Object.keys(t).filter((k) => !EDITABLE_KEYS.has(k) && !NOISE_KEYS.has(k));

  return {
    id: raw.id,
    name: raw.name,
    status: raw.status,
    effectiveStatus: raw.effectiveStatus,
    ageMin,
    ageMax,
    gender,
    countries,
    geoEditable,
    geoNote,
    advantageAudience: auto?.advantage_audience === 1,
    alsoTargeted,
  };
}

export interface TargetingChange {
  ageMin?: number;
  ageMax?: number;
  gender?: Gender;
  countries?: string[];
}

/** The full live targeting with ONLY the requested keys altered. Pure. */
export function mergeTargeting(live: Record<string, unknown>, change: TargetingChange): Record<string, unknown> {
  const next = structuredClone(live);
  if (change.ageMin !== undefined || change.ageMax !== undefined) {
    if (change.ageMin !== undefined) next.age_min = change.ageMin;
    if (change.ageMax !== undefined) next.age_max = change.ageMax;
    delete next.age_range; // a read-side echo that would contradict the new bounds
  }
  if (change.gender !== undefined) {
    if (change.gender === "all") delete next.genders;
    else next.genders = [change.gender === "male" ? 1 : 2];
  }
  if (change.countries !== undefined) {
    const geo = isObject(next.geo_locations) ? { ...next.geo_locations } : {};
    geo.countries = change.countries;
    next.geo_locations = geo;
  }
  return next;
}

type Failure = { ok: false; code: string; message: string; httpStatus: number };
export type TargetingResult<T> = ({ ok: true } & T) | Failure;

function refuse(code: string, message: string, httpStatus = 409): Failure {
  return { ok: false, code, message, httpStatus };
}

export interface ExternalTargetingPorts {
  now: () => Date;
  findConnection: typeof findMetaConnection;
  readAdSets: (workspaceId: string, metaCampaignId: string) => Promise<MetaApiResult<{ adSets: MetaCampaignAdSet[]; truncated: boolean }>>;
  setTargeting: typeof setMetaAdSetTargeting;
  acquireLock: typeof acquireMetaActionLock;
  releaseLock: typeof releaseMetaActionLock;
  audit: typeof appendAuditLog;
}

export function defaultExternalTargetingPorts(): ExternalTargetingPorts {
  return {
    now: () => new Date(),
    findConnection: findMetaConnection,
    readAdSets: readMetaCampaignAdSets,
    setTargeting: setMetaAdSetTargeting,
    acquireLock: acquireMetaActionLock,
    releaseLock: releaseMetaActionLock,
    audit: appendAuditLog,
  };
}

const normalizeId = (id: unknown): string | null =>
  typeof id === "string" && /^(act_)?\d{1,30}$/.test(id) ? id.replace(/^act_/, "") : null;

// Shares the lock the campaign controls take, so a budget change and a targeting
// change on one campaign can never run at the same time.
const lockKey = (campaignId: string) => `ext.${campaignId}`;

async function prepare(
  ports: ExternalTargetingPorts,
  workspaceId: string,
  metaCampaignId: string,
): Promise<{ ok: true; adSets: MetaCampaignAdSet[]; truncated: boolean; adAccountId: string } | Failure> {
  if (!/^\d{1,32}$/.test(metaCampaignId)) return refuse("bad_id", "That campaign id is not usable.", 400);
  const connection = await ports.findConnection(workspaceId);
  if (!connection || !connection.accessTokenEnc || !connection.adAccountId) {
    return refuse("no_connection", "This workspace's Meta connection is not usable, so nothing was sent to Meta.");
  }
  const read = await ports.readAdSets(workspaceId, metaCampaignId);
  if (!read.ok) {
    return refuse(read.classified.code, `${read.message} AutoAds AI could not read this campaign's ad sets, so nothing was changed. That is not the same as there being none.`, 502);
  }
  const connected = normalizeId(connection.adAccountId);
  // Every ad set must belong to the connected account and to THIS campaign.
  const adSets = read.value.adSets.filter((a) => normalizeId(a.accountId) === connected && String(a.campaignId) === metaCampaignId);
  if (read.value.adSets.length > 0 && adSets.length === 0) {
    return refuse("account_mismatch", "This campaign is not on the ad account this workspace is connected to, so nothing was changed.", 404);
  }
  return { ok: true, adSets, truncated: read.value.truncated, adAccountId: connected ?? "" };
}

export async function listExternalAdSets(
  workspaceId: string,
  metaCampaignId: string,
  ports: ExternalTargetingPorts = defaultExternalTargetingPorts(),
): Promise<TargetingResult<{ adSets: ExistingAdSet[]; truncated: boolean; note: string }>> {
  const prep = await prepare(ports, workspaceId, metaCampaignId);
  if (!prep.ok) return prep;
  const adSets = prep.adSets
    .filter((a) => a.status !== "DELETED" && a.status !== "ARCHIVED")
    .map(summariseAdSet)
    .filter((a): a is ExistingAdSet => a !== null);
  return {
    ok: true,
    adSets,
    truncated: prep.truncated,
    note: "Age, gender and countries only, read live just now. Other targeting (interests, custom audiences, exclusions) is carried through unchanged. A change to a running ad set may send it back into Meta's learning phase. Nothing was stored.",
  };
}

export function describeAdSetTargeting(a: Pick<ExistingAdSet, "ageMin" | "ageMax" | "gender" | "countries">): string {
  const gender = a.gender === "all" ? "all genders" : a.gender === "male" ? "men" : "women";
  return `Ages ${a.ageMin}–${a.ageMax}${a.ageMax >= META_AGE_CEILING ? "+" : ""}, ${gender}, ${a.countries?.join(", ") ?? "countries not editable"}`;
}

export async function updateExternalAdSetTargeting(
  workspaceId: string,
  metaCampaignId: string,
  metaAdSetId: string,
  change: TargetingChange,
  actorUserId: string,
  ports: ExternalTargetingPorts = defaultExternalTargetingPorts(),
): Promise<TargetingResult<{ message: string; adSet: ExistingAdSet }>> {
  if (!/^\d{1,32}$/.test(metaAdSetId)) return refuse("bad_id", "That ad set id is not usable.", 400);
  if (change.ageMin === undefined && change.ageMax === undefined && change.gender === undefined && change.countries === undefined) {
    return refuse("empty", "Choose something to change.", 400);
  }
  for (const age of [change.ageMin, change.ageMax]) {
    if (age !== undefined && !Number.isInteger(age)) return refuse("bad_age", "Ages must be whole numbers.", 400);
  }
  if (change.gender !== undefined && !["all", "male", "female"].includes(change.gender)) {
    return refuse("bad_gender", "Gender must be all, male or female.", 400);
  }
  let countries: string[] | undefined;
  if (change.countries !== undefined) {
    countries = [...new Set(change.countries.map((c) => String(c).trim().toUpperCase()))];
    if (countries.length === 0 || countries.length > 25 || countries.some((c) => !/^[A-Z]{2}$/.test(c))) {
      return refuse("bad_countries", "Enter between 1 and 25 two-letter country codes, such as GB or US.", 400);
    }
  }

  const token = await ports.acquireLock(workspaceId, lockKey(metaCampaignId), "targeting", ports.now());
  if (!token) return refuse("action_in_progress", "Another change to this campaign is still running. Wait for it to finish.");

  try {
    const prep = await prepare(ports, workspaceId, metaCampaignId);
    if (!prep.ok) return prep;

    const raw = prep.adSets.find((a) => a.id === metaAdSetId);
    if (!raw) return refuse("not_found", "That ad set is not on this campaign any more, so nothing was changed. Refresh the list.", 404);
    if (raw.status === "DELETED" || raw.status === "ARCHIVED") {
      return refuse("removed", "Meta reports this ad set as deleted or archived, so nothing was changed.");
    }
    const before = summariseAdSet(raw);
    if (!before || !raw.targeting) {
      return refuse("targeting_unreadable", "AutoAds AI could not read this ad set's targeting in full, so it will not rewrite it.");
    }
    if (countries !== undefined && !before.geoEditable) {
      return refuse("geo_locked", before.geoNote ?? "This ad set's geography can't be changed here.");
    }

    // Validate the RESULT of the change, not the request in isolation.
    const ageMin = change.ageMin ?? before.ageMin;
    const ageMax = change.ageMax ?? before.ageMax;
    if (ageMin !== before.ageMin && ageMin < META_AGE_FLOOR) {
      return refuse("age_floor", `AutoAds AI won't newly target anyone under ${META_AGE_FLOOR}: advertising to under-18s has rules it has not implemented.`, 400);
    }
    if (ageMax > META_AGE_CEILING) {
      return refuse("age_ceiling", `${META_AGE_CEILING} is Meta's highest age and means "${META_AGE_CEILING} and over".`, 400);
    }
    if (ageMax < ageMin) return refuse("bad_age_range", "The oldest age must not be younger than the youngest age.", 400);

    const normalized: TargetingChange = {
      ...(change.ageMin !== undefined && change.ageMin !== before.ageMin ? { ageMin: change.ageMin } : {}),
      ...(change.ageMax !== undefined && change.ageMax !== before.ageMax ? { ageMax: change.ageMax } : {}),
      ...(change.gender !== undefined && change.gender !== before.gender ? { gender: change.gender } : {}),
      ...(countries !== undefined && [...countries].sort().join() !== [...(before.countries ?? [])].sort().join() ? { countries } : {}),
    };
    if (Object.keys(normalized).length === 0) {
      return refuse("no_change", "That is the targeting the ad set already has, so nothing was changed.");
    }

    const merged = mergeTargeting(raw.targeting, normalized);
    const detail = {
      external: true,
      metaCampaignId,
      metaAdSetId,
      before: describeAdSetTargeting(before),
      carriedThrough: before.alsoTargeted,
    };

    for (const validateOnly of [true, false]) {
      const write = await ports.setTargeting({ workspaceId, metaAdSetId, targeting: merged, validateOnly });
      if (!write.ok || !write.value.success) {
        const code = write.ok ? "unknown" : write.classified.code;
        await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.targeting_changed", outcome: "failure", platform: "meta", detail: { ...detail, code, stage: validateOnly ? "validate" : "write" } });
        return refuse(code, `${write.ok ? "Meta did not confirm the change." : write.message} The ad set's targeting was not changed.`, 502);
      }
    }

    const after = summariseAdSet({ ...raw, targeting: merged }) ?? before;
    await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.targeting_changed", outcome: "success", platform: "meta", detail: { ...detail, after: describeAdSetTargeting(after) } });
    return {
      ok: true,
      adSet: after,
      message: "Targeting updated on Meta. Meta may take a moment to apply it, and a running ad set may re-enter its learning phase.",
    };
  } finally {
    await ports.releaseLock(workspaceId, lockKey(metaCampaignId), token);
  }
}
