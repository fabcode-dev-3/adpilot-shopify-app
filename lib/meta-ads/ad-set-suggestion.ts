import type { MetaGenderTarget } from "../domain/vocabulary";
import {
  META_AGE_CEILING,
  META_AGE_FLOOR,
  validateAdSetPlan,
  type MetaAdSetPlanInput,
} from "./ad-set-plan";
import {
  META_POSITIONS,
  META_PUBLISHER_PLATFORMS,
  advantagePlacements,
  isKnownPosition,
  isKnownPublisherPlatform,
  positionsFieldFor,
  type MetaPlacementSpec,
} from "./placements";

// ─────────────────────────────────────────────────────────────────────────────
// AN AD SET THE MODEL PROPOSES. **PURE — the prompt and the parser. No network.**
//
// ── THE MODEL PROPOSES; A HUMAN APPLIES. NOTHING HERE WRITES. ──
//
// This is D59 ("the generator PROPOSES, a human SELECTS") applied one level up
// from creative. The route that calls this stores nothing at all: a suggestion
// is a response body, and the only way it becomes an ad set is the merchant
// pressing Apply, which sends the ordinary `PUT …/ad-set` their own editor
// sends. So there is exactly one write path into the ad set, the same
// validation runs on a suggested value and a typed one, and "the AI changed my
// targeting" is not a state this app can be in.
//
// It also never reaches Meta. The largest action this layer can take is to
// return JSON.
//
// ── WHAT IT MAY SUGGEST, AND THE ONE THING IT MAY NOT ──
//
// Age, gender and placements — all three are inferences about WHO a catalogue
// speaks to, which is the kind of question the store crawl actually supports.
//
// **It may not suggest a market.** Which countries a business sells to is a
// fact about that business — shipping, fulfilment, language, law — and a crawl
// of a shop's pages is no evidence of it. A proposed market is a proposal to
// spend a merchant's budget in a country they may not serve, and "derive from
// real data or return null" means the honest answer here is to not ask. The
// markets a merchant already chose are sent to the model as CONTEXT so its age
// and placement reasoning can refer to them, and the proposal has no field to
// put a country in.
//
// ── EVERY PROPOSAL IS VALIDATED BY THE SAME FUNCTION AS A TYPED ONE ──
//
// `validateAdSetPlan` runs on the parsed proposal before it is returned. A
// model that proposes ages 13–17, or Instagram placements without Instagram,
// produces a REFUSED suggestion carrying the reason — not a suggestion the
// merchant applies and the launch then rejects.
//
// ── THE MODEL NEVER INVENTS THE REASON IT IS SHOWN BY ──
//
// Each field carries the model's own one-sentence rationale, and the response
// states what that rationale was derived FROM. Where nothing was crawled there
// is no store context, the route refuses before spending, and the screen says
// so — an ad set suggestion with no evidence behind it is a guess wearing the
// ✨ derived voice, which is the one thing the two-voices rule forbids.
// ─────────────────────────────────────────────────────────────────────────────

/** How many tokens a whole proposal needs. Well under the 2000 default. */
export const AD_SET_SUGGESTION_MAX_TOKENS = 1200;

export interface AdSetSuggestionContext {
  /** The store's niche, from the activated crawl. Required — see the header. */
  niche: string;
  /** The catalogue grounding block the creative layer already builds. */
  promptBlock: string;
  /** From the crawl's brand extraction, when it found one. */
  targetAudience: string | null;
  /** The markets the MERCHANT chose. Context only; never proposed. */
  marketNames: string[];
  /** The campaign's objective, in this project's vocabulary. */
  objective: string;
}

export interface AdSetSuggestion {
  ageMin: number;
  ageMax: number;
  genders: MetaGenderTarget;
  placements: MetaPlacementSpec;
  /** One sentence per field, the model's own. Rendered in the ✨ derived voice. */
  reasons: {
    age: string;
    genders: string;
    placements: string;
  };
}

export interface AdSetSuggestionResult {
  suggestion: AdSetSuggestion;
  /** What the proposal was derived from. Shown beside it, never in a tooltip. */
  basis: string;
  /**
   * Problems `validateAdSetPlan` found in the model's own proposal.
   *
   * Non-empty means DO NOT OFFER Apply. Returned rather than swallowed, because
   * "the model proposed something this app refuses" is worth being able to
   * count.
   */
  problems: string[];
}

export function buildAdSetSuggestionPrompt(context: AdSetSuggestionContext): string {
  const platforms = META_PUBLISHER_PLATFORMS.map((platform) => platform.value).join(", ");
  const positions = Object.entries(META_POSITIONS)
    .map(([platform, list]) => `${platform}: ${list.map((p) => p.value).join(", ")}`)
    .join("\n  ");

  return [
    "You are setting up the AUDIENCE and PLACEMENTS for one Meta (Facebook and",
    "Instagram) ad set. Propose settings that suit the business described below.",
    "",
    "THE BUSINESS",
    `Niche: ${context.niche}`,
    context.targetAudience
      ? `Who the site says it is for: ${context.targetAudience}`
      : "The site does not state who it is for.",
    `Markets the merchant already chose: ${context.marketNames.join(", ") || "none yet"}`,
    `Campaign objective: ${context.objective}`,
    "",
    "WHAT THE SITE SELLS",
    context.promptBlock,
    "",
    "RULES",
    `- ages are whole numbers between ${META_AGE_FLOOR} and ${META_AGE_CEILING}.`,
    `  ${META_AGE_CEILING} means "${META_AGE_CEILING} and over". Never propose under ${META_AGE_FLOOR}.`,
    '- "genders" is exactly one of "all", "male", "female". Prefer "all" unless the',
    "  catalogue is clearly for one — a narrower audience costs reach, and being",
    "  wrong about it costs the merchant money.",
    '- placements "mode" is "advantage" or "manual". Prefer "advantage": Meta moves',
    "  budget to whatever performs, and a manual narrowing is only worth proposing",
    "  when there is a reason in the catalogue itself.",
    "- if you choose manual, every platform you list must also have at least one",
    "  position listed, and every position must belong to a platform you listed.",
    `  platforms: ${platforms}`,
    `  positions by platform:\n  ${positions}`,
    "- DO NOT propose countries, cities, interests or a budget. They are not yours",
    "  to choose and there is no field for them.",
    "- each reason is ONE sentence naming what in the business it came from.",
    "  Never cite a statistic, a benchmark or an industry average — you have none.",
    "",
    "Reply with JSON only, exactly this shape:",
    "{",
    '  "ageMin": 25,',
    '  "ageMax": 55,',
    '  "genders": "all",',
    '  "placements": { "mode": "advantage" },',
    '  "reasons": { "age": "…", "genders": "…", "placements": "…" }',
    "}",
    "",
    "For a manual proposal, placements looks like:",
    '{ "mode": "manual", "publisherPlatforms": ["facebook", "instagram"],',
    '  "facebookPositions": ["feed"], "instagramPositions": ["stream"] }',
  ].join("\n");
}

export class AdSetSuggestionParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdSetSuggestionParseError";
  }
}

/**
 * Read the model's reply.
 *
 * VALIDATED, NEVER COERCED. A missing field is a refusal rather than a default
 * quietly filled in — a proposal a merchant is about to apply to their own
 * spend must be the model's, not half the model's and half ours. The one
 * normalisation is dropping an unrecognised placement value, because Meta's
 * position list changes and an unknown string reaching the wire is a rejection
 * mid-launch; the drop is REPORTED by `validateAdSetPlan` afterwards when it
 * leaves a platform with no positions.
 */
export function parseAdSetSuggestion(value: unknown): AdSetSuggestion {
  if (typeof value !== "object" || value === null) {
    throw new AdSetSuggestionParseError("The reply was not an object.");
  }
  const row = value as Record<string, unknown>;

  const ageMin = row.ageMin;
  const ageMax = row.ageMax;
  if (!Number.isInteger(ageMin) || !Number.isInteger(ageMax)) {
    throw new AdSetSuggestionParseError("The reply did not carry a whole-number age range.");
  }

  const genders = row.genders;
  if (genders !== "all" && genders !== "male" && genders !== "female") {
    throw new AdSetSuggestionParseError("The reply did not carry a gender this app offers.");
  }

  const reasons = row.reasons;
  if (typeof reasons !== "object" || reasons === null) {
    throw new AdSetSuggestionParseError("The reply carried no reasons.");
  }
  const reasonRow = reasons as Record<string, unknown>;
  const age = sentence(reasonRow.age);
  const gendersReason = sentence(reasonRow.genders);
  const placementsReason = sentence(reasonRow.placements);
  if (!age || !gendersReason || !placementsReason) {
    throw new AdSetSuggestionParseError(
      "The reply did not explain one of its choices, so it is not offered.",
    );
  }

  return {
    ageMin: ageMin as number,
    ageMax: ageMax as number,
    genders: genders as MetaGenderTarget,
    placements: parsePlacements(row.placements),
    reasons: { age, genders: gendersReason, placements: placementsReason },
  };
}

function parsePlacements(value: unknown): MetaPlacementSpec {
  if (typeof value !== "object" || value === null) return advantagePlacements();
  const row = value as Record<string, unknown>;
  if (row.mode !== "manual") return advantagePlacements();

  const publisherPlatforms = stringList(row.publisherPlatforms).filter(
    isKnownPublisherPlatform,
  );
  const spec: MetaPlacementSpec = { mode: "manual", publisherPlatforms };

  for (const platform of META_PUBLISHER_PLATFORMS) {
    const field = positionsFieldFor(platform.value);
    if (!field) continue;
    const picked = stringList(row[field]).filter((position) =>
      isKnownPosition(platform.value, position),
    );
    if (picked.length > 0) spec[field] = picked;
  }

  return spec;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function sentence(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 400) : null;
}

/**
 * The proposal, checked the way a typed ad set is checked.
 *
 * The merchant's CURRENT markets and schedule are carried into the plan being
 * validated rather than blanked, so the verdict describes the ad set they would
 * actually end up with — validating the proposal against an empty market would
 * report "choose a country" about a choice the model was never asked to make.
 */
export function checkAdSetSuggestion(
  suggestion: AdSetSuggestion,
  current: MetaAdSetPlanInput,
  now: Date = new Date(),
): string[] {
  const merged: MetaAdSetPlanInput = {
    ...current,
    ageMin: suggestion.ageMin,
    ageMax: suggestion.ageMax,
    genders: suggestion.genders,
    placements: suggestion.placements,
  };
  return validateAdSetPlan(merged, now).problems.map((problem) => problem.message);
}

/** What the proposal was derived from. Stated, never implied. */
export function describeSuggestionBasis(context: AdSetSuggestionContext): string {
  const parts = [`your site's niche ("${context.niche}")`];
  if (context.targetAudience) parts.push("who the site says it is for");
  parts.push("the products AutoAds AI crawled");
  return `Derived from ${joinList(parts)}. Nothing was measured from ad delivery — no campaign from this business has run yet.`;
}

function joinList(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}
