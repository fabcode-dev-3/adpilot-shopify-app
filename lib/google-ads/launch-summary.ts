import { formatMicros } from "../domain/money";
import { biddingStrategyFor } from "./objectives";
import { geoTargetName } from "./geo";
import { describeLanguageChoice } from "./languages";
import type { CampaignObjective, CampaignType, PipelineStage, PolicyStatus } from "../domain/vocabulary";
import type { ReviewFreshness } from "../copy/copy-fingerprint";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT IS ABOUT TO BE CREATED, IN THE MERCHANT'S OWN TERMS. **PURE.**
//
// A launch is the one irreversible thing this product does: it writes a campaign
// to a real ad account against a real budget. The confirmation therefore has to
// show the CONFIGURATION, not a reassuring sentence — a merchant who cannot see
// the budget, the geo and the bidding strategy on the confirm step is being
// asked to approve something they have not been shown.
//
// ── EVERY VALUE IS READ, NEVER INVENTED ──
//
// Each row below is a field the campaign builder already stores and the launch
// builder already sends. Nothing is defaulted into a display value: a field the
// merchant has not set renders as an explicit "not set", because a confirmation
// screen that fills a blank with a plausible-looking default is how someone
// launches a geo they never chose.
//
// `absent: true` marks exactly that case, so the UI can style it as missing
// rather than as a value.
//
// ── IT DECIDES NOTHING ──
//
// Readiness is `reviewLaunch`'s answer and is unchanged by this module. This is
// presentation of state, and keeping the two apart is what stops a summary row
// drifting into a second, weaker opinion about whether a campaign may launch.
// ─────────────────────────────────────────────────────────────────────────────

export interface LaunchSummaryRow {
  label: string;
  value: string;
  /** The value is NOT SET, rather than being a value that happens to read oddly. */
  absent?: boolean;
  /** One short clarification. Never a claim, never a recommendation. */
  note?: string;
}

export interface LaunchSummaryInput {
  name: string;
  campaignType: CampaignType;
  objective: CampaignObjective;
  budgetDailyMicros: number;
  currencyCode: string | null;
  locationCode: number | null;
  additionalLocationCodes: readonly number[];
  languageCodes: readonly number[];
  adGroups: readonly { name: string; keywordCount: number }[];
  keywordCount: number;
  headlineCount: number;
  descriptionCount: number;
  /** Whether the stored copy passes this app's own RSA rules. */
  copySendable: boolean;
  approvedSitelinks: number;
  approvedCallouts: number;
  approvedSnippets: number;
  unapprovedAssets: number;
  policyStatus: PolicyStatus;
  /**
   * Per-ad-group copy, for a GROUP-BASED campaign — each ad group writes its
   * own RSA independently, since the ad copy parity batch. When present it
   * REPLACES the single campaign-level "Ad copy" row below: a group-based
   * campaign has no one ad to describe, and the legacy `headlineCount` /
   * `descriptionCount` pair describes an `AdCopy` document a modern build may
   * never have written at all. Absent (the default) keeps the legacy row
   * byte-for-byte, which is what every build made before per-group copy
   * existed still is.
   */
  adGroupCopy?: readonly { name: string; written: boolean }[];
  /**
   * Per-ad-group POLICY review, for the same group-based campaigns — plus the
   * campaign's extensions, which are reviewed once, separately, and can go
   * stale independently of any group's own copy. When present it REPLACES the
   * single legacy "Policy review" row below, which reads a campaign-level
   * `AdCopy.policyStatus` a group-based build's real reviews never touch.
   * Absent keeps the legacy row byte-for-byte.
   */
  adGroupPolicy?: {
    /** Ad groups whose stored verdict still describes their current copy. */
    reviewedCount: number;
    /** Ad groups with copy to review at all. */
    totalCount: number;
    /** `null` when nothing is approved yet — there is genuinely nothing to review. */
    assetStatus: PolicyStatus | null;
    assetFreshness: ReviewFreshness | null;
  };
}

const CAMPAIGN_TYPE_LABEL: Record<CampaignType, string> = {
  rsa: "Search — responsive search ad",
  shopping: "Shopping",
  pmax: "Performance Max",
  app: "App — app promotion",
  local: "Performance Max — local store visits",
  youtube: "Demand Gen — YouTube only",
};

const OBJECTIVE_LABEL: Record<CampaignObjective, string> = {
  sales: "Sales",
  leads: "Leads",
  website_traffic: "Website traffic",
  app_promotion: "App promotion",
  local_store_visits: "Local store visits and promotions",
  youtube_reach: "YouTube reach, views, and engagements",
};

/** Google's own name for the strategy, plus what it means in plain words. */
const BIDDING_LABEL: Record<string, { name: string; note: string }> = {
  MAXIMIZE_CONVERSIONS: {
    name: "Maximise conversions",
    note: "Google spends the budget to get as many conversions as it can.",
  },
  TARGET_SPEND: {
    name: "Maximise clicks",
    note: "Google spends the budget to get as many clicks as it can.",
  },
};

const POLICY_LABEL: Record<PolicyStatus, string> = {
  unknown: "Not reviewed yet",
  pending: "Review running",
  passed: "Reviewed — no problems found",
  needs_revision: "Needs revision",
  manual_review: "Needs your judgement",
};

/** Geo target names, or an explicit statement that none is set. */
export function describeLocations(
  primary: number | null,
  additional: readonly number[],
): { value: string; absent: boolean } {
  const codes = [...(primary != null ? [primary] : []), ...additional];
  if (codes.length === 0) {
    return { value: "Not set", absent: true };
  }
  const names = codes.map((code) => geoTargetName(code) ?? `Location ${code}`);
  return { value: names.join(", "), absent: false };
}

/** The legacy campaign-level "Ad copy" row — unchanged from before per-group copy. */
function legacyAdCopyRow(input: LaunchSummaryInput): LaunchSummaryRow {
  return {
    label: "Ad copy",
    value: `${input.headlineCount} headlines · ${input.descriptionCount} descriptions`,
    absent: input.headlineCount === 0,
    note: input.copySendable
      ? "Passes Google's asset rules as AutoAds AI checks them locally."
      : "Does not yet pass Google's asset rules.",
  };
}

/**
 * The "Ad copy" row for a group-based campaign — a status/count over ad
 * groups, not a headline/description tally. What each group's own copy
 * actually contains is what the ad copy step shows; this says how many of
 * them are done, which is the fact worth having on the confirm screen.
 */
function adCopyRowForGroups(groups: readonly { name: string; written: boolean }[]): LaunchSummaryRow {
  if (groups.length === 0) {
    return { label: "Ad copy", value: "No ad groups yet", absent: true };
  }
  const written = groups.filter((group) => group.written).length;
  return {
    label: "Ad copy",
    value: `${written} of ${groups.length} ad groups written`,
    absent: written === 0,
    note:
      written < groups.length
        ? "Every ad group needs its own before this campaign can launch."
        : undefined,
  };
}

/** The legacy campaign-level "Policy review" row — unchanged from before per-group review. */
function legacyPolicyRow(input: LaunchSummaryInput): LaunchSummaryRow {
  return {
    label: "Policy review",
    value: POLICY_LABEL[input.policyStatus],
    note:
      input.policyStatus === "unknown"
        ? "Nothing has looked yet. That is not the same as a review that failed."
        : undefined,
  };
}

const FRESHNESS_WORD: Record<ReviewFreshness, string> = {
  current: "up to date",
  stale: "out of date",
  unreviewed: "not reviewed",
};

/**
 * The "Policy review" row for a group-based campaign — how many ad groups
 * have a CURRENT review (same definition the ad copy step's own badge uses:
 * a review exists and still describes the copy that is there), alongside the
 * extensions' review, because the two are judged by separate calls and can
 * disagree. `assetStatus`/`assetFreshness` are `null` when nothing is
 * approved yet — genuinely nothing to review, not a state worth naming.
 */
function policyRowForGroups(policy: NonNullable<LaunchSummaryInput["adGroupPolicy"]>): LaunchSummaryRow {
  const groupsPart =
    policy.totalCount === 0
      ? "No ad groups to review yet"
      : `${policy.reviewedCount} of ${policy.totalCount} ad groups reviewed`;
  const assetsPart =
    policy.assetFreshness !== null ? `extensions ${FRESHNESS_WORD[policy.assetFreshness]}` : null;

  const allCurrent =
    policy.totalCount > 0 &&
    policy.reviewedCount === policy.totalCount &&
    (policy.assetFreshness === null || policy.assetFreshness === "current");

  return {
    label: "Policy review",
    value: assetsPart ? `${groupsPart}; ${assetsPart}` : groupsPart,
    note: allCurrent
      ? undefined
      : "Run the policy and claims review to have the current copy checked.",
  };
}

/**
 * The rows a confirmation screen shows.
 *
 * Ordered the way a media buyer reads a campaign: what it is, what it costs, who
 * sees it, what it contains, and what has been checked.
 */
export function buildLaunchSummary(input: LaunchSummaryInput): LaunchSummaryRow[] {
  const bidding = BIDDING_LABEL[biddingStrategyFor(input.objective, input.campaignType)];
  const locations = describeLocations(input.locationCode, input.additionalLocationCodes);
  const approvedAssets =
    input.approvedSitelinks + input.approvedCallouts + input.approvedSnippets;

  const rows: LaunchSummaryRow[] = [
    { label: "Campaign name", value: input.name },
    { label: "Campaign type", value: CAMPAIGN_TYPE_LABEL[input.campaignType] },
    { label: "Objective", value: OBJECTIVE_LABEL[input.objective] },
    {
      label: "Daily budget",
      // The currency comes from the CONNECTED ACCOUNT. Without it the figure is
      // shown bare rather than wearing a symbol nobody confirmed.
      value: formatMicros(input.budgetDailyMicros, input.currencyCode),
      note: input.currencyCode
        ? "Google may spend up to twice this on a busy day and less on a quiet one, averaging to this over a month."
        : "The connected account's currency is not known yet, so this is shown as a plain number.",
    },
    {
      label: "Bidding",
      value: bidding?.name ?? biddingStrategyFor(input.objective, input.campaignType),
      note: bidding?.note,
    },
    {
      label: "Locations",
      value: locations.value,
      absent: locations.absent,
      note: locations.absent ? "A launch is refused without one — it is never assumed." : undefined,
    },
    {
      label: "Languages",
      value: describeLanguageChoice(input.languageCodes),
    },
  ];

  if (input.campaignType === "rsa") {
    rows.push(
      {
        label: "Ad groups",
        value:
          input.adGroups.length === 0
            ? "None"
            : input.adGroups
                .map((group) => `${group.name} (${group.keywordCount})`)
                .join(", "),
        absent: input.adGroups.length === 0,
      },
      {
        label: "Keywords",
        value: `${input.keywordCount} enabled`,
        absent: input.keywordCount === 0,
      },
      input.adGroupCopy ? adCopyRowForGroups(input.adGroupCopy) : legacyAdCopyRow(input),
    );
  }

  rows.push(
    {
      label: "Extensions",
      value:
        approvedAssets === 0
          ? "None approved"
          : `${approvedAssets} approved — ${input.approvedSitelinks} sitelinks, ${input.approvedCallouts} callouts, ${input.approvedSnippets} snippets`,
      // Not "absent": a campaign with no extensions is perfectly valid, so this
      // is never styled as something missing.
      note:
        input.unapprovedAssets > 0
          ? `${input.unapprovedAssets} more ${input.unapprovedAssets === 1 ? "is" : "are"} written but not approved, and unapproved extensions are never sent.`
          : undefined,
    },
    input.adGroupPolicy ? policyRowForGroups(input.adGroupPolicy) : legacyPolicyRow(input),
    {
      label: "Created as",
      // Stated as a row rather than a footnote: it is the single most important
      // fact about what pressing the button does.
      value: "Paused",
      note: "Nothing spends until you resume it in Google Ads. AutoAds AI will not resume it for you.",
    },
  );

  return rows;
}

// ── the launch lifecycle, as the UI must present it ─────────────────────────

/**
 * Where a build is in the launch lifecycle.
 *
 * `submitted` EXISTS AND IS NOT `launched`, and that distinction is the whole
 * point of this type. `POST /launch` ENQUEUES a job; the campaign is created by
 * a worker afterwards. A UI that reported success on the POST response would be
 * telling a merchant Google accepted a campaign Google has not yet been asked
 * about — and if the mutate then failed, they would have been told the opposite
 * of the truth.
 */
export type LaunchState =
  | "needs_attention"
  | "ready"
  | "submitted"
  | "launched"
  | "failed";

export interface LaunchStateInput {
  /** A Campaign row exists — the worker's mutate actually succeeded. */
  hasCampaign: boolean;
  stage: PipelineStage;
  /** Blocking findings from `reviewLaunch`. */
  blockers: number;
  /** This session has submitted the launch and is waiting on the worker. */
  awaitingWorker: boolean;
}

/**
 * The state to render.
 *
 * A stored Campaign wins over everything: it is the only evidence in the system
 * that Google actually created something.
 */
export function launchState(input: LaunchStateInput): LaunchState {
  if (input.hasCampaign || input.stage === "launched") return "launched";
  if (input.stage === "launch_failed") return "failed";
  if (input.awaitingWorker || input.stage === "launch_pending") return "submitted";
  return input.blockers > 0 ? "needs_attention" : "ready";
}

export interface LaunchStateView {
  label: string;
  tone: "neutral" | "success" | "warning" | "danger" | "info";
  /** What this state means, in a sentence that does not overclaim. */
  blurb: string;
}

export const LAUNCH_STATE_VIEW: Record<LaunchState, LaunchStateView> = {
  needs_attention: {
    label: "Needs attention",
    tone: "warning",
    blurb:
      "Something here would stop this campaign working, or would create it in a shape you did not intend. Each item below says what and why.",
  },
  ready: {
    label: "Ready to launch",
    tone: "success",
    blurb:
      "AutoAds AI found nothing blocking. This is AutoAds AI's own check of what it is about to send — Google has not seen the campaign yet.",
  },
  submitted: {
    label: "Launching…",
    tone: "info",
    blurb:
      "The launch has been submitted and is being created on the account. This page updates itself when it finishes — Google has not confirmed anything yet.",
  },
  launched: {
    label: "Campaign launched",
    tone: "success",
    blurb:
      "Google created the campaign, paused. Nothing spends until you resume it in Google Ads.",
  },
  failed: {
    label: "Launch failed",
    tone: "danger",
    blurb:
      "The launch was attempted and did not complete, so no campaign was created. Nothing was charged and nothing is running.",
  },
};
