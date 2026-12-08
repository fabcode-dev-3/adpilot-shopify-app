import type { KeywordVerdict } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT A MERCHANT'S TICK MEANS. **PURE — no I/O, no clock, no DB.**
//
// The classifier proposes a launch set; the merchant decides it. This module is
// the one place that says what ticking and unticking a keyword DO, because the
// answer is not "set a boolean" — it is three fields that must move together:
//
//   enabled        what the launch actually reads (`launchableScope`)
//   verdict        what the table shows, and what the ad-group counts read
//   excludeReason  the classifier's explanation, which stops being true the
//                  moment a human overrules it
//
// ── WHY ALL THREE, AND NOT JUST `enabled` ──
//
// The reference moved `passedFilter` on its own first, and the row ticked while
// the ad group above it still read "0 included" — because that count reads the
// STATUS, not the flag. It shipped the fix as a comment in a click handler. The
// same rule here is a function with tests, because "these three fields move
// together" is a rule about the data, not about a button.
//
// Leaving a stale `excludeReason` on a keyword a human has just included is the
// same bug wearing different clothes: the table would show an included keyword
// beside a sentence explaining why it was dropped.
//
// ── UNTICKING IS `review`, NOT `exclude` ──
//
// `exclude` is the CLASSIFIER'S verdict and carries its reason. A merchant who
// unticks a keyword has not said "this is junk", they have said "not this time",
// and recording that as the classifier's own conclusion would put words in the
// model's mouth — and would survive into the next analysis run as though it had
// been measured.
// ─────────────────────────────────────────────────────────────────────────────

/** One row as the selection UI holds it. A subset of the stored keyword. */
export interface SelectableKeyword {
  _id: string;
  text: string;
  enabled: boolean;
  verdict: KeywordVerdict | null;
  excludeReason: string | null;
  isSeed?: boolean;
}

/** The update `setKeywordInclusion` takes, for one row. */
export interface InclusionUpdate {
  _id: string;
  enabled: boolean;
  /** `null` means LEAVE THE VERDICT ALONE — see `inclusionUpdateFor`. */
  verdict: KeywordVerdict | null;
  excludeReason: string | null;
}

/**
 * The fields that must move together when a human ticks or unticks.
 *
 * `excludeReason` is cleared in BOTH directions: it is the classifier's
 * explanation of its own verdict, and a human decision replaces that verdict
 * either way.
 *
 * ── A ROW THAT HAS NEVER BEEN CLASSIFIED KEEPS ITS NULL VERDICT ──
 *
 * This is not a nicety. `unclassifiedScope` in `keyword-source.ts` selects rows
 * by `verdict: null`, so writing ANY verdict onto a never-analyzed keyword
 * removes it from the analysis queue permanently: Analyze then reports "nothing
 * left to classify" and the row keeps an em dash in every score column forever.
 *
 * Found in the browser, not in a test: ticking "select all" and unticking it
 * again wrote `include` then `review` across four freshly-typed keywords, and
 * the next Analyze run classified none of them.
 *
 * So the tick governs `enabled` — which is what launches — and only ADJUSTS a
 * verdict that already exists. The two are independent when the classifier has
 * no opinion yet, which is also the honest reading: a merchant saying "launch
 * this" is not a statement about what the model would have scored it.
 */
export function inclusionUpdateFor(
  id: string,
  enabled: boolean,
  currentVerdict: KeywordVerdict | null | undefined,
): InclusionUpdate {
  return {
    _id: id,
    enabled,
    // `processing` is a claim in flight, not a conclusion, so it is left alone
    // too — overwriting it would free a row another batch is working on.
    verdict:
      currentVerdict === null || currentVerdict === undefined || currentVerdict === "processing"
        ? null
        : enabled
          ? "include"
          : "review",
    excludeReason: null,
  };
}

/**
 * The updates for a whole selection change, with rows that already hold the
 * target state left out.
 *
 * Not an optimisation. A no-op write still bumps the row and still counts as a
 * modification, so "select all" on an already-complete selection would report
 * hundreds of changes and tell the merchant something happened when nothing did.
 */
export function inclusionUpdatesFor(
  rows: readonly SelectableKeyword[],
  ids: readonly string[],
  enabled: boolean,
): InclusionUpdate[] {
  const wanted = new Set(ids);
  return rows
    .filter((row) => wanted.has(row._id) && row.enabled !== enabled)
    .map((row) => inclusionUpdateFor(row._id, enabled, row.verdict));
}

/** Apply a selection change locally, so the table matches what was persisted. */
export function applySelection<T extends SelectableKeyword>(
  rows: readonly T[],
  ids: readonly string[],
  enabled: boolean,
): T[] {
  const changed = new Set(ids);
  return rows.map((row) => {
    if (!changed.has(row._id)) return row;
    const update = inclusionUpdateFor(row._id, enabled, row.verdict);
    return {
      ...row,
      enabled,
      // `null` from the update means "unchanged", so the row keeps the verdict
      // it had — exactly what the server did.
      verdict: update.verdict ?? row.verdict,
      excludeReason: null,
    };
  });
}

export interface SelectionCounts {
  total: number;
  selected: number;
  include: number;
  review: number;
  exclude: number;
  unclassified: number;
}

/**
 * What the header reports.
 *
 * `selected` reads `enabled` and NOTHING ELSE, because `enabled` is what the
 * launch reads. Deriving it from the verdict instead would let the number on
 * screen and the set that actually launches disagree — which is the failure the
 * whole module exists to prevent.
 */
export function selectionCounts(rows: readonly SelectableKeyword[]): SelectionCounts {
  const counts: SelectionCounts = {
    total: rows.length,
    selected: 0,
    include: 0,
    review: 0,
    exclude: 0,
    unclassified: 0,
  };
  for (const row of rows) {
    if (row.enabled) counts.selected += 1;
    if (row.verdict === "include") counts.include += 1;
    else if (row.verdict === "review") counts.review += 1;
    else if (row.verdict === "exclude") counts.exclude += 1;
    else counts.unclassified += 1;
  }
  return counts;
}

/**
 * The keywords the ad-group planner will actually receive.
 *
 * MIRRORS `launchableScope` IN `keyword-source.ts` — `enabled: true` and not a
 * seed — and is the handoff this batch exists to make honest: what the merchant
 * ticked is what gets grouped, and what gets grouped is what launches. If that
 * filter ever changes, this function is the second place to change and the test
 * that pins them together is the thing that says so.
 */
export function launchableIds(rows: readonly SelectableKeyword[]): string[] {
  return rows.filter((row) => row.enabled && row.isSeed !== true).map((row) => row._id);
}

/** Whether every selectable row is already selected — the header checkbox. */
export function allSelected(rows: readonly SelectableKeyword[]): boolean {
  const selectable = rows.filter((row) => row.isSeed !== true);
  return selectable.length > 0 && selectable.every((row) => row.enabled);
}

// ─────────────────────────────────────────────────────────────────────────────
// MAY THE MERCHANT LEAVE THIS STEP YET. **PURE.**
//
// "Continue to ad copy" sits directly under the ad groups now, which is early
// enough on the page that it is the first thing a merchant reaches for — so it
// has to refuse while the step is unfinished, and SAY WHY. A control that is
// dead with nothing explaining it is the state this codebase keeps removing.
//
// Returns the blocking sentence, or null when the step is genuinely done.
// ─────────────────────────────────────────────────────────────────────────────

export interface ContinueReadiness {
  /** A classification run is in flight right now. */
  analyzing: boolean;
  /** The last run ended in a stated failure rather than completing. */
  failed: boolean;
  /** Keywords in the table. */
  total: number;
  /** Keywords with no verdict yet. */
  unclassified: number;
  /** Keywords ticked and launchable — what `launchableIds` counts. */
  launchable: number;
  /**
   * Ad groups that hold at least one SELECTED keyword. A merchant who has chosen
   * a group has decided what to launch with, so leftover unanalyzed keywords or
   * an earlier failed run no longer hold the step back. Optional: omitted means
   * "no group selected", which keeps the original rules.
   */
  selectedGroups?: number;
}

/**
 * Ids of keywords the merchant ticked that no analysis has scored yet (verdict is
 * not include / review / exclude — i.e. none, or still claimed by a run). These
 * carry no ad group of their own, so Continue leaves them out of the ad groups
 * and asks the merchant first.
 */
export function selectedUnanalyzedIds(rows: readonly SelectableKeyword[]): string[] {
  return rows
    .filter((r) => r.enabled && r.verdict !== "include" && r.verdict !== "review" && r.verdict !== "exclude")
    .map((r) => r._id);
}

/** Distinct ad groups that contain at least one selected (launchable) keyword. */
export function selectedGroupCount(
  rows: ReadonlyArray<SelectableKeyword & { adGroupName?: string | null }>,
): number {
  const ids = new Set(launchableIds(rows));
  const names = new Set<string>();
  for (const r of rows) {
    if (ids.has(r._id) && r.adGroupName && r.adGroupName.trim()) names.add(r.adGroupName.trim());
  }
  return names.size;
}

export function continueBlockedReason(input: ContinueReadiness): string | null {
  // Ordered by what a merchant should do NEXT, so the sentence is the
  // instruction rather than a list of everything that is not yet true.
  if (input.analyzing) {
    return "Analysis is still running — this opens once every keyword has been scored.";
  }
  if (input.total === 0) {
    return "Add keywords first, then analyze them.";
  }
  // A selected ad group is the merchant's decision to move on.
  if ((input.selectedGroups ?? 0) > 0 && input.launchable > 0) {
    return null;
  }
  if (input.unclassified > 0) {
    return (
      `${input.unclassified.toLocaleString("en-US")} keyword` +
      `${input.unclassified === 1 ? " is" : "s are"} not analyzed yet — run the analysis to finish.`
    );
  }
  if (input.failed) {
    return "The last analysis did not finish. Run it again before moving on.";
  }
  if (input.launchable === 0) {
    return "No keyword is selected, so this campaign would launch with nothing. Tick at least one.";
  }
  return null;
}

/**
 * How many rows are CLAIMED by an analysis batch right now (verdict "processing").
 * After a page reload this is the only sign that a run started before the reload is
 * still working on the server, so the page can say so instead of looking idle.
 */
export function processingCount(rows: readonly { verdict: string | null }[]): number {
  return rows.filter((row) => row.verdict === "processing").length;
}
