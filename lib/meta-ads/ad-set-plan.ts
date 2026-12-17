import type { CampaignObjective, MetaGenderTarget } from "../domain/vocabulary";
import { metaObjectiveMapping } from "./objectives";
import { countryCodeForGeoTarget, geoTargetName, isKnownGeoTarget } from "../google-ads/geo";
import {
  advantagePlacements,
  describePlacements,
  validatePlacements,
  type MetaPlacementSpec,
} from "./placements";

// ─────────────────────────────────────────────────────────────────────────────
// THE AD SET: who sees the ad, where, and when. **PURE — no network, no
// credential, and no clock it reaches for.**
//
// Step 6c built the ad set as a fixed shape: one country derived from the
// campaign's market, ages 18–65, no gender filter, automatic placements, no
// schedule. Every one of those was a defensible default and none of them was a
// CHOICE — `DEFAULT_AGE_MIN` and `DEFAULT_AGE_MAX` were constants in the plan
// builder with no way for a merchant to reach them.
//
// This module is the ad set as a thing a merchant configures. It is the second
// level of `Campaign → Ad Set → Ad`, and it is deliberately separable: the plan
// row has its own id, so an Ad can point at an ad set later without anything
// here moving.
//
// ── THE CAMPAIGN OWNS THE OBJECTIVE. THE AD SET OWNS DELIVERY. ──
//
//   campaign : objective, name                          (Phase 1)
//   ad set   : audience, placements, schedule, budget    (here)
//   ad       : the creative                              (later)
//
// `optimizationGoal` and `billingEvent` are DERIVED from the campaign's
// objective by `metaObjectiveMapping` and are NOT editable, which is a refusal
// rather than an omission. Meta's optimisation goals that a merchant would
// actually want to switch to — `OFFSITE_CONVERSIONS`, `LEAD_GENERATION` — each
// need a `promoted_object` naming a Pixel or an instant form, and this project
// has neither model and neither picker (D47). Offering the dropdown and then
// sending a goal with nothing to optimise against is the failure D47 exists to
// prevent, reached one level down. So the field is SHOWN, with the reason.
//
// ── THE BUDGET STAYS ON THE PIPELINE, AND IS STILL THE AD SET'S ──
//
// Meta rejects a budget set at both campaign and ad-set level, and Step 6c
// chose the ad set (`campaign-plan.ts` sends `daily_budget` on the ad set and
// `is_adset_budget_sharing_enabled: false` on the campaign). That is unchanged.
// `MetaPipeline.budgetDailyMicros` is therefore ALREADY the ad set's budget,
// and copying it onto this row would create a second field that has to agree
// with the first — the drift both reference changelogs are largely a record of.
// The ad set screen edits it through the Phase-1 route that already owns it.
//
// ── WHAT THIS STEP REFUSES TO OFFER, AND WHY IT IS A REFUSAL ──
//
// Interests, cities, regions, locales, retargeting and lookalikes are all in
// the reference and are all absent here on purpose:
//
//   · INTERESTS / CITIES / REGIONS / LOCALES are Meta-authored ids that only a
//     live Graph `/search` can produce, and storing one means persisting a
//     value a Meta API returned. CLAUDE.md's data policy is explicit: a field
//     carrying Meta API data "must appear in the spec's §3.5.2 classification
//     table with a class and a reason", and "a field that is not listed is not
//     permitted". §3.5.2 classifies Google's `user_list` (row 41) and nothing
//     equivalent for Meta. That is a decision to be taken with the spec open,
//     not one to take by writing the field.
//   · RETARGETING / LOOKALIKE need a Pixel or a custom audience. Same gap D47
//     already refuses Sales and Leads for, and the same honest answer: this is
//     a limitation here, not a problem with the merchant's Meta account.
//
// Country, age, gender, placements and schedule need none of that — they are
// our own vocabulary and the merchant's own choices — so they are what this
// step ships, and `advantageAudience` lets Meta widen beyond them when asked.
// ─────────────────────────────────────────────────────────────────────────────

/** Meta's own floor and ceiling. Below 18 is refused outright — see below. */
export const META_AGE_FLOOR = 18;
export const META_AGE_CEILING = 65;

/** Step 6c's constants, now the DEFAULTS a merchant may change. */
export const DEFAULT_AGE_MIN = 18;
export const DEFAULT_AGE_MAX = 65;

/**
 * How far in the past a start time may be and still be sent.
 *
 * A merchant who set "today" an hour ago and presses launch now has a start
 * time in the past, and Meta simply starts immediately — refusing that would
 * be refusing the ordinary case. A start time days in the past is a stale draft
 * and is worth saying so about.
 */
export const START_TIME_PAST_TOLERANCE_MS = 24 * 60 * 60 * 1000;

/** The merchant's ad set configuration. Everything here was chosen, not read. */
export interface MetaAdSetPlanInput {
  /**
   * `geo_target_constant` ids from the SHARED picker (`lib/google-ads/geo.ts`),
   * whose options already carry the ISO code Meta needs. One picker, both
   * platforms, and no Meta-authored geo id is ever stored.
   */
  locationCodes: number[];
  ageMin: number;
  ageMax: number;
  genders: MetaGenderTarget;
  placements: MetaPlacementSpec;
  /**
   * Let Meta look beyond the targeting above when it finds better results.
   *
   * Meta's own default for a new ad set is ON. This project defaults it OFF,
   * because "we will show your ad to people you did not ask for" is a thing a
   * merchant should switch on rather than discover.
   */
  advantageAudience: boolean;
  /** ISO instants. `null` start = begin as soon as it is launched. */
  startTime: Date | null;
  endTime: Date | null;
}

export type MetaAdSetProblemKind =
  | "no_location"
  | "unknown_location"
  | "unmappable_location"
  | "bad_age_range"
  | "placements"
  | "bad_schedule";

export interface MetaAdSetProblem {
  kind: MetaAdSetProblemKind;
  message: string;
}

export interface MetaAdSetWarning {
  kind: "vertical_asset" | "narrow_audience" | "stale_start" | "advantage_audience";
  message: string;
}

export interface MetaAdSetVerdict {
  /** Non-empty means this ad set is not sendable. */
  problems: MetaAdSetProblem[];
  /** Never blocks anything. */
  warnings: MetaAdSetWarning[];
  /** ISO country codes, in the order the markets were chosen. */
  countryCodes: string[];
}

/** The ad set every campaign starts with, before anyone has been asked. */
export function defaultAdSetPlan(locationCode: number | null | undefined): MetaAdSetPlanInput {
  return {
    locationCodes: typeof locationCode === "number" ? [locationCode] : [],
    ageMin: DEFAULT_AGE_MIN,
    ageMax: DEFAULT_AGE_MAX,
    genders: "all",
    placements: advantagePlacements(),
    advantageAudience: false,
    startTime: null,
    endTime: null,
  };
}

/**
 * Is this ad set sendable, and what should the merchant be told about it?
 *
 * `now` is an ARGUMENT, not a `Date.now()` this function reaches for — the
 * schedule rules are the awkward half to test and a clock it owned would make
 * "a start time three days ago is stale" a test that fails in three days.
 */
export function validateAdSetPlan(
  plan: MetaAdSetPlanInput,
  now: Date = new Date(),
): MetaAdSetVerdict {
  const problems: MetaAdSetProblem[] = [];
  const warnings: MetaAdSetWarning[] = [];

  // ── geo: refused, never defaulted (the Step-5 rule, unchanged) ───────────
  const countryCodes: string[] = [];
  if (plan.locationCodes.length === 0) {
    problems.push({
      kind: "no_location",
      message:
        "Choose at least one country for this ad set. Meta needs somewhere to show the " +
        "ad and AutoAds AI never assumes a market.",
    });
  }
  for (const code of plan.locationCodes) {
    if (!isKnownGeoTarget(code)) {
      problems.push({
        kind: "unknown_location",
        message: `Market ${code} is not one this app offers. Pick markets from the list.`,
      });
      continue;
    }
    const iso = countryCodeForGeoTarget(code);
    if (iso === null) {
      problems.push({
        kind: "unmappable_location",
        message:
          `This app cannot map ${geoTargetName(code) ?? `market ${code}`} to a country ` +
          "Meta recognises, so it will not guess one. Pick another market.",
      });
      continue;
    }
    if (!countryCodes.includes(iso)) countryCodes.push(iso);
  }

  // ── age ─────────────────────────────────────────────────────────────────
  //
  // 18 IS A FLOOR, NOT A DEFAULT WE HAPPEN TO USE. Meta allows 13 in its own
  // spec, and advertising to minors carries obligations — a special ad
  // category, in several markets a legal one — that this project has neither
  // modelled nor reviewed (`special_ad_categories: []` is sent empty). Offering
  // a control that sends 13 would be offering a decision nobody here is
  // entitled to make on a merchant's behalf.
  if (!Number.isInteger(plan.ageMin) || !Number.isInteger(plan.ageMax)) {
    problems.push({ kind: "bad_age_range", message: "Ages must be whole numbers." });
  } else if (plan.ageMin < META_AGE_FLOOR) {
    problems.push({
      kind: "bad_age_range",
      message:
        `The youngest age this app will target is ${META_AGE_FLOOR}. Advertising to under-18s ` +
        "has rules AutoAds AI has not implemented, so it refuses rather than sending it.",
    });
  } else if (plan.ageMax > META_AGE_CEILING) {
    problems.push({
      kind: "bad_age_range",
      message:
        `${META_AGE_CEILING} is Meta's highest age — it means "${META_AGE_CEILING} and over", ` +
        "not an upper limit.",
    });
  } else if (plan.ageMax < plan.ageMin) {
    problems.push({
      kind: "bad_age_range",
      message: "The oldest age must not be younger than the youngest age.",
    });
  } else if (plan.ageMax - plan.ageMin < 5 && plan.genders !== "all") {
    warnings.push({
      kind: "narrow_audience",
      message:
        `Ages ${plan.ageMin}–${plan.ageMax} with a gender filter is a very small audience. ` +
        "Meta may not be able to spend the daily budget, and it will still launch.",
    });
  }

  // ── placements ──────────────────────────────────────────────────────────
  const placementCheck = validatePlacements(plan.placements);
  for (const message of placementCheck.problems) {
    problems.push({ kind: "placements", message });
  }
  if (placementCheck.needsVerticalAsset) {
    warnings.push({
      kind: "vertical_asset",
      message:
        "These placements include Stories and Reels, which are 9:16. A square or " +
        "landscape image is shown letterboxed there. It will still launch.",
    });
  }

  // ── schedule ────────────────────────────────────────────────────────────
  const start = plan.startTime;
  const end = plan.endTime;
  if (start && Number.isNaN(start.getTime())) {
    problems.push({ kind: "bad_schedule", message: "That start date is not a real date." });
  }
  if (end && Number.isNaN(end.getTime())) {
    problems.push({ kind: "bad_schedule", message: "That end date is not a real date." });
  }
  if (start && end && !Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())) {
    if (end.getTime() <= start.getTime()) {
      problems.push({
        kind: "bad_schedule",
        message: "The end date must be after the start date.",
      });
    }
  }
  if (end && !start) {
    // Meta accepts an end with no start and begins immediately, so this is not
    // a refusal — but a merchant who set only an end date probably meant both.
    warnings.push({
      kind: "stale_start",
      message:
        "This ad set has an end date and no start date, so it starts as soon as you " +
        "launch it.",
    });
  }
  if (start && !Number.isNaN(start.getTime())) {
    const age = now.getTime() - start.getTime();
    if (age > START_TIME_PAST_TOLERANCE_MS) {
      warnings.push({
        kind: "stale_start",
        message:
          "The start date is in the past, so this ad set begins the moment it is " +
          "launched. Change it if you meant a later date.",
      });
    }
  }

  if (plan.advantageAudience) {
    warnings.push({
      kind: "advantage_audience",
      message:
        "Advantage+ audience is on, so Meta may show this ad beyond the ages, genders " +
        "and countries chosen here when it expects better results.",
    });
  }

  return { problems, warnings, countryCodes };
}

export function isSendableAdSetPlan(verdict: MetaAdSetVerdict): boolean {
  return verdict.problems.length === 0;
}

// ── the transport translation ───────────────────────────────────────────────

export interface MetaTargetingSpec {
  /**
   * OMITTED when no country resolved, never sent as `{ countries: [] }`.
   *
   * An empty country list is not "target nowhere" to Meta, it is a malformed
   * geo block — and the plan is already unsendable at that point, so the honest
   * payload is the one with nothing invented in it. This is also exactly what
   * Step 6c emitted for a market-less build, so the diagnostic payload a
   * merchant can see is unchanged.
   */
  geo_locations?: { countries: string[] };
  age_min: number;
  age_max: number;
  targeting_automation: { advantage_audience: 0 | 1 };
  genders?: number[];
  publisher_platforms?: string[];
  facebook_positions?: string[];
  instagram_positions?: string[];
  messenger_positions?: string[];
  audience_network_positions?: string[];
  device_platforms?: string[];
}

/**
 * The ad set's `targeting` block, as Meta wants it.
 *
 * ONE TRANSLATION, AT THE BOUNDARY, exactly as `metaObjectiveMapping` maps the
 * objective and `checkDailyBudget` maps the money. Nothing above this function
 * knows Meta's shapes, and nothing below it knows ours.
 *
 * Two of these translations are the kind that gets written wrong twice:
 *
 *   · `genders` is OMITTED for everyone and is `[1]` / `[2]` otherwise. Sending
 *     `[1, 2]` for "all" is accepted by Meta and is not the same targeting —
 *     it excludes people whose gender Meta has no value for.
 *   · `advantage_audience` is `0` / `1`, not a boolean. A JSON `false` here is
 *     not the same as `0` to this field.
 *
 * `countryCodes` comes from `validateAdSetPlan`, so an unmappable market has
 * already been refused and cannot reach the wire as a silent omission.
 */
export function buildAdSetTargeting(
  plan: MetaAdSetPlanInput,
  countryCodes: string[],
): MetaTargetingSpec {
  const spec: MetaTargetingSpec = {
    age_min: plan.ageMin,
    age_max: plan.ageMax,
    // SENT EXPLICITLY, in both states. Meta's own default for a new ad set is
    // Advantage+ audience ON, so omitting the key when a merchant has not asked
    // for it would hand the decision to Meta and widen targeting the merchant
    // chose. Same class as `is_adset_budget_sharing_enabled: false` and the
    // Google side's `explicitlyShared: false` — a field whose absence means
    // something other than what it looks like.
    targeting_automation: { advantage_audience: plan.advantageAudience ? 1 : 0 },
  };
  if (countryCodes.length > 0) {
    spec.geo_locations = { countries: countryCodes };
  }

  if (plan.genders === "male") spec.genders = [1];
  else if (plan.genders === "female") spec.genders = [2];

  // `advantage` emits NOTHING — that IS Advantage+ Placements, and it is the
  // same wire format Step 6c produced, so an ad set on the default is
  // byte-identical to one launched before this step existed.
  const placements = plan.placements;
  if (placements.mode === "manual") {
    if (placements.publisherPlatforms?.length) {
      spec.publisher_platforms = placements.publisherPlatforms;
    }
    if (placements.facebookPositions?.length) {
      spec.facebook_positions = placements.facebookPositions;
    }
    if (placements.instagramPositions?.length) {
      spec.instagram_positions = placements.instagramPositions;
    }
    if (placements.messengerPositions?.length) {
      spec.messenger_positions = placements.messengerPositions;
    }
    if (placements.audienceNetworkPositions?.length) {
      spec.audience_network_positions = placements.audienceNetworkPositions;
    }
    if (placements.devicePlatforms?.length) {
      spec.device_platforms = placements.devicePlatforms;
    }
  }

  return spec;
}

/**
 * `start_time` / `end_time`, or nothing.
 *
 * Meta wants ISO 8601. An absent start means "as soon as it is active", which
 * is what a merchant who set no date asked for — so the KEY IS OMITTED rather
 * than sent as an empty string or as "now". Sending a computed `now` would make
 * a draft launched an hour later start an hour late for no reason anyone chose.
 */
export function buildAdSetSchedule(plan: MetaAdSetPlanInput): {
  start_time?: string;
  end_time?: string;
} {
  const schedule: { start_time?: string; end_time?: string } = {};
  if (plan.startTime && !Number.isNaN(plan.startTime.getTime())) {
    schedule.start_time = plan.startTime.toISOString();
  }
  if (plan.endTime && !Number.isNaN(plan.endTime.getTime())) {
    schedule.end_time = plan.endTime.toISOString();
  }
  return schedule;
}

// ── how it reads back ───────────────────────────────────────────────────────

/** What the campaign's objective fixes about delivery, and why it is fixed. */
export function describeDelivery(objective: CampaignObjective): {
  optimizationGoal: string;
  billingEvent: string;
  editable: false;
  reason: string;
} {
  const mapping = metaObjectiveMapping(objective);
  return {
    optimizationGoal: mapping.optimizationGoal,
    billingEvent: mapping.billingEvent,
    editable: false,
    reason:
      "This is set by the campaign's objective. The other goals Meta offers " +
      "optimise for a conversion or a lead, and each one needs a Pixel or an instant " +
      "form attached to the ad set — this app supports neither yet, so it does not " +
      "offer a choice it could not send.",
  };
}

/** One line per section, for a review summary or an ad set row. */
export function describeAdSet(
  plan: MetaAdSetPlanInput,
  countryCodes: string[],
): { audience: string; placements: string; schedule: string } {
  const markets = plan.locationCodes
    .map((code) => geoTargetName(code) ?? `Market ${code}`)
    .join(", ");
  const genderLabel =
    plan.genders === "all" ? "all genders" : plan.genders === "male" ? "men" : "women";

  const audience =
    `${markets || "no market chosen"} · ages ${plan.ageMin}–${plan.ageMax}` +
    `${plan.ageMax >= META_AGE_CEILING ? "+" : ""} · ${genderLabel}` +
    `${plan.advantageAudience ? " · Advantage+ audience on" : ""}` +
    `${countryCodes.length > 0 ? ` (${countryCodes.join(", ")})` : ""}`;

  let schedule: string;
  if (!plan.startTime && !plan.endTime) {
    schedule = "Runs from launch until you stop it";
  } else if (plan.startTime && !plan.endTime) {
    schedule = `Starts ${isoDay(plan.startTime)}, no end date`;
  } else if (!plan.startTime && plan.endTime) {
    schedule = `Starts at launch, ends ${isoDay(plan.endTime)}`;
  } else {
    schedule = `${isoDay(plan.startTime!)} → ${isoDay(plan.endTime!)}`;
  }

  return { audience, placements: describePlacements(plan.placements), schedule };
}

/**
 * `YYYY-MM-DD` in UTC.
 *
 * Deliberately NOT `toLocaleDateString()`: this project has already shipped a
 * hydration mismatch from one of those, where the server rendered `08/09/2026`
 * and the browser `9/8/2026` and the page stopped hydrating. A fixed UTC string
 * renders identically on both sides.
 */
export function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

// ── the stored row → the plan ───────────────────────────────────────────────

/**
 * The stored row's shape, structurally.
 *
 * Declared here rather than imported from `lib/db/models` because this module
 * is PURE and the tenancy lint rule forbids a value import of the models from
 * outside `lib/db/` — and because a structural parameter is what keeps this
 * file loadable by a test and by a client bundle. Same technique
 * `lib/db/verify-write.ts` uses, for the same reason.
 */
export interface StoredAdSetPlanRow {
  locationCodes?: number[] | null;
  ageMin?: number | null;
  ageMax?: number | null;
  genders?: string | null;
  advantageAudience?: boolean | null;
  placementMode?: string | null;
  publisherPlatforms?: string[] | null;
  facebookPositions?: string[] | null;
  instagramPositions?: string[] | null;
  messengerPositions?: string[] | null;
  audienceNetworkPositions?: string[] | null;
  devicePlatforms?: string[] | null;
  startTime?: Date | null;
  endTime?: Date | null;
}

/**
 * Read a stored ad set back as a plan.
 *
 * `null` is the campaign that has never had its ad set opened, and it falls
 * back to `defaultAdSetPlan` seeded from the campaign's own market — so a
 * campaign created before this step existed reads back as exactly the ad set
 * Step 6c would have sent, rather than as an empty one that suddenly refuses to
 * launch. **A default is never written by a read**; it is what the screen opens
 * on, and the first Save is what makes it a row.
 */
export function adSetPlanFromRow(
  row: StoredAdSetPlanRow | null | undefined,
  campaignLocationCode: number | null | undefined,
): MetaAdSetPlanInput {
  if (!row) return defaultAdSetPlan(campaignLocationCode);

  const placements: MetaPlacementSpec =
    row.placementMode === "manual"
      ? {
          mode: "manual",
          publisherPlatforms: row.publisherPlatforms ?? undefined,
          facebookPositions: row.facebookPositions ?? undefined,
          instagramPositions: row.instagramPositions ?? undefined,
          messengerPositions: row.messengerPositions ?? undefined,
          audienceNetworkPositions: row.audienceNetworkPositions ?? undefined,
          devicePlatforms: row.devicePlatforms ?? undefined,
        }
      : advantagePlacements();

  return {
    locationCodes: row.locationCodes ?? [],
    ageMin: row.ageMin ?? DEFAULT_AGE_MIN,
    ageMax: row.ageMax ?? DEFAULT_AGE_MAX,
    genders: isGenderTarget(row.genders) ? row.genders : "all",
    placements,
    advantageAudience: row.advantageAudience === true,
    startTime: row.startTime ?? null,
    endTime: row.endTime ?? null,
  };
}

function isGenderTarget(value: unknown): value is MetaGenderTarget {
  return value === "all" || value === "male" || value === "female";
}
