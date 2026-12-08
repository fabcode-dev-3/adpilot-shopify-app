import type { CampaignObjective } from "../domain/vocabulary";
import { metaObjectiveMapping, metaObjectiveAvailability } from "./objectives";
import { checkDailyBudget } from "./budget";
import { countryCodeForGeoTarget, requireGeoTarget } from "../google-ads/geo";
import {
  adSetPlanFromRow,
  buildAdSetSchedule,
  buildAdSetTargeting,
  validateAdSetPlan,
  type MetaAdSetPlanInput,
  type StoredAdSetPlanRow,
} from "./ad-set-plan";
import { describePlacements } from "./placements";
import {
  validateCreative,
  buildObjectStorySpec,
  buildCarouselObjectStorySpec,
  type CarouselCardInput,
  describeCreativeProblem,
  charLength,
  collapseWhitespace,
  type CreativeInput,
  type CreativeWarning,
} from "./ad-creative";

// ─────────────────────────────────────────────────────────────────────────────
// THE META LAUNCH PLAN, BUILT AS DATA. **PURE — no network, no credential.**
//
// The Meta counterpart of `lib/google-ads/campaign-plan.ts`, and the shape is
// deliberately different in exactly one way that matters.
//
// ── GOOGLE GETS ONE ATOMIC BATCH. META GETS AN ORDERED LIST OF STEPS. ──
//
// Google's plan is a single `mutateOperations` body with `partialFailure: false`
// — temp resource names let budget → campaign → criterion → ad group → keywords
// → ad be created in one call, and either all of them exist afterwards or none
// do (D36).
//
// **Meta has no equivalent.** Campaign, ad set, ad creative and ad are four
// separate `POST`s, each depending on the real id the previous one returned.
// There is no transaction and no temp-name mechanism, so partial success is not
// an edge case — it is the normal failure mode. Pretending otherwise is how the
// reference project ended up with orphaned objects.
//
// So this builder returns a SEQUENCE of step descriptors, each carrying the
// Graph path, the parameters, and the deterministic name the reconcile will
// look it up by. `lib/meta-ads/launch.ts` executes them one at a time,
// checkpointing each confirmed id to the database before starting the next.
//
// ── EVERY STEP IS FINDABLE BY NAME, AND THAT IS LOAD-BEARING ──
//
// Because a launch can stop between any two steps, the reconcile must be able
// to ask Meta "does step N already exist?" at EVERY step, not just once at the
// start. That only works if every name is deterministic per pipeline — a
// timestamped name would make a half-built campaign unfindable and turn the
// normal failure mode into a guaranteed duplicate.
//
// ── WHAT THIS FUNCTION REFUSES TO DO ──
//
// It never defaults a geo target, never guesses a currency exponent, never
// invents creative text, and never silently truncates. It returns `problems`
// and the caller refuses. A plan with problems is not sendable and says so.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Broad by default. Meta requires an age range; these are its own defaults.
 *
 * STILL EXPORTED, and no longer the only answer. Step 6e (the ad set) makes
 * these the DEFAULTS a merchant may change — `defaultAdSetPlan` seeds from them
 * and `adSetPlanFromRow` falls back to them for a campaign whose ad set has
 * never been opened, so a build made before that step launches with exactly the
 * targeting it would have launched with before.
 */
export const DEFAULT_AGE_MIN = 18;
export const DEFAULT_AGE_MAX = 65;

export type MetaStepKind = "campaign" | "ad_set" | "ad_creative" | "ad";

export interface MetaPlanStep {
  kind: MetaStepKind;
  /** The Graph edge, relative to the ad account. */
  edge: string;
  /** The deterministic name the reconcile looks this step up by. */
  name: string;
  /**
   * The create parameters, minus anything that depends on an id an earlier
   * step returns — those are injected by the executor, which is the only
   * place a real Meta id exists.
   */
  params: Record<string, unknown>;
}

export type MetaPlanProblem =
  | { kind: "objective_unavailable"; message: string }
  | { kind: "bad_budget"; message: string }
  | { kind: "no_geo_target"; message: string }
  | { kind: "unknown_country"; message: string }
  | { kind: "creative"; message: string }
  | { kind: "no_page"; message: string }
  /** Step 6e: an ad set problem that is not about geo — age, placements, dates. */
  | { kind: "ad_set"; message: string }
  /** A carousel card that cannot be sent — no link, no image, or no headline. */
  | { kind: "carousel_card_invalid"; message: string; field?: "link" | "headline" | "image" }
  /** The single-image ad's approved picture cannot be sent. */
  | { kind: "image_invalid"; message: string };

export interface MetaLaunchPlan {
  steps: MetaPlanStep[];
  /** Non-empty means DO NOT SEND. Steps are still returned for diagnostics. */
  problems: MetaPlanProblem[];
  /** Never blocks a launch — about how the ad renders. */
  warnings: CreativeWarning[];
  summary: {
    campaignName: string;
    adSetName: string;
    adName: string;
    objective: string;
    optimizationGoal: string;
    billingEvent: string;
    budgetDailyMinorUnits: number | null;
    currencyCode: string | null;
    countryCode: string | null;
    /** The chosen market's Google geo id, carried so the record can store it. */
    locationCode: number | null;
    ageMin: number;
    ageMax: number;
    pageId: string | null;
    /** The Pixel a Sales ad set optimises against; null for every other objective. */
    pixelId: string | null;
    /** Every country the ad set targets, not only the campaign's own market. */
    countryCodes: string[];
    /** `all` | `male` | `female`, as the merchant chose it. */
    genders: string;
    advantageAudience: boolean;
    placements: string;
    startTime: string | null;
    endTime: string | null;
  };
}

export interface MetaLaunchPlanInput {
  /** `act_<id>`. Configuration, not a secret. */
  adAccountId: string;
  pageId: string | null;
  currencyCode: string | null;
  metaPipelineId: string;
  pipelineName: string;
  /** How many earlier campaigns of this build were deleted and replaced. Default 0. */
  relaunchCount?: number;
  objective: CampaignObjective;
  budgetDailyMicros: number;
  locationCode: number | null | undefined;
  creative: CreativeInput;
  /**
   * The merchant's ad set, if one has been saved (Step 6e).
   *
   * ABSENT IS NOT EMPTY. A campaign whose ad set has never been opened falls
   * back to `defaultAdSetPlan` seeded from `locationCode`, which reproduces
   * Step 6c's fixed shape exactly — so adding this field cannot change what an
   * existing build sends.
   */
  adSet?: StoredAdSetPlanRow | null;
  /**
   * THE CAROUSEL'S CARDS, RESOLVED — link, words and an uploaded `image_hash`
   * per card, in the order Meta shows them.
   *
   * ABSENT OR EMPTY IS A SINGLE-IMAGE AD, which is every build made before the
   * carousel existed, so this cannot change what one of those sends. When it is
   * present the creative is built from `child_attachments` instead — a
   * multi-product ad sent through the single-image shape would be a valid
   * request for the wrong ad.
   */
  carouselCards?: readonly CarouselCardInput[] | null;
  /**
   * The workspace's SELECTED, verified Meta Pixel (`selectedMetaPixel`).
   * Read ONLY for Sales, which cannot launch without one; absent for every
   * Traffic launch, so this field cannot change what one of those sends.
   */
  pixelId?: string | null;
}

export function buildMetaLaunchPlan(input: MetaLaunchPlanInput): MetaLaunchPlan {
  const problems: MetaPlanProblem[] = [];
  const mapping = metaObjectiveMapping(input.objective);
  const carouselCards = input.carouselCards ?? [];

  // ── A CAROUSEL'S CARDS MUST BE WHOLE ────────────────────────────────────
  //
  // Each card needs a link and an uploaded image, and a card missing either
  // cannot be sent: Meta would either refuse the creative or show a card that
  // goes nowhere. Refused HERE, before anything is created, and named per card
  // so one pass fixes it.
  carouselCards.forEach((card, index) => {
    if (!card.link || card.link.trim().length === 0) {
      problems.push({
        kind: "carousel_card_invalid",
        message: `Card ${index + 1} has no product link, so it cannot be sent.`,
      });
    }
    if (!card.imageHash || card.imageHash.trim().length === 0) {
      problems.push({
        kind: "carousel_card_invalid",
        message: `Card ${index + 1} has no uploaded image, so it cannot be sent.`,
      });
    }
    if (!card.name || card.name.trim().length === 0) {
      problems.push({
        kind: "carousel_card_invalid",
        message: `Card ${index + 1} has no headline, so it cannot be sent.`,
      });
    }
  });

  // ── the objective gate: OUR capability, not the account's ───────────────
  const objectiveVerdict = metaObjectiveAvailability(input.objective, { pixelId: input.pixelId ?? null });
  if (!objectiveVerdict.available) {
    problems.push({
      kind: "objective_unavailable",
      message: objectiveVerdict.reason ?? "This objective is not available on Meta.",
    });
  }

  // ── the Page. A Meta ad cannot exist without one. ───────────────────────
  if (!input.pageId) {
    problems.push({
      kind: "no_page",
      message:
        "This workspace has no Facebook Page selected. A Meta ad runs from a Page — " +
        "choose one before launching.",
    });
  }

  // ── THE AD SET (Step 6e) ────────────────────────────────────────────────
  //
  // Resolved BEFORE the geo check, because the ad set is what owns the markets
  // now. A campaign whose ad set has never been opened falls back to
  // `defaultAdSetPlan` seeded from the campaign's own `locationCode`, which is
  // Step 6c's fixed shape exactly — so this is not a behaviour change for any
  // build made before the ad set existed.
  //
  // `validateAdSetPlan` is the SAME function the ad set screen and the PUT
  // route call, so the sentence a merchant reads on that screen and the reason
  // a launch refuses are one string. Its problems are mapped onto this plan's
  // own kinds rather than added as new ones: `launch.ts` classifies a plan
  // problem by kind, and a kind it has never seen would be classified as
  // nothing.
  const adSetPlan: MetaAdSetPlanInput = adSetPlanFromRow(input.adSet, input.locationCode);
  const adSetVerdict = validateAdSetPlan(adSetPlan);
  const countryCodes = adSetVerdict.countryCodes;

  // ── the geo target: refused, never defaulted ────────────────────────────
  //
  // Unchanged in spirit and in message. `requireGeoTarget` still guards the
  // campaign's own market so a build with neither an ad set nor a market fails
  // with the sentence it always did.
  let countryCode: string | null = countryCodes[0] ?? null;
  for (const problem of adSetVerdict.problems) {
    if (problem.kind === "no_location") {
      try {
        requireGeoTarget(input.locationCode, "Meta");
        problems.push({ kind: "no_geo_target", message: problem.message });
      } catch (err) {
        problems.push({
          kind: "no_geo_target",
          message: err instanceof Error ? err.message : "No target market was chosen.",
        });
      }
    } else if (
      problem.kind === "unknown_location" ||
      problem.kind === "unmappable_location"
    ) {
      problems.push({
        kind: "unknown_country",
        message:
          "This app cannot map the chosen target market to a country Meta recognises, so " +
          "it will not guess one. Pick a market from the list.",
      });
    } else {
      problems.push({ kind: "ad_set", message: problem.message });
    }
  }
  // A market that resolves but is not in `GEO_TARGET_OPTIONS` never reaches
  // `countryCodes`, so `countryCodeForGeoTarget` is still the one mapper.
  if (countryCode === null && typeof input.locationCode === "number") {
    countryCode = countryCodeForGeoTarget(input.locationCode);
  }

  // ── the budget, converted with the ACCOUNT'S currency exponent ──────────
  const budget = checkDailyBudget(input.budgetDailyMicros, input.currencyCode);
  if (!budget.ok) {
    problems.push({ kind: "bad_budget", message: budget.reason ?? "The daily budget is invalid." });
  }

  // ── the creative ────────────────────────────────────────────────────────
  const creativeCheck = validateCreative(input.creative);
  for (const problem of creativeCheck.problems) {
    problems.push({ kind: "creative", message: describeCreativeProblem(problem) });
  }

  const campaignName = defaultMetaCampaignName(input.metaPipelineId, input.pipelineName, input.relaunchCount ?? 0);
  const adSetName = defaultMetaAdSetName(input.metaPipelineId);
  const adName = defaultMetaAdName(input.metaPipelineId);
  const creativeName = defaultMetaCreativeName(input.metaPipelineId);

  const steps: MetaPlanStep[] = [
    // 1. THE CAMPAIGN — the objective container. Created PAUSED.
    //
    // NO BUDGET HERE. Meta rejects a budget set at BOTH campaign and ad-set
    // level, and this project sets it on the ad set (one ad set per campaign),
    // so sending it here would fail the create. `is_adset_budget_sharing_enabled:
    // false` is required by Meta whenever the campaign carries no budget of its
    // own — omitting it is a rejection, which the reference project records.
    {
      kind: "campaign",
      edge: "campaigns",
      name: campaignName,
      params: {
        name: campaignName,
        objective: mapping.objective,
        status: "PAUSED",
        // Required by the API. Empty = no housing/employment/credit/social-issue
        // category, which is correct for this product and must still be sent.
        special_ad_categories: [],
        is_adset_budget_sharing_enabled: false,
      },
    },

    // 2. THE AD SET — budget, optimisation, targeting and schedule. PAUSED.
    //
    // `campaign_id` is injected by the executor from the real id step 1
    // returned. `promoted_object` is sent ONLY for Sales, and only past the
    // gate above — which refuses Sales without a selected Pixel. It names the
    // Pixel and the PURCHASE event (the shape the single-tenant reference sent
    // live). Leads still needs a lead form this project cannot name, and is
    // refused above; Traffic never sends one.
    //
    // `billing_event` and `optimization_goal` still come from the OBJECTIVE and
    // are not the ad set's to choose (D47, one level down) — see
    // `describeDelivery`, which is what the screen renders that refusal from.
    //
    // The schedule keys are spread, not set: an absent start means "begin when
    // it goes active", which is what Meta does with the key missing, so sending
    // a computed `now` would make a draft launched an hour later start late.
    {
      kind: "ad_set",
      edge: "adsets",
      name: adSetName,
      params: {
        name: adSetName,
        daily_budget: budget.minorUnits,
        billing_event: mapping.billingEvent,
        optimization_goal: mapping.optimizationGoal,
        ...(input.objective === "sales" && input.pixelId
          ? { promoted_object: { pixel_id: input.pixelId, custom_event_type: "PURCHASE" } }
          : {}),
        bid_strategy: "LOWEST_COST_WITHOUT_CAP",
        status: "PAUSED",
        targeting: buildAdSetTargeting(adSetPlan, countryCodes),
        ...buildAdSetSchedule(adSetPlan),
      },
    },

    // 3. THE AD CREATIVE — a separate Meta object, referenced by the ad.
    {
      kind: "ad_creative",
      edge: "adcreatives",
      name: creativeName,
      params: {
        name: creativeName,
        // THE FORMAT DECIDES THE SHAPE. Cards present → a carousel creative
        // with `child_attachments`; otherwise the single-image spec, unchanged.
        object_story_spec: input.pageId
          ? carouselCards.length > 0
            ? buildCarouselObjectStorySpec({
                pageId: input.pageId,
                primaryText: input.creative.primaryText,
                callToAction: input.creative.callToAction,
                cards: carouselCards,
              })
            : buildObjectStorySpec({ pageId: input.pageId, creative: input.creative })
          : undefined,
      },
    },

    // 4. THE AD. `adset_id` and `creative.creative_id` are injected by the
    //    executor from the real ids steps 2 and 3 returned.
    {
      kind: "ad",
      edge: "ads",
      name: adName,
      params: { name: adName, status: "PAUSED" },
    },
  ];

  return {
    steps,
    problems,
    warnings: creativeCheck.warnings,
    summary: {
      campaignName,
      adSetName,
      adName,
      objective: mapping.objective,
      optimizationGoal: mapping.optimizationGoal,
      billingEvent: mapping.billingEvent,
      budgetDailyMinorUnits: budget.minorUnits,
      currencyCode: input.currencyCode ?? null,
      countryCode,
      locationCode: typeof input.locationCode === "number" ? input.locationCode : null,
      ageMin: adSetPlan.ageMin,
      ageMax: adSetPlan.ageMax,
      pageId: input.pageId,
      pixelId: input.objective === "sales" ? (input.pixelId ?? null) : null,
      countryCodes,
      genders: adSetPlan.genders,
      advantageAudience: adSetPlan.advantageAudience,
      placements: describePlacements(adSetPlan.placements),
      startTime: adSetPlan.startTime ? adSetPlan.startTime.toISOString() : null,
      endTime: adSetPlan.endTime ? adSetPlan.endTime.toISOString() : null,
    },
  };
}

export function isSendableMetaPlan(plan: MetaLaunchPlan): boolean {
  return plan.problems.length === 0;
}

/**
 * Deterministic names, and the determinism is what makes a resumable launch
 * possible at all.
 *
 * A timestamped name would make every attempt unfindable — and because Meta's
 * launch is four separate calls, an unfindable half-built campaign is not a
 * rare edge case but the ordinary consequence of one failed request. Truncated
 * because Meta caps object names.
 */
// THE CAMPAIGN NAME IS THE MERCHANT'S OWN NAME, exactly. It is what they read in
// Ads Manager, so no internal id is appended to it; the pipeline is identified
// by our own checkpoint row (`meta_campaigns.metaCampaignId`), which a resume
// adopts before any name lookup. The ad set, ad and creative keep their
// id-bearing names — a merchant never names those.
export function defaultMetaCampaignName(
  _metaPipelineId: string,
  label?: string,
  relaunchCount = 0,
): string {
  const base = label?.trim() || "Meta campaign";
  // A relaunch is a NEW campaign. Its name carries the attempt, so a lookup by
  // name can never find (and adopt) the one that was deleted. The suffix is
  // reserved out of the 200-character budget BEFORE truncating, so a long label
  // cannot push the distinguishing part off the end.
  const suffix = relaunchCount > 0 ? ` (relaunch ${relaunchCount})` : "";
  return base.slice(0, 200 - suffix.length) + suffix;
}

export function defaultMetaAdSetName(metaPipelineId: string): string {
  return `Ad set [meta ${metaPipelineId}]`.slice(0, 200);
}

export function defaultMetaAdName(metaPipelineId: string): string {
  return `Ad [meta ${metaPipelineId}]`.slice(0, 200);
}

export function defaultMetaCreativeName(metaPipelineId: string): string {
  return `Creative [meta ${metaPipelineId}]`.slice(0, 200);
}

/** Counts for the checkpoint record. The text itself stays on the pipeline. */
export function creativeCounts(creative: CreativeInput): {
  primaryTextChars: number;
  headlineChars: number;
} {
  return {
    primaryTextChars: charLength(collapseWhitespace(creative.primaryText)),
    headlineChars: charLength(collapseWhitespace(creative.headline)),
  };
}
