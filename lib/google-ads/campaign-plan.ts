import type {
  AppStore,
  CampaignObjective,
  CampaignType,
  KeywordMatchType,
} from "../domain/vocabulary";
import { biddingStrategyFor, objectiveTypeMismatch } from "./objectives";
import { APP_BIDDING_GOAL, appIdProblem, googleAppStore, validateAppAd } from "./app-campaign";
import { localAssetGroupOperations, validateLocalAssets, type LocalAssets } from "./local-campaign";
import { validateYoutubeAssets, youtubeOperations, type YoutubeAssets } from "./youtube-campaign";
import { geoTargetResourceName, requireGeoTarget } from "./geo";
import { languageResourceName, normalizeLanguages } from "./languages";
import { googleMatchType, type NormalizedKeyword } from "../keywords/match-types";
import { googleNegativeMatchType } from "../keywords/negatives";
import {
  listingCriterionCount,
  listingGroupOperations,
  validatePartition,
  type ListingPartition,
} from "./listing-groups";
import {
  validateRsaAssets,
  describeProblem as describeRsaProblem,
  type AssetProblem as RsaAssetProblem,
} from "../copy/rsa";
import {
  assetPayload,
  validateAssets,
  describeAssetProblem,
  type Asset,
  type AssetProblem,
} from "../copy/ad-assets";

// ─────────────────────────────────────────────────────────────────────────────
// THE MUTATE BATCH, BUILT AS DATA. **PURE — no network, no credential, no clock.**
//
// This is where a Pipeline becomes a Google Ads campaign, and it is a pure
// function returning a JSON body on purpose: the whole launch is then testable
// without Redis, without Mongo, without a credential and without Google. The
// executor (`lib/google-ads/launch.ts`) does nothing but send what this returns.
//
// ── ONE ATOMIC BATCH, AND WHY THAT IS A REAL IMPROVEMENT ON THE REFERENCE ──
//
// `google-adsPilot` creates the budget, then the campaign, then the criterion,
// then the ad group, then the keywords, then the ad — six sequential calls, and
// more again for a second ad group. Its changelog is largely a record of what
// that costs: an orphaned budget left by a failed launch; an ad-group name
// collision on retry ("AdGroup with the same name already exists"); a second RSA
// created on retry that would then rotate against the first; a checkpoint
// written after campaign creation specifically so a retry would not recreate it.
//
// Google's REST API offers `googleAds:mutate` with `mutateOperations`, which is
// ATOMIC when `partialFailure` is false: temp resource names (negative ids) let
// dependent resources be created in one call, and either all of them exist
// afterwards or none of them do. That deletes most of the class of bug above —
// there is no partial state to reconcile, so a retry starts clean.
//
// It does NOT delete all of it. One failure mode survives and is handled
// elsewhere: the batch SUCCEEDS at Google and our own write fails (a crash, a
// database blip). Then Google has a campaign we have no record of, and a naive
// retry would create a second one spending the same merchant's money in
// parallel. That is what the reconcile-by-name read in `launch.ts` is for, and
// why `defaultCampaignName` embeds the pipeline id rather than a timestamp.
//
// ── VALIDATE-ONLY IS THE SAME BODY ──
//
// The same batch, sent with `validateOnly: true`, is a real Google validation
// that creates nothing and costs no money. So the pre-launch check is not our
// guess about what Google will accept — it is Google's answer. `buildLaunchPlan`
// is called once and the body used twice.
//
// ── TEMP IDS ARE ALLOCATED, NOT HARDCODED ──
//
// Step 5 could use three fixed negative ids because it built exactly one ad
// group. A plan with several ad groups, several listing trees and a set of
// assets needs a counter, and a REUSED temp id is rejected for the whole batch —
// so `nextTempId` is the single allocator and nothing computes an id another way.
//
// ── WHAT THIS FUNCTION REFUSES TO DO ──
//
// It never defaults a geo target (see `geo.ts` for the campaign-serving-in-the-
// wrong-country bug that rule comes from), never invents an asset to reach a
// minimum, and never truncates merchant-approved copy. It returns `problems` and
// the caller refuses. A plan with problems is not sendable and says so.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The temp-id allocator.
 *
 * Negative by Google's convention, counting DOWN from -1 so the first few ids
 * match what Step 5 produced and a fixture written then still reads naturally.
 * One instance per plan; nothing else may mint an id.
 */
function createTempIds(customerId: string) {
  let next = -1;
  return {
    take(resource: string): string {
      const id = next;
      next -= 1;
      return `customers/${customerId}/${resource}/${id}`;
    },
  };
}

export interface PlanKeyword extends NormalizedKeyword {
  /** Which planned ad group this keyword belongs in. */
  adGroupName: string;
}

export interface PlanNegative {
  text: string;
  matchType: KeywordMatchType;
  /** Null means campaign level — every ad group. */
  adGroupName: string | null;
}

export interface PlanAdGroup {
  name: string;
  /** Falls back to the campaign's own `finalUrl` when null. */
  finalUrl: string | null;
  /** Search only. Empty on a Shopping ad group, which has no keywords. */
  keywords: PlanKeyword[];
  /** Search only. The RSA for this group. */
  headlines: string[];
  descriptions: string[];
  /** Shopping only. Null means a flat "all products" root. */
  listingPartition?: ListingPartition | null;
  /** Manual CPC in micros, when the strategy takes one. */
  cpcBidMicros?: number | null;
}

export interface LaunchPlanInput {
  /** The account the mutate is addressed to. Configuration, not a secret. */
  customerId: string;
  pipelineId: string;
  campaignType: CampaignType;
  objective: CampaignObjective;
  campaignName: string;
  budgetName: string;
  budgetDailyMicros: number;

  /** The primary geo target. REQUIRED and never defaulted. */
  locationCode: number | null | undefined;
  /** Extra geo targets, each sent as its own criterion. */
  additionalLocationCodes?: readonly number[];
  /** Google `language_constant` ids. EMPTY MEANS ALL LANGUAGES — a real setting. */
  languageCodes?: readonly number[];

  adGroups: readonly PlanAdGroup[];
  negatives?: readonly PlanNegative[];
  /** Campaign-level extensions. Only APPROVED ones should reach here. */
  assets?: readonly Asset[];

  /** Validated by `assertPublicHttpUrl` before it reached here. */
  finalUrl: string;

  /** Merchant Center account id. REQUIRED for Shopping and Performance Max. */
  merchantCenterId?: string | null;
  /** The feed label to scope a Shopping campaign to, when the account uses them. */
  feedLabel?: string | null;

  /** `YYYY-MM-DD` in the account's timezone, when the merchant set a schedule. */
  startDate?: string | null;
  endDate?: string | null;
  /** Google defaults search partners ON; this is stated rather than inherited. */
  targetSearchNetwork?: boolean;
  /** A manual CPC ceiling in micros. Refused under a strategy that rejects one. */
  bidCapMicros?: number | null;

  /** Performance Max: the business name shown on generated formats. */
  businessName?: string | null;

  /** App campaigns: the store the app is in, and its id there. */
  appStore?: AppStore | null;
  appId?: string | null;

  /** Local store visits (Performance Max): the asset group's text and images. */
  local?: LocalAssets | null;

  /** YouTube (Demand Gen, YouTube only): the video, logo and text. */
  youtube?: YoutubeAssets | null;
}

export type PlanProblem =
  | { kind: "rsa_asset"; adGroupName: string; problem: RsaAssetProblem; message: string }
  | { kind: "extension_asset"; problem: AssetProblem; message: string }
  | { kind: "no_ad_groups"; message: string }
  | { kind: "no_keywords"; adGroupName: string; message: string }
  | { kind: "too_many_keywords"; count: number; max: number; message: string }
  | { kind: "too_many_operations"; count: number; max: number; message: string }
  | { kind: "duplicate_ad_group"; name: string; message: string }
  | { kind: "no_geo_target"; message: string }
  | { kind: "bad_budget"; message: string }
  | { kind: "bad_bid_cap"; message: string }
  | { kind: "bad_language"; count: number; message: string }
  | { kind: "no_merchant_center"; message: string }
  | { kind: "no_feed_label"; message: string }
  | { kind: "listing_group"; adGroupName: string; message: string }
  | { kind: "self_blocking_negative"; text: string; message: string }
  | { kind: "bad_schedule"; message: string }
  | { kind: "objective_mismatch"; message: string }
  | { kind: "app_setting"; message: string }
  | { kind: "app_ad"; adGroupName: string; message: string }
  | { kind: "not_for_app"; message: string }
  | { kind: "local_asset"; message: string }
  | { kind: "not_for_local"; message: string }
  | { kind: "youtube_asset"; message: string }
  | { kind: "not_for_youtube"; message: string };

export interface PlanSummary {
  campaignType: CampaignType;
  campaignName: string;
  biddingStrategy: string;
  budgetDailyMicros: number;
  locationCodes: number[];
  languageCodes: number[];
  adGroups: { name: string; keywordCount: number; headlineCount: number; descriptionCount: number }[];
  keywordCount: number;
  negativeCount: number;
  assetCount: number;
  /** Operations in the batch — what the metering counts. See D37. */
  operationCount: number;
  merchantCenterId: string | null;
}

export interface LaunchPlan {
  /** The `googleAds:mutate` request body, ready to send or to validate. */
  body: MutateRequestBody;
  /** Non-empty means DO NOT SEND. `body` is still returned for diagnostics. */
  problems: PlanProblem[];
  /** What the batch will create, for the change log and the merchant summary. */
  summary: PlanSummary;
}

export interface MutateRequestBody {
  mutateOperations: Record<string, unknown>[];
  /**
   * FALSE, WHICH IS WHAT MAKES THE BATCH ATOMIC. `true` would apply whatever
   * operations succeeded and report the rest — leaving exactly the partial state
   * (a budget with no campaign, a campaign with no ad) that this design exists
   * to prevent.
   */
  partialFailure: false;
  validateOnly: boolean;
  /** Ids only. `MUTABLE_RESOURCE` would return whole objects we must not store. */
  responseContentType: "RESOURCE_NAME_ONLY";
}

/**
 * Google's own cap is 20,000 criteria per campaign; this is far lower on
 * purpose. A launch of thousands of keywords in one atomic batch is a request
 * that times out and takes the whole campaign with it, and a Search ad group
 * with 2,000 keywords is not a campaign structure anybody should ship.
 */
export const MAX_KEYWORDS_PER_LAUNCH = 500;

/**
 * Operations in one atomic batch.
 *
 * Google's documented ceiling is 10,000 per request. This is lower because the
 * batch is atomic: a request at the ceiling is one that takes long enough to
 * risk a timeout, and a timeout on an atomic batch is the worst outcome
 * available — we do not know whether it landed, and the reconcile read is then
 * the only thing standing between a retry and a double-spend.
 */
export const MAX_OPERATIONS_PER_BATCH = 2_000;

/** A budget under this is below Google's own minimum billable amount. */
export const MIN_BUDGET_MICROS = 1_000_000 / 100; // 0.01 of the account currency

export function buildLaunchPlan(input: LaunchPlanInput): LaunchPlan {
  const problems: PlanProblem[] = [];
  const temp = createTempIds(input.customerId);

  // ── the geo targets: refused, never defaulted ───────────────────────────
  let primaryLocation: number | null = null;
  try {
    primaryLocation = requireGeoTarget(input.locationCode, input.campaignType);
  } catch (err) {
    problems.push({
      kind: "no_geo_target",
      message: err instanceof Error ? err.message : "No target market was chosen.",
    });
  }
  const locationCodes =
    primaryLocation === null
      ? []
      : [
          primaryLocation,
          ...(input.additionalLocationCodes ?? []).filter(
            (code) => Number.isInteger(code) && code !== primaryLocation,
          ),
        ];

  // ── the languages: defaulted to none (all languages), never invented ────
  const languages = normalizeLanguages(input.languageCodes);
  if (languages.dropped > 0) {
    problems.push({
      kind: "bad_language",
      count: languages.dropped,
      message:
        `${languages.dropped} of the chosen languages are not ones this app can name, so the ` +
        "campaign would target a language nobody could confirm in a review. Choose them from " +
        "the picker, or clear the field to target all languages.",
    });
  }

  // ── the budget ──────────────────────────────────────────────────────────
  if (!Number.isInteger(input.budgetDailyMicros) || input.budgetDailyMicros < MIN_BUDGET_MICROS) {
    problems.push({
      kind: "bad_budget",
      message:
        "The daily budget must be a whole number of micros at or above Google's minimum. " +
        "A budget is not defaulted — an unset budget would spend at whatever we guessed.",
    });
  }

  const biddingStrategy = biddingStrategyFor(input.objective, input.campaignType);

  // ── the bid cap: refused rather than dropped ────────────────────────────
  //
  // `MAXIMIZE_CONVERSIONS` rejects a manual CPC ceiling outright. Sending it
  // anyway fails the batch; DROPPING it silently is worse, because the merchant
  // set a ceiling and would believe it was in force while Google bid without one.
  if (
    typeof input.bidCapMicros === "number" &&
    input.bidCapMicros > 0 &&
    biddingStrategy === "MAXIMIZE_CONVERSIONS"
  ) {
    problems.push({
      kind: "bad_bid_cap",
      message:
        "A maximum cost-per-click cannot be set on a campaign bidding for conversions — " +
        "Google decides each bid against the conversion goal, and it rejects a ceiling. " +
        (input.campaignType === "pmax"
          ? "Performance Max always bids for conversions, so remove the cap in this campaign's settings."
          : "Remove the cap, or switch the objective to website traffic."),
    });
  }

  // ── the schedule ────────────────────────────────────────────────────────
  const dateProblem = scheduleProblem(input.startDate, input.endDate);
  if (dateProblem) problems.push({ kind: "bad_schedule", message: dateProblem });

  // ── Shopping needs to know WHICH feed inside the Merchant Center account ──
  //
  // Google's Shopping setting takes the account id AND a feed label (or sales country);
  // without one it refuses the campaign as REQUIRED. The label is NOT defaulted to the
  // country code (see `shoppingPayload`), so the plan names the gap instead of sending
  // a request Google can only refuse.
  if (input.campaignType === "shopping" && !input.feedLabel?.trim()) {
    problems.push({
      kind: "no_feed_label",
      message:
        "A Shopping campaign needs the feed label of the products it should show (usually your " +
        "country code, like IN, or the label set on your feed in Merchant Center). Add it in the " +
        "campaign's Edit settings, under Product feed label. Nothing was created.",
    });
  }

  // ── the objective must be one this campaign type can carry ──────────────
  const mismatch = objectiveTypeMismatch(input.campaignType, input.objective);
  if (mismatch) problems.push({ kind: "objective_mismatch", message: mismatch });

  // ── App campaigns: the app, and the parts an App campaign does not take ──
  const isApp = input.campaignType === "app";
  if (isApp) {
    if (!input.appStore || !input.appId) {
      problems.push({
        kind: "app_setting",
        message: "This App campaign has no app chosen. Add the app's store and ID, then launch.",
      });
    } else {
      const appProblem = appIdProblem(input.appStore, input.appId);
      if (appProblem) problems.push({ kind: "app_setting", message: appProblem });
    }
    if (input.adGroups.length > 1) {
      problems.push({
        kind: "not_for_app",
        message: "AutoAds AI builds an App campaign with one ad group; this plan has more.",
      });
    }
    // Refused rather than dropped: a merchant who added negatives or approved
    // extensions would believe they were in force.
    if ((input.negatives ?? []).length > 0) {
      problems.push({
        kind: "not_for_app",
        message:
          "App campaigns do not use negative keywords the way Search does, and AutoAds AI does not " +
          "send them. Remove this campaign's negative keywords, then launch.",
      });
    }
    if ((input.assets ?? []).length > 0) {
      problems.push({
        kind: "not_for_app",
        message:
          "Sitelinks, callouts and snippets are Search extensions and an App campaign does not " +
          "take them. Unapprove them for this campaign, then launch.",
      });
    }
  }

  // ── Local store visits: one Performance Max asset group, no ad groups ────
  const isLocal = input.campaignType === "local";
  if (isLocal) {
    if (!input.local) {
      problems.push({ kind: "local_asset", message: "This campaign has no Performance Max assets yet." });
    } else {
      for (const problem of validateLocalAssets(input.local)) {
        problems.push({ kind: "local_asset", message: problem.message });
      }
    }
    if (input.adGroups.length > 0) {
      problems.push({
        kind: "not_for_local",
        message: "A Performance Max campaign has no ad groups; this plan has some.",
      });
    }
    // Refused rather than dropped: a merchant who added negatives would believe
    // they were in force. Performance Max takes negatives only at account level.
    if ((input.negatives ?? []).length > 0) {
      problems.push({
        kind: "not_for_local",
        message:
          "Performance Max campaigns do not take this campaign's negative keywords, and AutoAds AI " +
          "does not send them. Remove them, then launch.",
      });
    }
  }

  // ── YouTube: a Demand Gen campaign on YouTube only ──────────────────────
  const isYoutube = input.campaignType === "youtube";
  if (isYoutube) {
    if (!input.youtube) {
      problems.push({ kind: "youtube_asset", message: "This campaign has no YouTube ad yet." });
    } else {
      for (const problem of validateYoutubeAssets(input.youtube)) {
        problems.push({ kind: "youtube_asset", message: problem.message });
      }
    }
    if (input.adGroups.length > 0) {
      problems.push({ kind: "not_for_youtube", message: "AutoAds AI builds a YouTube campaign's one ad group itself." });
    }
    // Refused rather than dropped, so nothing a merchant set up silently vanishes.
    if ((input.negatives ?? []).length > 0) {
      problems.push({
        kind: "not_for_youtube",
        message: "AutoAds AI does not send negative keywords for a YouTube campaign. Remove them, then launch.",
      });
    }
    if ((input.assets ?? []).length > 0) {
      problems.push({
        kind: "not_for_youtube",
        message:
          "Sitelinks, callouts and snippets are Search extensions and AutoAds AI does not send them with a " +
          "YouTube campaign. Unapprove them for this campaign, then launch.",
      });
    }
  }

  // ── Merchant Center, for the two types that cannot serve without it ─────
  const needsMerchantCenter = input.campaignType === "shopping" || input.campaignType === "pmax";
  const merchantCenterId = input.merchantCenterId?.trim() || null;
  if (needsMerchantCenter && !merchantCenterId) {
    problems.push({
      kind: "no_merchant_center",
      message:
        `A ${input.campaignType === "shopping" ? "Shopping" : "Performance Max"} campaign shows ` +
        "products from a Merchant Center feed, and no Merchant Center account is linked to this " +
        "workspace. Connect one, or build a Search campaign instead. Nothing was created.",
    });
  }

  // ── the ad groups ───────────────────────────────────────────────────────
  if (input.adGroups.length === 0 && !isLocal && !isYoutube) {
    problems.push({
      kind: "no_ad_groups",
      message:
        "This campaign has no ad groups, so there is nothing to create. A campaign with no ad " +
        "group can exist at Google and can never show an ad.",
    });
  }

  const seenNames = new Set<string>();
  for (const group of input.adGroups) {
    const key = group.name.trim().replace(/\s+/g, " ").toLowerCase();
    if (seenNames.has(key)) {
      problems.push({
        kind: "duplicate_ad_group",
        name: group.name,
        message:
          `Two ad groups are both called "${group.name}". Google rejects the whole batch for a ` +
          "duplicate ad group name in one campaign.",
      });
    }
    seenNames.add(key);
  }

  let keywordCount = 0;
  for (const group of input.adGroups) {
    if (input.campaignType === "rsa") {
      keywordCount += group.keywords.length;
      if (group.keywords.length === 0) {
        problems.push({
          kind: "no_keywords",
          adGroupName: group.name,
          message:
            `The ad group "${group.name}" has no keywords. A Search ad group with none cannot ` +
            "serve, so it would be a live, empty ad group in the merchant's account.",
        });
      }
      for (const problem of validateRsaAssets({
        headlines: group.headlines,
        descriptions: group.descriptions,
      })) {
        problems.push({
          kind: "rsa_asset",
          adGroupName: group.name,
          problem,
          // Imported rather than re-worded, so the sentence a form shows and the
          // sentence a refused launch gives are the same string.
          message: `${group.name}: ${describeRsaProblem(problem)}`,
        });
      }
    }

    if (isApp) {
      for (const problem of validateAppAd(group.headlines, group.descriptions)) {
        problems.push({ kind: "app_ad", adGroupName: group.name, message: problem.message });
      }
    }

    if (input.campaignType === "shopping" && group.listingPartition) {
      for (const message of validatePartition(group.listingPartition)) {
        problems.push({ kind: "listing_group", adGroupName: group.name, message: `${group.name}: ${message}` });
      }
    }
  }

  if (keywordCount > MAX_KEYWORDS_PER_LAUNCH) {
    problems.push({
      kind: "too_many_keywords",
      count: keywordCount,
      max: MAX_KEYWORDS_PER_LAUNCH,
      message:
        `${keywordCount} keywords is more than this app sends in one launch ` +
        `(${MAX_KEYWORDS_PER_LAUNCH}). Split them across more campaigns, or trim the launch set.`,
    });
  }

  // ── the extensions ──────────────────────────────────────────────────────
  const assets = input.assets ?? [];
  for (const problem of validateAssets(assets)) {
    problems.push({
      kind: "extension_asset",
      problem,
      message: describeAssetProblem(problem),
    });
  }

  // ── the negatives, checked ONE LAST TIME against this launch's keywords ──
  //
  // `filterSelfBlocking` already refused these when they were added, against the
  // keywords that existed THEN. A keyword added afterwards can be blocked by a
  // negative that was legal when it was created, and the failure is silent
  // inside Google — so the check is repeated here, against the set actually
  // being sent. This is the same reasoning as running the brand filter again
  // after the classifier.
  const negatives = input.negatives ?? [];
  const launchKeywords = input.adGroups.flatMap((group) =>
    group.keywords.map((keyword) => keyword.text.toLowerCase()),
  );
  for (const negative of negatives) {
    const term = negative.text.toLowerCase();
    const blocked = launchKeywords.filter((keyword) => ` ${keyword} `.includes(` ${term} `));
    if (blocked.length > 0) {
      problems.push({
        kind: "self_blocking_negative",
        text: negative.text,
        message:
          `The negative keyword "${negative.text}" matches ${blocked.length} of the keywords this ` +
          "launch would create. A negative outranks a keyword in Google's matching, so those " +
          "keywords would never serve and nothing would report it. Remove the negative, or the " +
          "keywords it covers.",
      });
    }
  }

  // ── the batch ───────────────────────────────────────────────────────────
  const budgetTemp = temp.take("campaignBudgets");
  const campaignTemp = temp.take("campaigns");

  const mutateOperations: Record<string, unknown>[] = [
    // 1. THE BUDGET, EXPLICITLY NOT SHARED.
    //
    // `explicitlyShared: false` is a FIX, not a preference. Omitting the field
    // makes Google default it to SHARED — the reference measured an orphaned
    // budget it had created coming back `explicitly_shared: true`. A shared
    // budget is accepted under `target_spend`, which is why it went unnoticed,
    // and REJECTED under `maximize_conversions` ("Bidding strategy type is
    // incompatible with shared budget") — so every Sales and Leads launch failed
    // at campaign creation. Nothing here ever wanted a shared budget: the name
    // is per-pipeline and removing the campaign removes it.
    {
      campaignBudgetOperation: {
        create: {
          resourceName: budgetTemp,
          name: input.budgetName,
          amountMicros: String(input.budgetDailyMicros),
          deliveryMethod: "STANDARD",
          explicitlyShared: false,
        },
      },
    },

    // 2. THE CAMPAIGN, CREATED PAUSED.
    //
    // PAUSED is the safe default and it is sufficient on its own: pausing the
    // campaign guarantees zero serving and zero spend regardless of ad group or
    // ad status, so those are left ENABLED and one Resume makes the whole thing
    // live. A merchant's money never starts moving as a side effect of a build.
    {
      campaignOperation: {
        create: {
          resourceName: campaignTemp,
          name: input.campaignName,
          advertisingChannelType: channelType(input.campaignType),
          status: "PAUSED",
          campaignBudget: budgetTemp,
          ...biddingPayload(biddingStrategy, input.bidCapMicros ?? null),
          // Required by Google for EU-served campaigns; declaring the negative
          // is correct for this product and omitting it is a rejection in the
          // EEA. We do not run political advertising.
          containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
          ...networkPayload(input.campaignType, input.targetSearchNetwork !== false),
          ...appPayload(input),
          // Brand guidelines OFF, so the business name and logo travel inside
          // the asset group (Google turns them on by default for new PMax).
          ...(isLocal ? { brandGuidelinesEnabled: false } : {}),
          ...(input.startDate ? { startDate: input.startDate.replace(/-/g, "") } : {}),
          ...(input.endDate ? { endDate: input.endDate.replace(/-/g, "") } : {}),
          ...shoppingPayload(input, merchantCenterId),
        },
      },
    },
  ];

  // 3. GEO TARGETING — only what we have, and the plan is unsendable without a
  //    primary, so this cannot produce an untargeted campaign.
  //
  //    NOT FOR YOUTUBE (Demand Gen): Google refuses a campaign-level location
  //    there (measured 2026-12-02 on v25: `requestError: UNKNOWN`, "The error
  //    code is not in this version", on `campaign_criterion_operation.location`).
  //    Demand Gen takes location and language on the AD GROUP, so both are sent
  //    with the YouTube ad group in 6c instead — never dropped.
  for (const code of isYoutube ? [] : locationCodes) {
    mutateOperations.push({
      campaignCriterionOperation: {
        create: {
          campaign: campaignTemp,
          location: { geoTargetConstant: geoTargetResourceName(code) },
        },
      },
    });
  }

  // 4. LANGUAGE TARGETING — omitted entirely when none is chosen, which IS
  //    Google's "all languages". The review screen states that in words rather
  //    than leaving the absence to be inferred; see `describeLanguageChoice`.
  for (const code of isYoutube ? [] : languages.codes) {
    mutateOperations.push({
      campaignCriterionOperation: {
        create: { campaign: campaignTemp, language: { languageConstant: languageResourceName(code) } },
      },
    });
  }

  // 5. CAMPAIGN-LEVEL NEGATIVES.
  for (const negative of negatives.filter((n) => n.adGroupName === null)) {
    mutateOperations.push({
      campaignCriterionOperation: {
        create: {
          campaign: campaignTemp,
          negative: true,
          keyword: {
            text: negative.text,
            matchType: googleNegativeMatchType(negative.matchType),
          },
        },
      },
    });
  }

  // 6. THE AD GROUPS, and everything hanging off each one.
  const adGroupTempByName = new Map<string, string>();
  for (const group of input.adGroups) {
    const adGroupTemp = temp.take("adGroups");
    adGroupTempByName.set(group.name, adGroupTemp);

    mutateOperations.push({
      adGroupOperation: {
        create: {
          resourceName: adGroupTemp,
          name: group.name,
          campaign: campaignTemp,
          // An App ad group leaves `type` UNSET (Google's App campaign guide).
          ...(adGroupType(input.campaignType) ? { type: adGroupType(input.campaignType) } : {}),
          status: "ENABLED",
          ...(typeof group.cpcBidMicros === "number" && group.cpcBidMicros > 0
            ? { cpcBidMicros: String(group.cpcBidMicros) }
            : {}),
        },
      },
    });

    if (input.campaignType === "rsa") {
      for (const keyword of group.keywords) {
        mutateOperations.push({
          adGroupCriterionOperation: {
            create: {
              adGroup: adGroupTemp,
              status: "ENABLED",
              keyword: { text: keyword.text, matchType: googleMatchType(keyword.matchType) },
            },
          },
        });
      }

      mutateOperations.push({
        adGroupAdOperation: {
          create: {
            adGroup: adGroupTemp,
            status: "ENABLED",
            ad: {
              // The group's own page when it has one, the campaign's otherwise.
              // Resolved HERE rather than defaulted at the model, so the review
              // screen can show which groups got a page of their own.
              finalUrls: [group.finalUrl?.trim() || input.finalUrl],
              responsiveSearchAd: {
                headlines: group.headlines.map((text) => ({ text })),
                descriptions: group.descriptions.map((text) => ({ text })),
              },
            },
          },
        },
      });
    }

    if (isApp) {
      // ONE app ad per ad group (Google's limit). Text only: images and
      // YouTube videos are optional per the guide and AutoAds AI sends none yet.
      // No finalUrls — the ad opens the app's store listing.
      mutateOperations.push({
        adGroupAdOperation: {
          create: {
            adGroup: adGroupTemp,
            status: "ENABLED",
            ad: {
              appAd: {
                headlines: group.headlines.map((text) => ({ text: text.trim() })).filter((line) => line.text),
                descriptions: group.descriptions
                  .map((text) => ({ text: text.trim() }))
                  .filter((line) => line.text),
              },
            },
          },
        },
      });
    }

    if (input.campaignType === "shopping") {
      // The listing tree. A flat ad group still gets exactly one root criterion
      // — a Shopping ad group with NO listing group serves nothing at all.
      const rootTempId = nextNegativeId(temp, input.customerId);
      const leafStart = rootTempId - 1;
      for (const operation of listingGroupOperations({
        adGroupResourceName: adGroupTemp,
        rootTempId,
        leafTempIdFrom: leafStart,
        customerId: input.customerId,
        partition: group.listingPartition ?? null,
      })) {
        mutateOperations.push(operation);
      }
      // Reserve the ids the tree consumed so nothing else reuses them.
      for (let i = 1; i < listingCriterionCount(group.listingPartition ?? null); i += 1) {
        temp.take("adGroupCriteria");
      }

      mutateOperations.push({
        adGroupAdOperation: {
          create: { adGroup: adGroupTemp, status: "ENABLED", ad: { shoppingProductAd: {} } },
        },
      });
    }

    // AD-GROUP-LEVEL NEGATIVES, attached to their own group.
    for (const negative of negatives.filter((n) => n.adGroupName === group.name)) {
      mutateOperations.push({
        adGroupCriterionOperation: {
          create: {
            adGroup: adGroupTemp,
            negative: true,
            keyword: {
              text: negative.text,
              matchType: googleNegativeMatchType(negative.matchType),
            },
          },
        },
      });
    }
  }

  // 6b. LOCAL STORE VISITS — the Performance Max asset group and its assets,
  //     in this same atomic batch (Google refuses an asset group created alone).
  if (isLocal && input.local) {
    for (const operation of localAssetGroupOperations({
      take: (resource) => temp.take(resource),
      campaign: campaignTemp,
      assetGroupName: input.campaignName,
      finalUrl: input.finalUrl,
      assets: input.local,
    })) {
      mutateOperations.push(operation);
    }
  }

  // 6c. YOUTUBE — the video and logo assets, the YouTube-only ad group and the
  //     Demand Gen video ad, in this same atomic batch.
  if (isYoutube && input.youtube) {
    for (const operation of youtubeOperations({
      take: (resource) => temp.take(resource),
      campaign: campaignTemp,
      name: input.campaignName,
      finalUrl: input.finalUrl,
      assets: input.youtube,
      // Demand Gen targets on the ad group (see step 3).
      locations: locationCodes.map((code) => geoTargetResourceName(code)),
      languages: languages.codes.map((code) => languageResourceName(code)),
    })) {
      mutateOperations.push(operation);
    }
  }

  // 7. THE EXTENSIONS — an asset, then the link tying it to the campaign.
  //
  // Two operations each because Google's asset model separates the CONTENT from
  // its ATTACHMENT: the same sitelink can hang off several campaigns, so the
  // `campaignAsset` carries the `fieldType` that says what role it plays here.
  for (const asset of assets) {
    const assetTemp = temp.take("assets");
    const payload = assetPayload(asset);
    mutateOperations.push({
      assetOperation: { create: { resourceName: assetTemp, ...payload.asset } },
    });
    mutateOperations.push({
      campaignAssetOperation: {
        create: { campaign: campaignTemp, asset: assetTemp, fieldType: payload.fieldType },
      },
    });
  }

  if (mutateOperations.length > MAX_OPERATIONS_PER_BATCH) {
    problems.push({
      kind: "too_many_operations",
      count: mutateOperations.length,
      max: MAX_OPERATIONS_PER_BATCH,
      message:
        `This launch is ${mutateOperations.length} operations and this app sends at most ` +
        `${MAX_OPERATIONS_PER_BATCH} in one atomic batch. A batch that large risks timing out, ` +
        "and a timed-out atomic batch is the one case where we cannot tell whether it landed. " +
        "Trim the keyword set or split the campaign.",
    });
  }

  return {
    body: {
      mutateOperations,
      partialFailure: false,
      validateOnly: false,
      responseContentType: "RESOURCE_NAME_ONLY",
    },
    problems,
    summary: {
      campaignType: input.campaignType,
      campaignName: input.campaignName,
      biddingStrategy,
      budgetDailyMicros: input.budgetDailyMicros,
      locationCodes,
      languageCodes: languages.codes,
      adGroups: input.adGroups.map((group) => ({
        name: group.name,
        keywordCount: group.keywords.length,
        headlineCount: group.headlines.length,
        descriptionCount: group.descriptions.length,
      })),
      keywordCount,
      negativeCount: negatives.length,
      assetCount: assets.length,
      operationCount: mutateOperations.length,
      merchantCenterId,
    },
  };
}

/**
 * The next temp id as a NUMBER, for the listing-group builder.
 *
 * `listingGroupOperations` needs the numeric ids so it can point a leaf at its
 * parent, which is the one place a resource name is not enough. It takes them
 * from the same allocator, so a listing criterion can never collide with an ad
 * group or an asset.
 */
function nextNegativeId(temp: { take(resource: string): string }, customerId: string): number {
  const name = temp.take("adGroupCriteria");
  const id = Number(name.slice(`customers/${customerId}/adGroupCriteria/`.length));
  return id;
}

/** Google's channel type for one of ours. The one place the mapping exists. */
function channelType(type: CampaignType): string {
  switch (type) {
    case "rsa":
      return "SEARCH";
    case "shopping":
      return "SHOPPING";
    case "pmax":
      return "PERFORMANCE_MAX";
    case "app":
      // App campaigns are MULTI_CHANNEL with the APP_CAMPAIGN sub type (appPayload).
      return "MULTI_CHANNEL";
    case "local":
      // Local store visits is Performance Max with store goals; sub type unset.
      return "PERFORMANCE_MAX";
    case "youtube":
      // Google's API cannot create Video campaigns; Demand Gen on YouTube only.
      return "DEMAND_GEN";
  }
}

/** The ad group type. Performance Max has ASSET GROUPS and no ad groups at all. */
function adGroupType(type: CampaignType): string | null {
  switch (type) {
    case "rsa":
      return "SEARCH_STANDARD";
    case "shopping":
      return "SHOPPING_PRODUCT_ADS";
    case "pmax":
      // Unreachable in a well-formed plan — a Performance Max campaign is built
      // from asset groups, not ad groups, and `buildLaunchPlan` refuses one with
      // ad groups before it gets here. Named rather than defaulted so a future
      // caller that reaches it gets a Google rejection naming this field, not a
      // Search ad group inside a Performance Max campaign.
      return "SEARCH_STANDARD";
    case "app":
    case "local":
    case "youtube":
      return null;
  }
}

/**
 * The App campaign settings. Empty for every other type.
 *
 * `maximizeConversions` arrives from `biddingPayload` with NO
 * `targetCpaMicros`, which is what OPTIMIZE_INSTALLS_WITHOUT_TARGET_INSTALL_COST
 * requires — Google rejects a target CPA under maximize_conversions on
 * MULTI_CHANNEL.
 */
function appPayload(input: LaunchPlanInput): Record<string, unknown> {
  if (input.campaignType !== "app" || !input.appStore || !input.appId) return {};
  return {
    advertisingChannelSubType: "APP_CAMPAIGN",
    appCampaignSetting: {
      appId: input.appId.trim(),
      appStore: googleAppStore(input.appStore),
      biddingStrategyGoalType: APP_BIDDING_GOAL,
    },
  };
}

/**
 * The bidding payload.
 *
 * `maximizeConversions: {}` carries NO `targetCpaMicros` — see `objectives.ts`.
 * `targetSpend` carries the ceiling when one was set and the strategy allows it;
 * the incompatible pairing is refused above rather than dropped here.
 */
function biddingPayload(strategy: string, bidCapMicros: number | null): Record<string, unknown> {
  if (strategy === "MAXIMIZE_CONVERSIONS") return { maximizeConversions: {} };
  return {
    targetSpend:
      bidCapMicros !== null && bidCapMicros > 0
        ? { cpcBidCeilingMicros: String(bidCapMicros) }
        : {},
  };
}

/**
 * Network settings.
 *
 * `targetContentNetwork: false` ALWAYS on a Search campaign. The Display Network
 * on a Search campaign spends a Search budget on display inventory with Search ad
 * copy, and a merchant who asked for Search did not ask for that. It is not a
 * setting because there is no version of it this product would recommend.
 *
 * Shopping and Performance Max take no `networkSettings` at all — Google rejects
 * the field on both, and it means nothing on either.
 */
function networkPayload(type: CampaignType, searchPartners: boolean): Record<string, unknown> {
  if (type !== "rsa") return {};
  return {
    networkSettings: {
      targetGoogleSearch: true,
      targetSearchNetwork: searchPartners,
      targetContentNetwork: false,
      targetPartnerSearchNetwork: false,
    },
  };
}

/**
 * The Merchant Center link, for the two types that need one.
 *
 * `feedLabel` IS NOT DEFAULTED TO THE COUNTRY CODE even though that is what it
 * usually equals. A merchant using a custom label would get a campaign scoped to
 * a feed containing nothing — which serves no ads and reports no error.
 */
function shoppingPayload(
  input: LaunchPlanInput,
  merchantCenterId: string | null,
): Record<string, unknown> {
  if (input.campaignType === "shopping") {
    return {
      shoppingSetting: {
        merchantId: merchantCenterId ?? undefined,
        ...(input.feedLabel?.trim() ? { feedLabel: input.feedLabel.trim() } : {}),
        // REQUIRED by Google on a Standard Shopping campaign (0, 1 or 2): when several
        // campaigns advertise the same product, the higher number wins the auction slot.
        // Google refuses the campaign as REQUIRED without it. 0 (low) is the neutral
        // choice for a first campaign, since it never outranks one the merchant has.
        campaignPriority: 0,
      },
    };
  }
  if (input.campaignType === "pmax") {
    return {
      shoppingSetting: { merchantId: merchantCenterId ?? undefined },
    };
  }
  return {};
}

/**
 * What is wrong with the schedule, or null.
 *
 * Compared as STRINGS. `YYYY-MM-DD` sorts lexically in date order, and parsing
 * to a `Date` would turn a calendar day into an instant in this process's
 * timezone — which is not the account's, so a campaign starting "tomorrow" could
 * be refused for being in the past.
 */
function scheduleProblem(
  startDate: string | null | undefined,
  endDate: string | null | undefined,
): string | null {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  if (startDate && !iso.test(startDate)) {
    return "The start date must be a calendar date in YYYY-MM-DD form.";
  }
  if (endDate && !iso.test(endDate)) {
    return "The end date must be a calendar date in YYYY-MM-DD form.";
  }
  if (startDate && endDate && endDate < startDate) {
    return "The end date is before the start date, so the campaign could never run.";
  }
  return null;
}

/** The same body, as a dry run Google itself evaluates. Creates nothing. */
export function asValidateOnly(body: MutateRequestBody): MutateRequestBody {
  return { ...body, validateOnly: true };
}

export function isSendablePlan(plan: LaunchPlan): boolean {
  return plan.problems.length === 0;
}

/**
 * Deterministic names, and the determinism is the point.
 *
 * A timestamped name would make every retry a new campaign, which is precisely
 * the double-spend the reconcile read exists to prevent — it finds a previous
 * attempt BY NAME, so the name must be the same on every attempt for one
 * pipeline. Truncated because Google caps a campaign name at 255 characters and
 * a pipeline id plus a merchant's own label can exceed it.
 */
export function defaultCampaignName(pipelineId: string, label?: string): string {
  const base = label?.trim() ? `${label.trim()} ` : "";
  return `${base}[pipeline ${pipelineId}]`.slice(0, 255);
}

export function defaultBudgetName(pipelineId: string): string {
  return `Budget [pipeline ${pipelineId}]`.slice(0, 255);
}

/**
 * The name a RELAUNCH of this pipeline creates its campaign under.
 *
 * ── WHY A RELAUNCH CANNOT REUSE THE DETERMINISTIC NAME ──
 *
 * Google Ads requires a campaign name to be unique on the account, and a
 * REMOVED campaign keeps its name — removal is terminal and read-only there, it
 * is not a deletion that frees the name up. So sending `defaultCampaignName` a
 * second time is rejected by Google as a duplicate, and the merchant is told
 * their relaunch failed for a reason that has nothing to do with their campaign.
 *
 * ── AND WHY IT IS STILL DETERMINISTIC ──
 *
 * The attempt number is derived from stored state (how many ids this build has
 * already replaced), not from a clock. That keeps the property the whole
 * reconcile leans on: a retried relaunch looks for the SAME name, finds the
 * campaign a previous attempt created, and adopts it instead of creating a
 * second one. A timestamp here would turn the atomic batch's one weakness into
 * a guaranteed double-spend, which is the trap `defaultCampaignName`'s own note
 * describes.
 *
 * The suffix is reserved out of the 255-character budget BEFORE truncating, so
 * a long merchant label cannot push the part that makes the name unique off the
 * end and collide with the attempt before it.
 */
export function relaunchCampaignName(
  pipelineId: string,
  label: string | undefined,
  attempt: number,
): string {
  const suffix = ` (relaunch ${attempt})`;
  return `${defaultCampaignName(pipelineId, label).slice(0, 255 - suffix.length)}${suffix}`;
}

/** The matching budget name. Budget names collide on an account the same way. */
export function relaunchBudgetName(pipelineId: string, attempt: number): string {
  const suffix = ` (relaunch ${attempt})`;
  return `${defaultBudgetName(pipelineId).slice(0, 255 - suffix.length)}${suffix}`;
}

export function defaultAdGroupName(pipelineId: string): string {
  return `Ad group [pipeline ${pipelineId}]`.slice(0, 255);
}

/** Re-exported so callers building a plan need one import for the vocabulary. */
export type { KeywordMatchType, NormalizedKeyword };
