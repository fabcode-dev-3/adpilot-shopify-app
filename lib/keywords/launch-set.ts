import type { KeywordPriority, KeywordVerdict } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// THE LAUNCH SET — how many keywords actually go live. **PURE.**
//
// WHY THIS EXISTS
//
// A classifier's `include` verdict answers "is this keyword worth buying at
// all". It does NOT answer "should this be in the first campaign", and the two
// are not the same question. On a real 300-keyword research run the reference's
// classifier returned 201 `INCLUDE`. Launching 201 keywords on a new account
// splits the daily budget roughly two hundred ways, which starves every one of
// them of the click volume Smart Bidding needs to learn anything, and leaves the
// merchant with 201 rows to review before they can press Continue.
//
// So classification stays exactly as it is — every keyword keeps its verdict, its
// score, its funnel stage and its ad group — and this module decides which of the
// included keywords start ENABLED.
//
// NOTHING IS DISCARDED. Keywords past the cap become `review` with an explicit
// reason saying they are held in reserve, so they stay in the table, stay
// searchable, keep their score and grouping, and are one click from being added.
// Demoting them to `exclude` would have been wrong: these are good keywords that
// lost a ranking, not keywords judged unfit.
//
// WHY THE CAP LIVES HERE AND NOT IN EACH RESEARCH PATH
//
// It is applied by the shared analysis driver at the moment classification
// completes, so it governs all four sources identically. A cap that only trimmed
// one source would mean the same 300 keywords launch differently depending on
// where they came from.
// ─────────────────────────────────────────────────────────────────────────────

/** Fill up to at least this many when the top tiers are thin. */
export const LAUNCH_SET_TARGET_MIN = 20;

/** Never start more than this many keywords enabled. */
export const LAUNCH_SET_MAX = 25;

/** Reason stored on a keyword held back from the initial launch set. */
export const RESERVE_REASON =
  `Held in reserve — scored below the top ${LAUNCH_SET_MAX} for the initial launch set. ` +
  "Tick it to add it.";

export interface LaunchCandidate {
  _id: string;
  text: string;
  verdict?: KeywordVerdict | null;
  priorityScore?: number | null;
  priorityLabel?: KeywordPriority | null;
  avgMonthlySearches?: number | null;
}

export interface LaunchSelection<T extends LaunchCandidate> {
  /** Keywords that start enabled. */
  include: T[];
  /** Include-worthy keywords held back as `review`. Never discarded. */
  reserve: T[];
}

/** Tiers are ordered; `low` is deliberately absent — it never launches by default. */
const TIER_1: readonly KeywordPriority[] = ["critical", "high"];
const TIER_2: readonly KeywordPriority[] = ["medium"];

/**
 * Deterministic ranking: score, then volume, then keyword text.
 *
 * The final tiebreak on the text matters — a classifier assigns the same score to
 * near-identical phrases ("abstract wall art living room" and "abstract wall art
 * for living room" both scored 82 on the reference's live run) — and without it
 * the launch set would differ between two runs over identical data.
 *
 * Exported because the launch review screen lists "top keywords" and must rank
 * them the same way the launch set was picked. Two orderings of the same rows
 * would show the merchant keywords the campaign did not choose.
 */
export function compareByLaunchRank(a: LaunchCandidate, b: LaunchCandidate): number {
  const score = (b.priorityScore ?? 0) - (a.priorityScore ?? 0);
  if (score !== 0) return score;
  const volume = (b.avgMonthlySearches ?? 0) - (a.avgMonthlySearches ?? 0);
  if (volume !== 0) return volume;
  return a.text.localeCompare(b.text);
}

/**
 * Splits the classified included keywords into the launch set and the reserve.
 *
 * Only rows the classifier marked `include` are considered — `review` and
 * `exclude` rows are not inputs here and are left exactly as classified. Passing
 * the whole keyword set in is safe and is what the caller does.
 *
 * Tier 1 (critical + high) fills first, up to `LAUNCH_SET_MAX`. If that leaves
 * fewer than `LAUNCH_SET_TARGET_MIN` — a narrow catalogue, or a market where
 * nothing scored highly — the best medium keywords top it up to the minimum.
 * `low` is never selected: a campaign padded to twenty with keywords the scorer
 * put in its bottom band is worse than a campaign of twelve good ones.
 */
export function selectLaunchSet<T extends LaunchCandidate>(
  rows: readonly T[],
): LaunchSelection<T> {
  const candidates = rows
    .filter((row) => row.verdict === "include")
    .slice()
    .sort(compareByLaunchRank);

  const inTier = (row: T, tier: readonly KeywordPriority[]) =>
    row.priorityLabel != null && tier.includes(row.priorityLabel);

  const include: T[] = [];

  for (const row of candidates) {
    if (include.length >= LAUNCH_SET_MAX) break;
    if (inTier(row, TIER_1)) include.push(row);
  }

  if (include.length < LAUNCH_SET_TARGET_MIN) {
    for (const row of candidates) {
      if (include.length >= LAUNCH_SET_TARGET_MIN) break;
      if (inTier(row, TIER_2)) include.push(row);
    }
  }

  const chosen = new Set(include.map((row) => row._id));
  return { include, reserve: candidates.filter((row) => !chosen.has(row._id)) };
}

/**
 * The verdict a keyword must carry once the merchant has ticked or unticked it.
 *
 * `enabled` is what actually launches; `verdict` is what the UI counts and
 * labels. The reference let them disagree, and that was the whole bug: ticking a
 * held-in-reserve keyword set the launch flag and left the verdict at `REVIEW`,
 * so the ad group went on reporting "0 included" for a keyword that WAS in the
 * campaign, and the row went on saying "Held in reserve" underneath it. A
 * merchant cannot act on a screen that contradicts what it just did.
 *
 * So the tick is the decision and the verdict follows it. Promoting from
 * `exclude` is included deliberately: a merchant who explicitly ticks an excluded
 * keyword is overriding the classifier on purpose, and leaving it excluded would
 * hide their own choice from every count on the page.
 */
export function verdictForInclusion(enabled: boolean): Extract<
  KeywordVerdict,
  "include" | "review"
> {
  return enabled ? "include" : "review";
}

/**
 * The stale `excludeReason` that must be cleared alongside a promotion.
 *
 * `RESERVE_REASON` says "scored below the top 25". That is true of the launch set
 * and NOT true of a keyword the merchant has since added, and leaving the
 * sentence there is the same contradiction one level down. Returning `null`
 * rather than `undefined` because the caller writes it into a `$set`, where
 * `undefined` would leave the old value in place.
 */
export function excludeReasonForInclusion(enabled: boolean): string | null {
  return enabled ? null : RESERVE_REASON;
}

/**
 * What the merchant is told about the split.
 *
 * Stated as a positive fact about the reserve rather than as a warning. Nothing
 * went wrong: research found more good keywords than one campaign should start
 * with, which is the outcome the research is for.
 */
export function describeLaunchSet(selection: LaunchSelection<LaunchCandidate>): string {
  const { include, reserve } = selection;
  if (include.length === 0) {
    // BOTH LISTS ARE DRAWN FROM THE `include` VERDICT ONLY, so an empty reserve
    // beside an empty launch set means there were no candidates at all — the
    // classifier judged nothing here worth bidding on. That is a different fact
    // from "candidates existed and none ranked", and it has a different fix.
    //
    // Saying "no keyword scored highly enough" for it sends a merchant looking
    // for a threshold to lower, when what actually happened is that every
    // keyword was excluded as irrelevant to their store — usually a keyword set
    // imported for a different business.
    if (reserve.length === 0) {
      return (
        "No keyword was judged worth bidding on, so none starts enabled. Every keyword " +
        "was excluded or held for review — open a few rows to see the reason given. If " +
        "they describe a different business to yours, research or import keywords for " +
        "this store instead."
      );
    }
    return (
      "No keyword scored highly enough to start enabled. Every classified keyword is " +
      "still in the table with its score — tick the ones you want to launch with."
    );
  }
  if (reserve.length === 0) {
    return `All ${include.length} of the keywords worth bidding on will start enabled.`;
  }
  return (
    `${include.length} keywords will start enabled. The other ${reserve.length} are held ` +
    "in reserve with their scores intact — tick any of them to add it."
  );
}
