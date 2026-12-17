import { validateAppAd } from "./app-campaign";
import { validateLocalAssets, type LocalAssets } from "./local-campaign";
import { validateYoutubeAssets, type YoutubeAssets } from "./youtube-campaign";
import type { CampaignObjective, CampaignType, ConnectionStatus, PolicyStatus } from "../domain/vocabulary";
import {
  MAX_DESCRIPTIONS,
  MAX_HEADLINES,
  MIN_DESCRIPTIONS,
  MIN_HEADLINES,
  charLength,
} from "./../copy/rsa";
import {
  describeProhibitedCharacters,
  findProhibitedCharacters,
} from "../copy/ad-text-policy";
import type { ReviewFreshness } from "../copy/copy-fingerprint";
import { MAX_KEYWORDS_PER_LAUNCH } from "./campaign-plan";
import { geoTargetName } from "./geo";
import { describeLanguageChoice } from "./languages";

// ─────────────────────────────────────────────────────────────────────────────
// THE PRE-LAUNCH REVIEW: everything a merchant should see before they commit.
// **PURE — no I/O, no clock, no DB, no credential.**
//
// ── WHY THIS IS SEPARATE FROM `buildLaunchPlan`'s `problems` ──
//
// They answer different questions and both are needed.
//
// `buildLaunchPlan` answers "IS THIS BATCH SENDABLE" — a mechanical question
// about a JSON body, whose failures are things Google would reject. It is the
// gate, it is what refuses, and it is deliberately narrow.
//
// This module answers "SHOULD A MERCHANT PRESS LAUNCH" — which includes things
// Google accepts perfectly happily and that the merchant would still want to
// know: three sitelinks Google will never show, a campaign targeting every
// language, an ad copy set that has never been reviewed, an ad group with two
// keywords in it. None of those is a reason to refuse. All of them are reasons
// to say something.
//
// The reference collapses these into one advisory endpoint whose failures were
// then ALSO enforced in a second place with different rules, and the two
// disagreed: its `launch-check` GET listed required checks the launch route did
// not enforce, and the launch route blocked on things the check never mentioned.
// Two lists is the bug; two QUESTIONS is the design.
//
// ── SEVERITY IS THREE-VALUED AND THE MIDDLE ONE IS THE POINT ──
//
//   `blocker` — this will not launch. Mirrors a plan problem; never invented here.
//   `warning` — it will launch and something about it is probably wrong.
//   `note`    — it will launch, this is a consequence worth knowing, nothing is
//               wrong. "You are targeting all languages" is a note, not a
//               warning: it is Google's own default and a perfectly valid choice.
//
// Collapsing `note` into `warning` is how a review screen becomes a wall of
// yellow that merchants learn to click past — at which point the one real
// warning is invisible.
// ─────────────────────────────────────────────────────────────────────────────

export type ReadinessSeverity = "blocker" | "warning" | "note";

export type ReadinessArea =
  | "connection"
  | "structure"
  | "keywords"
  | "copy"
  /** Local store visits (Performance Max): the asset group's images. */
  | "images"
  /** YouTube (Demand Gen): the video the ad runs. */
  | "video"
  | "extensions"
  | "targeting"
  | "budget"
  | "policy"
  | "merchant_center";

export interface ReadinessFinding {
  severity: ReadinessSeverity;
  area: ReadinessArea;
  /** The sentence the merchant reads. Always says what and why. */
  message: string;
  /** What to do about it, when there is something to do. */
  fix?: string;
}

export interface ReadinessAdGroup {
  name: string;
  keywordCount: number;
  /** Null falls back to the campaign's landing page. Not an error. */
  finalUrl: string | null;
  /**
   * THIS GROUP'S OWN AD. Group-based campaigns only; absent on the legacy path,
   * where one campaign-level RSA covers every group.
   *
   * `null` means the group has no copy row at all, which on a group-based
   * campaign is a BLOCKER — an ad group with no ad cannot serve, and the launch
   * refuses it for the same reason (`group_copy_missing`).
   */
  copy?: { headlines: readonly string[]; descriptions: readonly string[] } | null;
  /** This group's own stored verdict. `unknown` until a review runs. */
  policyStatus?: PolicyStatus;
  /** Whether that verdict still describes this group's current copy. */
  reviewFreshness?: ReviewFreshness;
}

export interface ReadinessInput {
  campaignType: CampaignType;
  objective: CampaignObjective;
  adGroups: readonly ReadinessAdGroup[];
  headlines: readonly string[];
  descriptions: readonly string[];
  keywordCount: number;
  /** Keywords classified but held back. Not a problem — worth naming. */
  reservedKeywordCount: number;
  negativeCount: number;
  sitelinkCount: number;
  calloutCount: number;
  snippetCount: number;
  /** Extensions generated but never approved, so they will NOT be sent. */
  unapprovedAssetCount: number;
  locationCodes: readonly number[];
  languageCodes: readonly number[];
  budgetDailyMicros: number;
  /** The budget check's verdict, when one could be produced. */
  budgetVerdict: { severity: "ok" | "warning"; message: string } | null;
  /** Why no budget verdict exists. Named, so silence is never mistaken for approval. */
  budgetBlockers: readonly string[];
  /**
   * The CAMPAIGN'S copy verdict. Read only on the legacy path — a group-based
   * campaign's verdicts live on its groups, and reading one shared status for
   * five different ads is the thing this phase removes.
   */
  policyStatus: PolicyStatus;
  /**
   * This campaign gives every ad group its own ad.
   *
   * DERIVED BY THE CALLER from the existence of per-group copy rows, exactly as
   * `assembleLaunchPlan` derives it, so the screen and the launch cannot
   * disagree about which model a campaign uses.
   */
  groupBased?: boolean;
  /** The campaign's extensions, reviewed separately from any ad. */
  assetReview?: { status: PolicyStatus; freshness: ReviewFreshness };
  /**
   * The Google Ads connection this campaign would be created on, as TWO
   * SCALARS rather than a connection object.
   *
   * `null` status means NOT CONNECTED. Reviewing a launch without consulting it
   * is how a build with "0 blocking" reached the queue and refused at the
   * worker — the evidence was already on the screen (the budget row said the
   * account's currency was unknown) and nothing turned it into a blocker.
   *
   * Scalars because the credential boundary's scanner refuses a route that
   * builds a connection-shaped literal, and it is right to: the safe way to
   * pass "is it usable" is to pass the answer, not the record.
   */
  connectionStatus: ConnectionStatus | null;
  connectionCustomerId: string | null;
  merchantCenterId: string | null;
  /** Whether the campaign will be created paused. Always true today; stated anyway. */
  createdPaused: boolean;
  /**
   * Local store visits (Performance Max) only: the asset group's text, business
   * name and image METADATA (no bytes) — checked by the same
   * `validateLocalAssets` the launch plan refuses with.
   */
  local?: LocalAssets | null;
  /** YouTube (Demand Gen on YouTube only): video, logo and text, metadata only. */
  youtube?: YoutubeAssets | null;
}

/** Fewest keywords in an ad group before it is worth remarking on. */
export const THIN_AD_GROUP_KEYWORDS = 3;

/**
 * Everything worth saying about this campaign before it is launched.
 *
 * ORDERED BLOCKERS FIRST, then warnings, then notes, and within each by area —
 * so a merchant reads what stops them, then what to reconsider, then what to
 * know. The ordering is done here rather than by the screen so every surface
 * that renders this list shows the same one.
 */
/** What a connection problem means for a launch, in the merchant's words. */
function connectionFinding(
  status: ConnectionStatus | null,
  customerId: string | null,
): { message: string; fix: string } | null {
  if (!status) {
    return {
      message:
        "No Google Ads account is connected to this workspace, so there is nowhere to create this campaign.",
      fix: "Connect Google Ads, then run this check again.",
    };
  }
  if (status === "revoked") {
    return {
      message:
        "The Google Ads connection was revoked, so AutoAds AI can no longer act on the account.",
      fix: "Reconnect Google Ads, then run this check again.",
    };
  }
  if (status === "error") {
    return {
      message:
        "The Google Ads connection is in an error state, so a launch would be refused by the account.",
      fix: "Reconnect Google Ads, then run this check again.",
    };
  }
  if (!customerId?.trim()) {
    return {
      message:
        "The connected Google Ads account has no customer ID on file, so there is no account to create the campaign on.",
      fix: "Reconnect Google Ads and choose the account to use.",
    };
  }
  return null;
}

export function reviewLaunch(input: ReadinessInput): ReadinessFinding[] {
  const findings: ReadinessFinding[] = [];
  const add = (finding: ReadinessFinding) => findings.push(finding);

  // FIRST, because nothing else matters if there is no account to create on.
  const connectionProblem = connectionFinding(input.connectionStatus, input.connectionCustomerId);
  if (connectionProblem) {
    add({ severity: "blocker", area: "connection", ...connectionProblem });
  }

  // ── structure ───────────────────────────────────────────────────────────
  // Performance Max has no ad groups — one asset group, checked below.
  if (input.adGroups.length === 0 && input.campaignType !== "local" && input.campaignType !== "youtube") {
    add({
      severity: "blocker",
      area: "structure",
      message: "This campaign has no ad groups, so there is nothing to create.",
      fix: "Group your keywords, or add an ad group.",
    });
  }

  for (const group of input.adGroups) {
    if (input.campaignType !== "rsa") continue;
    if (group.keywordCount === 0) {
      add({
        severity: "blocker",
        area: "structure",
        message: `The ad group "${group.name}" has no keywords, so it could never show an ad.`,
        fix: "Add keywords to it, or remove the ad group.",
      });
    } else if (group.keywordCount < THIN_AD_GROUP_KEYWORDS) {
      add({
        severity: "warning",
        area: "structure",
        message:
          `The ad group "${group.name}" has only ${group.keywordCount} ` +
          `keyword${group.keywordCount === 1 ? "" : "s"}. Google needs a reasonable amount of ` +
          "traffic through one ad group before its bidding learns anything, and a very thin " +
          "group tends to sit unserved.",
        fix: "Merge it into a related ad group, or add more keywords to it.",
      });
    }
  }

  const withOwnPage = input.adGroups.filter((group) => group.finalUrl).length;
  if (input.campaignType === "rsa" && input.adGroups.length > 1 && withOwnPage === 0) {
    add({
      severity: "note",
      area: "structure",
      message:
        `All ${input.adGroups.length} ad groups point at the same landing page. That works, and ` +
        "sending each theme to the page about that theme usually converts better.",
    });
  }

  // ── keywords ────────────────────────────────────────────────────────────
  if (input.campaignType === "rsa") {
    if (input.keywordCount === 0) {
      add({
        severity: "blocker",
        area: "keywords",
        message: "No keywords are enabled, so this campaign has nothing to bid on.",
        fix: "Tick the keywords you want to launch with.",
      });
    }
    if (input.keywordCount > MAX_KEYWORDS_PER_LAUNCH) {
      add({
        severity: "blocker",
        area: "keywords",
        message:
          `${input.keywordCount} keywords is more than this app sends in one launch ` +
          `(${MAX_KEYWORDS_PER_LAUNCH}).`,
        fix: "Trim the launch set, or split this into two campaigns.",
      });
    }
    if (input.reservedKeywordCount > 0) {
      add({
        severity: "note",
        area: "keywords",
        message:
          `${input.reservedKeywordCount} more keywords are held in reserve with their scores ` +
          "intact. They are not launching, and nothing was lost — tick any of them to add it.",
      });
    }
    if (input.negativeCount === 0) {
      add({
        severity: "warning",
        area: "keywords",
        message:
          "This campaign has no negative keywords. A new Search campaign almost always matches " +
          "searches you did not intend to pay for in its first weeks.",
        fix: "Generate a starting set, or add the ones you already know you do not want.",
      });
    }
  }

  // ── copy, and WHOSE copy ────────────────────────────────────────────────
  //
  // A group-based campaign gives every ad group its own ad, so every one of
  // them is checked — the same checks, run per group and labelled. Reading one
  // campaign-level set for five different ads is exactly what this stops.
  //
  // `groupBased` is confined to `rsa`: Shopping carries no RSA at all and
  // Performance Max keeps its existing campaign-level checks, so neither can be
  // blocked by a per-group requirement that does not apply to it.
  const groupBased = input.groupBased === true && input.campaignType === "rsa";

  /** Every RSA check, for ONE ad. `label` names the ad group, or null. */
  const checkCopy = (
    label: string | null,
    headlines: readonly string[],
    descriptions: readonly string[],
  ) => {
    const who = label ? `Ad group "${label}": ` : "";
    const thisAd = label ? `this ad group's ad` : "this ad";

    if (headlines.length < MIN_HEADLINES) {
      add({
        severity: "blocker",
        area: "copy",
        message:
          `${who}Google needs at least ${MIN_HEADLINES} headlines and ${thisAd} has ` +
          `${headlines.length}.`,
        ...(label ? { fix: `Write or generate the copy for "${label}".` } : {}),
      });
    } else if (headlines.length < MAX_HEADLINES) {
      // A NOTE, NOT A WARNING, and the distinction is deliberate. Google's own
      // guidance is to supply the full set so it has more combinations to test,
      // but an ad with eight good headlines is a real ad that serves perfectly
      // well — and telling a merchant their campaign has a problem when it does
      // not is how a review screen stops being read.
      add({
        severity: "note",
        area: "copy",
        message:
          `${who}${thisAd === "this ad" ? "This ad" : "This ad group's ad"} has ${headlines.length} of a possible ${MAX_HEADLINES} headlines. ` +
          "Google mixes and matches them, so more of them gives it more to test — though " +
          `${headlines.length} good ones beat ${MAX_HEADLINES} padded ones.`,
      });
    }

    if (descriptions.length < MIN_DESCRIPTIONS) {
      add({
        severity: "blocker",
        area: "copy",
        message:
          `${who}Google needs at least ${MIN_DESCRIPTIONS} descriptions and ${thisAd} has ` +
          `${descriptions.length}.`,
        ...(label ? { fix: `Write or generate the copy for "${label}".` } : {}),
      });
    } else if (descriptions.length < MAX_DESCRIPTIONS) {
      add({
        severity: "note",
        area: "copy",
        message: `${who}${thisAd === "this ad" ? "This ad" : "This ad group's ad"} has ${descriptions.length} of a possible ${MAX_DESCRIPTIONS} descriptions.`,
      });
    }

    // THE SYMBOLS POLICY, checked on every asset. Google rejects the whole ad
    // for one decorative character and its error message does not name it.
    for (const [index, headline] of headlines.entries()) {
      const prohibited = findProhibitedCharacters(headline);
      if (prohibited.length > 0) {
        add({
          severity: "blocker",
          area: "policy",
          message: `${who}Headline ${index + 1}: ${describeProhibitedCharacters(prohibited)}`,
        });
      }
    }
    for (const [index, description] of descriptions.entries()) {
      const prohibited = findProhibitedCharacters(description);
      if (prohibited.length > 0) {
        add({
          severity: "blocker",
          area: "policy",
          message: `${who}Description ${index + 1}: ${describeProhibitedCharacters(prohibited)}`,
        });
      }
    }

    const duplicates = findDuplicates([...headlines, ...descriptions]);
    for (const duplicate of duplicates) {
      add({
        severity: "blocker",
        area: "copy",
        message: `${who}"${duplicate}" appears twice. Google rejects an ad with a duplicate asset.`,
      });
    }

    // Advisory only: a headline using almost none of its allowance is usually a
    // placeholder somebody meant to come back to.
    const veryShort = headlines.filter((headline) => charLength(headline) < 10).length;
    if (veryShort > 0) {
      add({
        severity: "warning",
        area: "copy",
        message:
          `${who}${veryShort} headline${veryShort === 1 ? " is" : "s are"} under 10 characters. That is ` +
          "allowed, and it usually means a placeholder was left behind.",
      });
    }
  };

  /**
   * The stored verdict, for one ad.
   *
   * ── A STALE VERDICT IS TREATED AS NO VERDICT, AND THAT IS THE EXISTING RULE ──
   *
   * `unknown` blocks nothing because "copy that has not been reviewed is not
   * copy that failed review". A verdict whose fingerprint no longer matches
   * describes text that is GONE, so the current text is precisely copy nothing
   * has reviewed — the same state, reached a different way. It is reported with
   * its own sentence (a merchant needs to know a review DID run and no longer
   * applies) and the stored status is deliberately NOT reported alongside it,
   * because "passed" about text that no longer exists is worse than silence.
   */
  /**
   * @param gating When true, an unresolved verdict BLOCKS the launch rather
   *   than noting it. Set only for a GROUP-BASED campaign's own ad groups —
   *   see the comment at its call site. The legacy campaign-level path and the
   *   campaign's extensions both pass `false` and are byte-for-byte unchanged.
   */
  const checkPolicy = (
    label: string | null,
    status: PolicyStatus,
    freshness: ReviewFreshness | undefined,
    gating = false,
  ) => {
    const who = label ? `Ad group "${label}": ` : "";
    /** Where a gated finding sits: a real blocker, not a note to scroll past. */
    const unresolved: ReadinessSeverity = gating ? "blocker" : "note";

    if (freshness === "stale") {
      add({
        severity: unresolved,
        area: "policy",
        message:
          `${who}The last policy review ran BEFORE this copy was edited, so it no longer ` +
          "describes what is there. Nothing has looked at the current version — which does not " +
          "mean anything is wrong with it.",
        fix: "Run the review again to have the current claims checked.",
      });
      return;
    }

    /**
     * A GATED GROUP WITH NO FINGERPRINT HAS NO APPLICABLE VERDICT.
     *
     * `unreviewed` means no stored fingerprint, so nothing records which text
     * the status describes. A row reading `passed` in that state — a verdict
     * written before the fingerprint existed — would otherwise fall straight
     * through the switch below and clear a launch on the strength of a review
     * that may have judged completely different copy. Treated as `unknown`,
     * which is what it is. Confined to the gated path so the extensions and
     * the legacy campaign keep their exact existing behaviour.
     */
    const effective: PolicyStatus =
      gating && freshness === "unreviewed" ? "unknown" : status;

    switch (effective) {
      case "unknown":
        add({
          severity: unresolved,
          area: "policy",
          message:
            `${who}This copy has not been through a policy review. That does not mean anything ` +
            "is wrong with it — nothing has looked yet.",
          fix: "Run the review to have the claims checked against your own site.",
        });
        break;
      case "pending":
        add({
          severity: unresolved,
          area: "policy",
          message: `${who}A policy review is still running on this copy.`,
        });
        break;
      case "needs_revision":
        // A WARNING, EVEN FOR A GATED GROUP (user decision 2026-12-16; the SaaS made it a
        // blocker). `needs_revision` means the policy review found NOTHING that breaks
        // Google's rules or states an unsupported claim — only that a craft check (how
        // distinct the lines are, how clear the call to action is) is not met. That is a
        // judgement about persuasiveness, made by a model that grades the same copy
        // differently from one run to the next, so it must not hold a launch. Anything that
        // is a policy or truth problem is `manual_review`, which still blocks (below).
        add({
          severity: "warning",
          area: "policy",
          message:
            `${who}The policy review found nothing that breaks Google's rules, but the copy did ` +
            "not pass the performance checks — it is not distinct enough from the landing page, " +
            "or the call to action is unclear. It will launch as it is; editing the lines the " +
            "review marked Fix would make it stronger.",
          fix: gating ? "Optional: edit the lines marked Fix in the review, then re-check." : undefined,
        });
        break;
      case "manual_review":
        add({
          severity: gating ? "blocker" : "warning",
          area: "policy",
          message:
            `${who}The policy review flagged a claim in this copy that needs a person to ` +
            "judge — typically a claim about being the best, or a guarantee your site does not " +
            "state. Google may disapprove the ad after it is created.",
          fix: "Read the flagged lines, edit or remove them, then re-check.",
        });
        break;
      case "passed":
        break;
    }
  };

  if (input.campaignType !== "shopping") {
    if (groupBased) {
      for (const group of input.adGroups) {
        // NO FALLBACK TO THE CAMPAIGN'S COPY. A group with no ad of its own
        // cannot serve, and the launch refuses it for the same reason
        // (`group_copy_missing`) — so the screen and the server agree.
        if (!group.copy) {
          add({
            severity: "blocker",
            area: "copy",
            message:
              `The ad group "${group.name}" has no ad copy of its own, so it could never show ` +
              "an ad. This campaign gives every ad group its own copy.",
            fix: `Write or generate the copy for "${group.name}".`,
          });
          continue;
        }
        checkCopy(group.name, group.copy.headlines, group.copy.descriptions);
      }
    } else if (input.campaignType === "youtube") {
      // THE SAME FUNCTION THE LAUNCH PLAN REFUSES WITH.
      for (const problem of validateYoutubeAssets(
        input.youtube ?? {
          headlines: [],
          longHeadlines: [],
          descriptions: [],
          businessName: null,
          videoId: null,
          images: [],
        },
      )) {
        add({
          severity: "blocker",
          area: problem.field === "images" ? "images" : problem.field === "video" ? "video" : "copy",
          message: problem.message,
          fix:
            problem.field === "images"
              ? "Add it on the Images step."
              : problem.field === "video"
                ? "Set the YouTube video on the campaign."
                : "Edit it on the Ad copy step.",
        });
      }
      add({
        severity: "note",
        area: "structure",
        message:
          "Google's API cannot create a YouTube Video campaign, so this is a Demand Gen campaign shown on " +
          "YouTube only (in-stream, in-feed and Shorts). It bids to maximize CLICKS, not views or reach.",
      });
    } else if (input.campaignType === "local") {
      // THE SAME FUNCTION THE LAUNCH PLAN REFUSES WITH — text, business name and
      // every image's shape — so the screen and the server cannot disagree.
      for (const problem of validateLocalAssets(
        input.local ?? { headlines: [], longHeadlines: [], descriptions: [], businessName: null, images: [] },
      )) {
        add({
          severity: "blocker",
          area: problem.field === "images" ? "images" : "copy",
          message: problem.message,
          fix: problem.field === "images" ? "Add it on the Images step." : "Edit it on the Ad copy step.",
        });
      }
      add({
        severity: "note",
        area: "targeting",
        message:
          "Google takes your store locations from the Google Business Profile linked to this Google " +
          "Ads account. AutoAds AI checks that there is at least one when you launch, and does not " +
          "launch without one.",
      });
      add({
        severity: "note",
        area: "structure",
        message:
          "This campaign bids for your Google Ads account's own conversion goals. Store visits are " +
          "counted only if Google measures them for this account; calls and direction requests " +
          "count too where they are set up as goals.",
      });
    } else if (input.campaignType === "app") {
      // AN APP AD HAS ITS OWN LIMITS (2–5 headlines, 1–5 descriptions, 30/90
      // characters) — the SAME function the launch plan refuses with, so the
      // screen and the server cannot disagree.
      for (const problem of validateAppAd(input.headlines, input.descriptions)) {
        add({ severity: "blocker", area: "copy", message: problem.message, fix: "Edit the ad on the Ad copy step." });
      }
      for (const [index, line] of [...input.headlines, ...input.descriptions].entries()) {
        const prohibited = findProhibitedCharacters(line);
        if (prohibited.length > 0) {
          add({ severity: "blocker", area: "policy", message: `Line ${index + 1}: ${describeProhibitedCharacters(prohibited)}` });
        }
      }
      add({
        severity: "note",
        area: "copy",
        message:
          "This app ad is text only. Google builds the ad from your app's store listing and these " +
          "lines; it can show more formats when images or YouTube videos are added in Google Ads.",
      });
    } else {
      checkCopy(null, input.headlines, input.descriptions);
    }
  }

  // ── policy review ───────────────────────────────────────────────────────
  if (groupBased) {
    for (const group of input.adGroups) {
      // A group with no copy already has a blocker; a verdict about copy that
      // does not exist would be a second finding saying less.
      if (!group.copy) continue;
      // GATING. An ad group's own ad is the thing that will serve, so an
      // unresolved verdict on it BLOCKS the launch rather than noting it:
      // unreviewed, stale, still running and manual_review all mean nothing has
      // cleared the text that is about to go out. `needs_revision` (craft checks
      // only, no policy or truth problem) is a WARNING since 2026-12-16 and does
      // not block. Only a CURRENT `passed` verdict adds no finding at all.
      //
      // A review that could not run leaves the group's stored status where it
      // was — `unknown` for a group nobody has reviewed — so a provider
      // failure blocks through that same path rather than needing its own.
      checkPolicy(
        group.name,
        group.policyStatus ?? "unknown",
        group.reviewFreshness ?? "unreviewed",
        true,
      );
    }

    // The campaign's extensions are reviewed on their own and reported on their
    // own — a merchant who edited a sitelink has stale ASSETS and perfectly
    // current ad copy, and one combined verdict would send them re-reading
    // fifteen headlines nothing touched.
    //
    // NOT GATED, deliberately: extensions are optional (a campaign is valid
    // with none at all), so an unreviewed sitelink must not hold a launch the
    // ads themselves are ready for. Their status is still reported, and the
    // review UI still shows it beside the groups.
    if (input.assetReview && input.sitelinkCount + input.calloutCount + input.snippetCount > 0) {
      checkPolicy("campaign extensions", input.assetReview.status, input.assetReview.freshness);
    }
  } else {
    checkPolicy(null, input.policyStatus, undefined);
  }

  // ── extensions ──────────────────────────────────────────────────────────
  if (input.unapprovedAssetCount > 0) {
    add({
      severity: "note",
      area: "extensions",
      message:
        `${input.unapprovedAssetCount} generated ad extension` +
        `${input.unapprovedAssetCount === 1 ? " has" : "s have"} not been approved, so ` +
        `${input.unapprovedAssetCount === 1 ? "it" : "they"} will not be sent.`,
      fix: "Review and approve them, or leave them — the campaign launches either way.",
    });
  }
  if (input.sitelinkCount > 0 && input.sitelinkCount < 4) {
    add({
      severity: "note",
      area: "extensions",
      message:
        `You have ${input.sitelinkCount} sitelink${input.sitelinkCount === 1 ? "" : "s"}. ` +
        "Google needs four before it shows any of them, so these will not appear yet.",
    });
  }
  if (input.calloutCount > 0 && input.calloutCount < 4) {
    add({
      severity: "note",
      area: "extensions",
      message:
        `You have ${input.calloutCount} callout${input.calloutCount === 1 ? "" : "s"}. ` +
        "Google needs four before it shows any of them.",
    });
  }
  if (
    input.campaignType !== "shopping" &&
    input.campaignType !== "app" &&
    input.sitelinkCount === 0 &&
    input.calloutCount === 0 &&
    input.snippetCount === 0
  ) {
    add({
      severity: "note",
      area: "extensions",
      message:
        "This campaign has no ad extensions. It will run fine without them; they are the " +
        "cheapest way to make the ad bigger on the page.",
    });
  }

  // ── targeting ───────────────────────────────────────────────────────────
  if (input.locationCodes.length === 0) {
    add({
      severity: "blocker",
      area: "targeting",
      message:
        "No target market is set. A campaign is never given one by default — one serving in " +
        "the wrong country does not fail, it spends.",
      fix: "Choose the country or countries this campaign should serve in.",
    });
  } else {
    const named = input.locationCodes
      .map((code) => geoTargetName(code) ?? String(code))
      .join(", ");
    add({
      severity: "note",
      area: "targeting",
      message: `Serving in ${named}.`,
    });
  }

  add({
    severity: input.languageCodes.length === 0 ? "warning" : "note",
    area: "targeting",
    message: `Languages: ${describeLanguageChoice(input.languageCodes)}`,
    fix:
      input.languageCodes.length === 0
        ? "Choose the languages your ad copy is written in."
        : undefined,
  });

  // ── budget ──────────────────────────────────────────────────────────────
  if (input.budgetDailyMicros <= 0) {
    add({
      severity: "blocker",
      area: "budget",
      message: "No daily budget is set.",
    });
  }
  if (input.budgetVerdict) {
    add({
      severity: input.budgetVerdict.severity === "warning" ? "warning" : "note",
      area: "budget",
      message: input.budgetVerdict.message,
    });
  } else {
    // SILENCE BESIDE A FULL KEYWORD TABLE READS AS APPROVAL, which is the
    // failure the budget check exists to avoid — so when it could not produce a
    // verdict, the reason is named rather than left out.
    for (const blocker of input.budgetBlockers) {
      add({
        severity: "note",
        area: "budget",
        message: `No budget verdict yet: ${blocker}`,
      });
    }
  }

  // ── Merchant Center ─────────────────────────────────────────────────────
  if ((input.campaignType === "shopping" || input.campaignType === "pmax") && !input.merchantCenterId) {
    add({
      severity: "blocker",
      area: "merchant_center",
      message:
        `A ${input.campaignType === "shopping" ? "Shopping" : "Performance Max"} campaign shows ` +
        "products from a Merchant Center feed, and none is linked to this workspace.",
      fix: "Connect Merchant Center, or build a Search campaign instead.",
    });
  }

  // ── what will actually happen ───────────────────────────────────────────
  if (input.createdPaused) {
    add({
      severity: "note",
      area: "structure",
      message:
        "The campaign is created PAUSED. Nothing spends until you resume it, so you can check " +
        "everything in your Google Ads account first.",
    });
  }

  return sortFindings(findings);
}

const SEVERITY_ORDER: Readonly<Record<ReadinessSeverity, number>> = {
  blocker: 0,
  warning: 1,
  note: 2,
};

const AREA_ORDER: readonly ReadinessArea[] = [
  "structure",
  "keywords",
  "copy",
  "images",
  "video",
  "policy",
  "extensions",
  "targeting",
  "budget",
  "merchant_center",
];

function sortFindings(findings: readonly ReadinessFinding[]): ReadinessFinding[] {
  return [...findings].sort((a, b) => {
    const bySeverity = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (bySeverity !== 0) return bySeverity;
    return AREA_ORDER.indexOf(a.area) - AREA_ORDER.indexOf(b.area);
  });
}

function findDuplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    const key = value.trim().toLowerCase();
    if (!key) continue;
    if (seen.has(key)) duplicates.add(value.trim());
    seen.add(key);
  }
  return [...duplicates];
}

/** True when nothing in the review stops the launch. */
export function hasBlockers(findings: readonly ReadinessFinding[]): boolean {
  return findings.some((finding) => finding.severity === "blocker");
}

export interface ReadinessSummary {
  blockers: number;
  warnings: number;
  notes: number;
  /** The one-line verdict a button label or a banner can use. */
  headline: string;
}

/**
 * The one-line summary.
 *
 * States the NUMBER of warnings rather than hiding them behind "ready to
 * launch", because a merchant about to spend money is entitled to know that
 * three things were flagged even when none of them blocks.
 */
export function summarizeReadiness(findings: readonly ReadinessFinding[]): ReadinessSummary {
  const blockers = findings.filter((f) => f.severity === "blocker").length;
  const warnings = findings.filter((f) => f.severity === "warning").length;
  const notes = findings.filter((f) => f.severity === "note").length;

  const headline =
    blockers > 0
      ? `${blockers} thing${blockers === 1 ? "" : "s"} must be fixed before this can launch.`
      : warnings > 0
        ? `Ready to launch, with ${warnings} thing${warnings === 1 ? "" : "s"} worth a look first.`
        : "Ready to launch.";

  return { blockers, warnings, notes, headline };
}
