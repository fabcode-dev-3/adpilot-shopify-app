import type { KeywordMatchType, KeywordVerdict } from "../domain/vocabulary";
import { buildPhraseScorer, phraseSet } from "./phrase-match";

// ─────────────────────────────────────────────────────────────────────────────
// HOW APPROVED KEYWORDS BECOME THE AD GROUPS A LAUNCH CREATES. **PURE.**
//
// The launch builder, the review screen and the "add an ad group to a live
// campaign" flow all have to answer this, and in the reference they had two
// copies of the rule — `launch-summary.ts` even documented the duplication
// ("deliberately the same rule as campaign/launch/route.ts"). Two spellings of
// one rule is how a review screen comes to promise a structure the launch does
// not build.
//
// ── THE "GENERAL" BUG THIS FIXES ──
//
// The rule used to be `groupName?.trim() || "General"`, so any approved keyword
// the classifier returned WITHOUT a group fell into a bucket named "General" —
// and because a bucket becomes a real Google ad group with its own ad, campaigns
// got a third ad group nobody asked for. Measured on the reference's live
// account: one campaign with "Conversion Optimization Services" (18 keywords) and
// "Shopify Development Services" (20) also had a "General" holding exactly two —
// "magento 1 to shopify migration" and "magento migration shopify". Reported from
// the browser as "I have only 2 ad groups, why does Google show 3?".
//
// Each of those keywords is real and wanted; none needed an ad group of its own,
// and each obviously belongs to a group that already exists. So an ungrouped
// keyword now JOINS the named group its text best matches, scored with the shared
// `phrase-match` scorer.
//
// ── WHAT IT STILL REFUSES TO DO ──
//
// A keyword matching NOTHING stays in the fallback group. It is NOT forced into
// the biggest group: a keyword in an ad group whose ad is about something else is
// worse than a small honest group, and the whole point of an ad group is that the
// ad matches the search.
// ─────────────────────────────────────────────────────────────────────────────

/** The bucket an ungrouped keyword lands in when nothing better fits. */
export const FALLBACK_AD_GROUP = "General";

/**
 * Google's own ad-group name limit. Enforced here so an over-long name is refused
 * with a sentence rather than by a mutate error after the merchant pressed
 * Create.
 */
export const AD_GROUP_NAME_MAX = 255;

/**
 * Most ad groups one launch creates.
 *
 * A PRODUCT LIMIT, not Google's — Google allows 20,000 per campaign. A campaign
 * with thirty ad groups needs thirty ads written and thirty landing pages chosen,
 * and a merchant who has reviewed none of them has not reviewed the campaign.
 */
export const MAX_AD_GROUPS_PER_LAUNCH = 20;

/** Fewest keywords an ad group is worth creating for. */
export const MIN_KEYWORDS_PER_AD_GROUP = 1;

/**
 * Ad-group names compared for duplication.
 *
 * Case- and whitespace-insensitive, because Google treats "SEO Services" and "seo
 * services" as two ad groups while a merchant reading the list sees one name
 * twice — and two ad groups with the same apparent name in one campaign compete
 * with each other in the auction. Normalising here means the form and the server
 * refuse the same pairs.
 */
export function normalizeAdGroupName(raw: string | null | undefined): string {
  return (raw ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

export type AdGroupNameProblem = "empty" | "too_long" | "duplicate";

export const AD_GROUP_NAME_MESSAGES: Readonly<Record<AdGroupNameProblem, string>> = {
  empty: "An ad group needs a name.",
  too_long: `Google caps an ad group name at ${AD_GROUP_NAME_MAX} characters.`,
  duplicate:
    "This campaign already has an ad group with that name. Google treats two ad " +
    "groups with the same name as separate ad groups that then compete with each " +
    "other in the auction.",
};

/** Validates one proposed name against the names already in the campaign. */
export function adGroupNameProblem(
  name: string,
  existing: readonly string[],
): AdGroupNameProblem | null {
  const trimmed = name.trim();
  if (!trimmed) return "empty";
  // Code points, not UTF-16 units — the same rule `lib/copy/rsa.ts` applies to
  // headline length, and for the same reason: a merchant naming an ad group in
  // Devanagari or with an emoji must not be told it is over a limit it is not.
  if ([...trimmed].length > AD_GROUP_NAME_MAX) return "too_long";
  const key = normalizeAdGroupName(trimmed);
  if (existing.some((other) => normalizeAdGroupName(other) === key)) return "duplicate";
  return null;
}

export interface GroupableKeyword {
  text: string;
  /** The group the classifier named, when it named one. */
  adGroupName?: string | null;
}

/**
 * Assigns every approved keyword to the ad group it will launch in.
 *
 * 1. Keywords the classifier named a group for keep it.
 * 2. An UNGROUPED keyword joins the named group its text best matches, scored
 *    with the shared `phrase-match` scorer — the same one that picks a landing
 *    page and ranks products for ad copy. "magento 1 to shopify migration" shares
 *    "shopify" with "Shopify Development Services" and nothing with "Conversion
 *    Optimization Services", so it lands in the former instead of founding a
 *    group of its own.
 * 3. A keyword matching NOTHING stays in `FALLBACK_AD_GROUP`.
 * 4. When NO named group exists at all, everything goes to one fallback group.
 *
 * Returns groups in FIRST-SEEN ORDER, which is what keeps the primary ad group
 * stable across a re-plan — a reconcile matches extra groups by name.
 */
export function groupKeywordsForLaunch<T extends GroupableKeyword>(
  keywords: readonly T[],
): Array<[string, T[]]> {
  const named = new Map<string, T[]>();
  const ungrouped: T[] = [];

  for (const keyword of keywords) {
    const group = keyword.adGroupName?.trim();
    if (group) {
      if (!named.has(group)) named.set(group, []);
      named.get(group)!.push(keyword);
    } else {
      ungrouped.push(keyword);
    }
  }

  if (named.size === 0) {
    return keywords.length > 0 ? [[FALLBACK_AD_GROUP, [...keywords]]] : [];
  }

  if (ungrouped.length > 0) {
    const groupNames = [...named.keys()];

    // EXACTLY ONE named group: there is no choice to make, so nothing is scored.
    //
    // Not merely a shortcut — scoring here CANNOT work. The generic-phrase rule
    // zeroes any phrase carried by more than half the candidates, and with a
    // single group name every phrase in it is carried by 100% of them, so every
    // keyword would score 0 and land in a fallback group beside the one real one.
    // That is the exact annoyance this module exists to remove, and
    // discrimination is meaningless with one option.
    if (groupNames.length === 1) {
      named.get(groupNames[0])!.push(...ungrouped);
      return [...named.entries()];
    }

    // Scored against the GROUP NAMES, so a word common to every group name (the
    // "Services" in "Shopify Development Services" and "Conversion Optimization
    // Services") is generic here and distinguishes nothing — which is exactly
    // what the scorer's generic rule is for.
    const namePhrases = groupNames.map((name) => phraseSet([name]));
    const scorer = buildPhraseScorer(namePhrases);
    const leftovers: T[] = [];

    for (const keyword of ungrouped) {
      const keywordPhrases = phraseSet([keyword.text]);
      let bestIndex = -1;
      let bestScore = 0;
      groupNames.forEach((_, index) => {
        const { score } = scorer.match(keywordPhrases, namePhrases[index]);
        if (score > bestScore) {
          bestScore = score;
          bestIndex = index;
        }
      });
      if (bestIndex >= 0) named.get(groupNames[bestIndex])!.push(keyword);
      else leftovers.push(keyword);
    }

    if (leftovers.length > 0) named.set(FALLBACK_AD_GROUP, leftovers);
  }

  return [...named.entries()];
}

/** Just the ad group names a launch will create, in the order it creates them. */
export function adGroupNamesForLaunch(
  keywords: readonly GroupableKeyword[],
): string[] {
  return groupKeywordsForLaunch(keywords).map(([name]) => name);
}

// ─────────────────────────────────────────────────────────────────────────────
// THE REVIEWABLE PLAN
//
// `groupKeywordsForLaunch` answers "which group does this keyword go in".
// `planAdGroups` turns that into the thing a merchant is shown BEFORE anything
// reaches Google: named groups, with their keywords, their match types, and the
// reasons for anything that was refused.
// ─────────────────────────────────────────────────────────────────────────────

export interface PlannableKeyword extends GroupableKeyword {
  _id: string;
  matchType: KeywordMatchType;
  verdict?: KeywordVerdict | null;
  enabled: boolean;
  priorityScore?: number | null;
  landingPageUrl?: string | null;
}

export interface PlannedAdGroup {
  name: string;
  position: number;
  keywords: PlannableKeyword[];
  /**
   * The Final URL every ad in this group points at, when one was resolved.
   *
   * Null is not an error and is not defaulted here: the campaign's own landing
   * page is the fallback, and applying it in the planner would hide from the
   * review screen which groups actually got a page of their own.
   */
  finalUrl: string | null;
}

export type PlanRefusal =
  | { kind: "too_many_groups"; count: number; max: number; message: string }
  | { kind: "name_problem"; name: string; problem: AdGroupNameProblem; message: string };

export interface AdGroupPlan {
  groups: PlannedAdGroup[];
  /** Non-empty means the plan is NOT launchable as it stands. */
  refusals: PlanRefusal[];
  /** Keywords excluded from every group, with why. Reported, never dropped. */
  ungrouped: PlannableKeyword[];
}

/**
 * Builds the reviewable plan from the enabled keywords.
 *
 * ONLY ENABLED KEYWORDS FORM GROUPS. A reserved keyword keeps its `adGroupName`
 * so ticking it later drops it straight into the right group, but it does not
 * cause a group to exist — otherwise a campaign gets an ad group containing
 * nothing that will launch, which Google accepts and which then serves no ads.
 *
 * The refusals are returned rather than thrown so the review screen can show all
 * of them at once. A caller that ignores them and launches anyway is refused
 * again by the plan builder; this is the layer that can explain.
 */
export function planAdGroups(keywords: readonly PlannableKeyword[]): AdGroupPlan {
  const enabled = keywords.filter((keyword) => keyword.enabled);
  const grouped = groupKeywordsForLaunch(enabled);
  const refusals: PlanRefusal[] = [];

  if (grouped.length > MAX_AD_GROUPS_PER_LAUNCH) {
    refusals.push({
      kind: "too_many_groups",
      count: grouped.length,
      max: MAX_AD_GROUPS_PER_LAUNCH,
      message:
        `This plan has ${grouped.length} ad groups, and this app launches at most ` +
        `${MAX_AD_GROUPS_PER_LAUNCH} at once. Each ad group needs its own ad and its own ` +
        "landing page, so a campaign with more than that is one nobody has reviewed. " +
        "Merge some groups, or launch a second campaign.",
    });
  }

  const seen: string[] = [];
  const groups: PlannedAdGroup[] = grouped.map(([name, members], index) => {
    const problem = adGroupNameProblem(name, seen);
    if (problem) {
      refusals.push({
        kind: "name_problem",
        name,
        problem,
        message: AD_GROUP_NAME_MESSAGES[problem],
      });
    }
    seen.push(name);
    return {
      name: name.trim(),
      position: index,
      keywords: members,
      // The first non-null page any member resolved. Deliberately not a vote or
      // an average: a landing page is one URL, and picking the most common of
      // several would silently send a group somewhere a minority of its keywords
      // named. `lib/keywords/landing-page.ts` is what resolves it properly.
      finalUrl: members.find((k) => k.landingPageUrl)?.landingPageUrl ?? null,
    };
  });

  return {
    groups,
    refusals,
    ungrouped: keywords.filter((keyword) => !keyword.enabled),
  };
}

/** True when the plan can be sent as it stands. */
export function isSendablePlan(plan: AdGroupPlan): boolean {
  return plan.refusals.length === 0 && plan.groups.length > 0;
}
