import type { CampaignObjective, CampaignType } from "../domain/vocabulary";
import type { Availability } from "../workspace/connection-state";

// ─────────────────────────────────────────────────────────────────────────────
// THE OBJECTIVE → BIDDING STRATEGY MAPPING, AND THE GATE IN FRONT OF IT.
//
// Ported from `google-adsPilot`'s launch path and `conversion-health.ts`. The
// mapping is three lines and the reasoning is the file:
//
//   sales           → MAXIMIZE_CONVERSIONS
//   leads           → MAXIMIZE_CONVERSIONS   ← the SAME path, deliberately
//   website_traffic → TARGET_SPEND           (Maximize Clicks)
//
// LEADS REUSES THE SALES PATH COMPLETELY. The Google Ads API has no
// lead-specific bidding strategy, so the mutate payload is byte-identical.
// What differs is which conversion ACTIONS the account counts — a property of
// the account, not of this request — so a second branch here would be two
// spellings of one behaviour, free to drift. The reference says this in the
// same words at the same place, and it is worth keeping.
//
// NO `target_cpa_micros` IS EVER SENT. A target CPA is a separate promise that
// needs conversion history to keep. The reference computes a `targetCpa` from
// budget ÷ ROAS and has never sent it to Google; quietly starting to would be
// an unrequested behaviour change riding along with a refactor.
//
// THE GATE IS THE OTHER HALF, AND IT IS THE CANONICAL "A FAILED READ IS NOT A
// FINDING" CASE. `sales` and `leads` bid for conversions, which is meaningless
// on an account with no biddable conversion action — so the objective is gated
// on a LIVE read of the account's conversion actions. But an account we could
// not read is NOT an account without conversion tracking:
//
//   configured      → the objective is offered
//   none            → refused, with the reason and the fix
//   not_configured  → refused for `sales`/`leads`, and the reason says we could
//                     not check rather than claiming anything about the account
//   unknown         → same: BLOCKS NOTHING it does not have to, CONCLUDES
//                     NOTHING, and never says "you have no conversions"
//
// `website_traffic` is never gated: clicks need no conversion action, so it is
// the objective that always works and the fallback the UI should suggest.
//
// PURE. Takes the resolved health, returns a verdict. The read lives in
// lib/google-ads/conversion-actions.ts.
// ─────────────────────────────────────────────────────────────────────────────

export type BiddingStrategy = "MAXIMIZE_CONVERSIONS" | "TARGET_SPEND";

/**
 * Which objectives bid for conversions and therefore need the gate.
 *
 * Exported so the gate and the mapping cannot disagree about which objectives
 * are conversion-based — the reference keeps a `usesConversionBidding` helper
 * for the same reason.
 */
export function usesConversionBidding(objective: CampaignObjective): boolean {
  return objective === "sales" || objective === "leads";
}

export function biddingStrategyFor(objective: CampaignObjective, campaignType?: CampaignType): BiddingStrategy {
  // Performance Max accepts ONLY maximize_conversions / maximize_conversion_value, whatever
  // the objective says. Sending it "maximize clicks" (target_spend) with a CPC ceiling made
  // Google refuse the whole campaign (OPERATION_NOT_PERMITTED_FOR_CONTEXT).
  if (campaignType === "pmax") return "MAXIMIZE_CONVERSIONS";
  // App promotion bids for INSTALLS with `maximize_conversions` and no target
  // (OPTIMIZE_INSTALLS_WITHOUT_TARGET_INSTALL_COST). It is deliberately NOT in
  // `usesConversionBidding`: that gate reads the account's web conversion
  // actions, and Google counts app installs without one on an App campaign.
  if (objective === "app_promotion") return "MAXIMIZE_CONVERSIONS";
  // Local store visits is Performance Max, which supports ONLY
  // maximize_conversions / maximize_conversion_value. Also not in
  // `usesConversionBidding`: it optimises for the account's store and local
  // goals, not the web conversion actions that gate Sales and Leads.
  if (objective === "local_store_visits") return "MAXIMIZE_CONVERSIONS";
  return usesConversionBidding(objective) ? "MAXIMIZE_CONVERSIONS" : "TARGET_SPEND";
}

/**
 * Which objectives a campaign TYPE can carry.
 *
 * Google ties them together on its own "Choose your objective" screen: App
 * promotion offers only an App campaign, and an App campaign only promotes an
 * app. A Search build saved as "App promotion" would launch a Search campaign
 * under the wrong name, so the pairing is enforced, not suggested.
 */
export function objectivesForType(type: CampaignType): readonly CampaignObjective[] {
  if (type === "app") return ["app_promotion"];
  if (type === "local") return ["local_store_visits"];
  if (type === "youtube") return ["youtube_reach"];
  return ["website_traffic", "leads", "sales"];
}

/** Why this objective cannot go with this type, or null when it can. */
export function objectiveTypeMismatch(type: CampaignType, objective: CampaignObjective): string | null {
  if (objectivesForType(type).includes(objective)) return null;
  if (type === "app") return "An App campaign can only promote an app — its objective is App promotion.";
  if (type === "local") {
    return "A Local store visits campaign can only aim at store visits — its objective is Local store visits.";
  }
  if (type === "youtube") {
    return "A YouTube campaign can only run YouTube ads — its objective is YouTube reach, views, and engagements.";
  }
  if (objective === "youtube_reach") {
    return "YouTube is built as a Demand Gen campaign shown on YouTube only, not as this campaign type. Choose Search, then YouTube as the objective.";
  }
  if (objective === "local_store_visits") {
    return "Local store visits is built as a Performance Max campaign with store goals, not as this campaign type. Choose Search, then Local store visits as the objective.";
  }
  return "App promotion is built as a Google App campaign, not as this campaign type. Choose Search, then App promotion as the objective.";
}

/**
 * What a live read of the account's conversion actions found.
 *
 * `not_configured` and `unknown` are DISTINCT and both mean "we did not learn
 * anything", which is why neither is `none`:
 *   · `not_configured` — the read could not be attempted (no credential, no
 *     developer-token access). Our own configuration, not the merchant's.
 *   · `unknown` — the read was attempted and failed. Google's problem or ours,
 *     never evidence about the account.
 *   · `none` — the read SUCCEEDED and the account genuinely has no biddable
 *     conversion action. This is the only value that is a finding.
 */
export type ConversionHealthState = "configured" | "none" | "not_configured" | "unknown";

export interface ConversionHealth {
  state: ConversionHealthState;
  /**
   * Biddable actions found. Only meaningful when `state === "configured"`, and
   * absent otherwise — a count of 0 alongside `unknown` would read as a finding.
   */
  biddableActionCount?: number;
  /**
   * True when at least one biddable action has recorded a conversion recently.
   *
   * SEPARATE FROM EXISTENCE on purpose: an account can have a conversion action
   * configured and receiving nothing, which is the state that makes
   * `maximize_conversions` spend a budget with nothing to optimize toward. The
   * reference gates on both.
   */
  hasRecentData?: boolean;
}

export const CONVERSION_HEALTH_UNKNOWN: ConversionHealth = { state: "unknown" };

/**
 * May this objective be launched on this account?
 *
 * The verdict a launch gate and the objective picker both read, so the sentence
 * shown and the sentence enforced are the same string.
 */
export function objectiveAvailability(
  objective: CampaignObjective,
  health: ConversionHealth,
): Availability {
  if (!usesConversionBidding(objective)) {
    // Clicks need no conversion action. Always available, and deliberately so:
    // it is the fallback the UI offers when the others are gated.
    return { available: true, reason: null };
  }

  const label = objective === "sales" ? "Sales" : "Leads";

  switch (health.state) {
    case "configured":
      if (health.hasRecentData === false) {
        return {
          available: false,
          reason:
            `${label} bids for conversions, and this account has conversion tracking set ` +
            `up but has not recorded a conversion recently — so there is nothing for the ` +
            `bidding to optimize toward yet. Website traffic is a safe start.`,
        };
      }
      return { available: true, reason: null };

    case "none":
      // The one branch that IS a finding: the read succeeded.
      return {
        available: false,
        reason:
          `${label} bids for conversions, and this Google Ads account has no conversion ` +
          `action set up to bid on. Add conversion tracking in Google Ads, or choose ` +
          `Website traffic instead.`,
      };

    case "not_configured":
      return {
        available: false,
        reason:
          `${label} could not be offered because this workspace's conversion tracking ` +
          `could not be checked. Nothing has been concluded about the account. Website ` +
          `traffic does not need conversion tracking.`,
      };

    case "unknown":
      return {
        available: false,
        reason:
          `${label} could not be offered because reading this account's conversion ` +
          `tracking failed. That is a read failure, not a finding about the account — ` +
          `try again, or choose Website traffic.`,
      };
  }
}

/** Every objective with its verdict, for the picker. Same shape as the type picker. */
export function objectiveOptions(
  health: ConversionHealth,
): { objective: CampaignObjective; label: string; availability: Availability }[] {
  return (
    [
      ["sales", "Sales"],
      ["leads", "Leads"],
      ["website_traffic", "Website traffic"],
      ["app_promotion", "App promotion"],
      ["local_store_visits", "Local store visits and promotions"],
      ["youtube_reach", "YouTube reach, views, and engagements"],
    ] as const
  ).map(([objective, label]) => ({
    objective,
    label,
    availability: objectiveAvailability(objective, health),
  }));
}

/**
 * Google Ads objectives AutoAds AI SHOWS but cannot build yet.
 *
 * Google's own "Choose your objective" screen offers these beside Sales, Leads
 * and Website traffic. Each one REQUIRES a campaign type AutoAds AI has not built:
 *
 *   App promotion                       → an App campaign only
 *   YouTube reach, views, engagements   → a Video / Demand Gen campaign
 *   Local store visits and promotions   → Performance Max with store goals
 *
 * So they are listed, disabled, with the reason, rather than being selectable.
 * A selectable one would be saved on a Search build and launched as a Search
 * campaign under the wrong name, spending on something the merchant did not
 * choose. They are DELIBERATELY NOT in `CAMPAIGN_OBJECTIVE_VALUES`: nothing can
 * store them until the campaign type that serves each one exists, and the
 * pipelines route's enum still refuses them if a request names one.
 *
 * Labels and descriptions follow Google's own screen (read 2026-12-02).
 */
export interface UpcomingGoogleObjective {
  key: string;
  label: string;
  /** Google's own one-line description of the objective. */
  description: string;
  /** Why AutoAds AI cannot offer it yet: the campaign type and setup it needs. */
  reason: string;
}

// Empty since 2026-12-02: App promotion, Local store visits and YouTube are all
// built. Kept so a future objective AutoAds AI cannot build yet is listed the same
// way — shown, disabled, with its reason.
export const UPCOMING_GOOGLE_OBJECTIVES: readonly UpcomingGoogleObjective[] = [];

/**
 * The default objective for a campaign type, used only to PRE-SELECT a picker.
 *
 * `website_traffic` for everything, and that is a decision rather than
 * laziness: it is the one objective that is never gated, so a pre-selection can
 * never be an option the merchant is then refused. Suggesting `sales` for a
 * Shopping campaign would look helpful and be wrong on any account without
 * conversion tracking.
 *
 * NOT DERIVED FROM `businessKind` (§1). An ecommerce hint does not mean the
 * account can bid for conversions.
 */
export function defaultObjectiveFor(type: CampaignType): CampaignObjective {
  // An App campaign has exactly one objective; every other type opens on
  // website_traffic, the one objective that is never gated.
  if (type === "app") return "app_promotion";
  if (type === "local") return "local_store_visits";
  if (type === "youtube") return "youtube_reach";
  return "website_traffic";
}
