import type { KeywordPriority, KeywordVerdict } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT AN AD GROUP CARD SAYS. **PURE — no clock, no I/O, no React.**
//
// The bucketing key is the CLASSIFIER'S OWN `adGroupName`, assigned during
// analysis in the same call that assigns the verdict and the score. Bucketing
// by that field is not a second taxonomy: it is displaying the one the server
// already decided, which is what the launch builds from. There is no grouping
// rule here, no merging, no naming — a group exists because the classifier
// named it, and the NUMBER OF GROUPS IS WHATEVER THE CLASSIFICATION PRODUCED.
//
// This was inline in `AdGroupsPanel`, which meant the counts a merchant reads
// were unreachable from a test. It is the panel's own arithmetic moved, not a
// new rule: every predicate below is the one the panel already used, and the
// one the reference's own panel uses.
//
// ── WHY `included` COUNTS `enabled`, NOT `verdict === "include"` ──
//
// "Included" on this card means "in the campaign", and what launches is
// `enabled`. A merchant who ticks a reserve keyword has put it in the campaign
// whatever the classifier thought of it, and a count reading the verdict would
// go on saying it is held back. The reference had to fix exactly this.
//
// ── EXCLUDE IS THE ONLY THING A GROUP TICK LEAVES ALONE ──
//
// `toggleableIds` is the set a group checkbox acts on, and it is the same
// predicate `review` is counted with, so the number on the card and the rows
// the tick moves cannot disagree.
// ─────────────────────────────────────────────────────────────────────────────

/** The name a keyword with no classifier group carries; never shown as a group. */
export const UNGROUPED = "Ungrouped";

/** Rendered in this order, which is the classifier's own priority ladder. */
export const AD_GROUP_PRIORITIES = ["critical", "high", "medium", "low"] as const;

/** The least a row must carry to be summarised. The panel's rows carry more. */
export interface GroupedKeyword {
  _id: string;
  enabled: boolean;
  verdict: KeywordVerdict | null;
  priorityLabel: KeywordPriority | null;
  /** The group the classifier named, when it named one. */
  adGroupName: string | null;
}

export interface AdGroupSummary<T extends GroupedKeyword> {
  name: string;
  /** Every keyword the classifier put in this group, in the order given. */
  keywords: T[];
  /** In the campaign — counted on `enabled`, which is what launches. */
  included: number;
  /** Held back but still addable: not enabled, and not excluded. */
  review: number;
  /** The classifier's own refusals. A group tick never moves these. */
  excluded: number;
  /** Counts per priority over the classifier's INCLUDE verdicts. */
  priorityCounts: Record<KeywordPriority, number>;
  /** True when any keyword in the group is in the campaign. */
  selected: boolean;
  /** What a group checkbox acts on — everything except the excluded. */
  toggleableIds: string[];
}

/**
 * One card per ad group the classification actually produced.
 *
 * Rows the classifier never grouped are left out entirely rather than gathered
 * into a pseudo-group: the reference does the same, and an "Ungrouped" card
 * invites ticking a group that does not exist on the campaign.
 *
 * Order is FIRST-SEEN, so the cards do not reshuffle under a merchant when one
 * keyword's verdict changes.
 */
export function summarizeAdGroups<T extends GroupedKeyword>(
  rows: readonly T[],
): AdGroupSummary<T>[] {
  const buckets = new Map<string, T[]>();

  for (const row of rows) {
    const name = row.adGroupName?.trim();
    if (!name || name === UNGROUPED) continue;
    const bucket = buckets.get(name);
    if (bucket) bucket.push(row);
    else buckets.set(name, [row]);
  }

  return [...buckets.entries()].map(([name, keywords]) => {
    const priorityCounts: Record<KeywordPriority, number> = {
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
    };
    for (const keyword of keywords) {
      // Over the classifier's own INCLUDE verdicts: these badges describe what
      // the analysis judged worth buying, not what the merchant has ticked.
      if (keyword.verdict === "include" && keyword.priorityLabel) {
        priorityCounts[keyword.priorityLabel] += 1;
      }
    }

    const toggleable = keywords.filter((keyword) => keyword.verdict !== "exclude");

    return {
      name,
      keywords,
      included: keywords.filter((keyword) => keyword.enabled).length,
      review: toggleable.filter((keyword) => !keyword.enabled).length,
      excluded: keywords.filter((keyword) => keyword.verdict === "exclude").length,
      priorityCounts,
      selected: keywords.some((keyword) => keyword.enabled),
      toggleableIds: toggleable.map((keyword) => keyword._id),
    };
  });
}

/** How many of the groups have at least one keyword in the campaign. */
export function selectedAdGroupCount<T extends GroupedKeyword>(
  groups: readonly AdGroupSummary<T>[],
): number {
  return groups.filter((group) => group.selected).length;
}
