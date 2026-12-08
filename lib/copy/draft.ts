import { clampPhrase, clampToSentence } from "./phrase";
import {
  charLength,
  collapseWhitespace,
  maxCharsFor,
  MAX_DESCRIPTION_CHARS,
  MAX_HEADLINE_CHARS,
  type AssetField,
} from "./rsa";
import { describeProhibitedCharacters, findProhibitedCharacters } from "./ad-text-policy";

// ─────────────────────────────────────────────────────────────────────────────
// PREPARING A MODEL'S RSA DRAFT. **PURE.**
//
// This is the GENERATED-copy path and nothing else. Merchant-authored copy goes
// through `validateRsaAssets`, which refuses and never edits — the distinction
// `rsa.ts`'s header draws (D38), and it is not weakened here: everything below
// operates on text a model just produced, which this app owns and may correct.
//
// ── WHY IT IS A SEPARATE MODULE FROM `rsa.ts` ──
//
// `rsa.ts` is the shape contract shared by the editor, the launch gate and this
// file. Putting the retry-loop vocabulary (draft counts, per-line issue reasons,
// over-budget strategy) in it would make every caller of the validator import
// the generator's concerns. One file states what Google accepts; this one states
// what to do with a draft that does not.
//
// ── EXACTLY 15 AND 4, AND WHY THAT IS NOT A CONTRADICTION ──
//
// `MIN_HEADLINES` is 3 and stays 3: a merchant who writes eight good headlines
// has a valid ad and this app does not refuse it. GENERATION is held to a
// different bar — the reference's — because a generator that stops at eight is
// leaving free inventory on the table when the marginal cost of asking for
// fifteen is nothing. So `RSA_TARGET_*` are the generator's targets and the
// editor's minimums are untouched.
//
// ── OVER-BUDGET LINES ARE DROPPED, NOT CUT ──
//
// A word-boundary cut is how "Transparent Pricing, No" and "Senior Developers,
// Real" reached a live account in the reference: each ends on an ordinary
// content word, so every dangling-tail rule passes it, and each is half a
// thought. No word list fixes that. The drafter is therefore asked for MORE
// lines than are kept, and an over-budget headline is discarded whole.
// ─────────────────────────────────────────────────────────────────────────────

/** What generation aims for. Google's own maximums, asked for in full. */
export const RSA_TARGET_HEADLINES = 15;
export const RSA_TARGET_DESCRIPTIONS = 4;

/**
 * How many lines the DRAFTER is asked for, against the targets above.
 *
 * Margin, not surgery. A model keeps most headlines inside 30 characters and
 * overruns the rest by a few, and an over-budget line is DROPPED rather than
 * cut. Dropping without margin would simply starve the count and burn the retry
 * budget, so the drafter overdraws and the best 15 / 4 are kept.
 */
export const HEADLINE_DRAFT_COUNT = 30;
export const DESCRIPTION_DRAFT_COUNT = 8;

/**
 * What to do with a line the writer put OVER its budget.
 *
 * `"whole"` — never ship a fragment of a line the writer meant to finish. For a
 *   caller that asked for more lines than it needs and can retry: a HEADLINE is
 *   dropped, a DESCRIPTION falls back to the longest run of complete sentences
 *   and is dropped only when not even the first one fits.
 *
 * `"repair"` — clamp at the last word boundary and repair the tail. For a
 *   caller with no retry budget that must return something rather than nothing.
 */
export type OverBudgetStrategy = "whole" | "repair";

/**
 * One line the writer failed to deliver inside budget as a complete phrase.
 *
 * `index` is the position in the writer's ORIGINAL array, which is what the
 * retry prompt points at — not the position in the surviving set, which has
 * shifted.
 */
export interface LineIssue {
  field: AssetField;
  index: number;
  /** The text exactly as the writer returned it. */
  original: string;
  /** Length of `original` in code points, so feedback quotes the real overrun. */
  originalLength: number;
  /** The clamped result. Empty when nothing usable survived. */
  clamped: string;
  max: number;
  /**
   * `truncated`         — overran the budget.
   * `dangling`          — a trailing function word or punctuation was dropped.
   * `too_short`         — clamping left nothing usable; regenerate this line.
   * `duplicate`         — collided with an earlier line after clamping.
   * `prohibited_symbol` — a character Google's SYMBOLS policy rejects. DROPPED
   *   rather than stripped: silently editing a claim is not this layer's call,
   *   and dropping lowers the count, which the caller turns into a retry.
   * `used_elsewhere`    — another AD GROUP in this campaign already uses this
   *   exact line. Dropped for the same reason a duplicate is: two ad groups
   *   running one headline is the same ad twice on one budget.
   */
  reason:
    | "truncated"
    | "dangling"
    | "too_short"
    | "duplicate"
    | "prohibited_symbol"
    | "used_elsewhere";
}

export interface PreparedDraft {
  headlines: string[];
  descriptions: string[];
  /** Every line the writer got wrong, in original-array order. */
  issues: LineIssue[];
  /** Both fields reached their target count. */
  complete: boolean;
  /** Both targets reached AND no issue of any kind. */
  clean: boolean;
}

interface FieldResult {
  values: string[];
  issues: LineIssue[];
}

/** Normalised for comparison, the same way the within-set dedupe compares. */
export function lineKey(line: string): string {
  return collapseWhitespace(line).toLowerCase();
}

/**
 * Lines another ad group in this campaign already uses, as a lookup.
 *
 * A SET OF NORMALISED KEYS rather than the raw strings, so "Free Shipping" and
 * "free  shipping" are the same line — which is what makes this a real
 * constraint rather than one a different capitalisation walks straight past.
 */
export function unavailableLines(lines: readonly string[]): ReadonlySet<string> {
  return new Set(lines.map(lineKey).filter((line) => line.length > 0));
}

function prepareField(
  raw: readonly string[],
  field: AssetField,
  limit: number,
  strategy: OverBudgetStrategy,
  unavailable: ReadonlySet<string>,
): FieldResult {
  const max = maxCharsFor(field);
  const issues: LineIssue[] = [];
  const values: string[] = [];
  const seen = new Set<string>();

  raw.forEach((entry, index) => {
    const original = typeof entry === "string" ? collapseWhitespace(entry) : "";
    const overBudget = charLength(original) > max;

    // Under `"whole"` an over-budget line is never cut down to size. A headline
    // is dropped outright; a description is first pulled back to a sentence
    // boundary and dropped only if none fits.
    //
    // A sentence clamp keeping only a SHORT opening sentence is technically
    // complete and still a bad description: the writer meant to say much more,
    // and 39 of 90 characters is a wasted line rather than a tight one. A
    // `"whole"` caller has margin, so below half the budget it asks for another.
    const sentenceClamped = strategy === "whole" && overBudget && field === "description";
    const sentence = sentenceClamped ? clampToSentence(original, max) : original;
    const candidate = sentenceClamped && charLength(sentence) * 2 < max ? "" : sentence;
    const dropWhole =
      strategy === "whole" && overBudget && (field === "headline" || candidate.length === 0);

    const clamp = dropWhole
      ? { text: "", truncated: true, repaired: false, incomplete: true, reason: "truncated" as const }
      : clampPhrase(candidate, max);

    const base = {
      field,
      index,
      original,
      originalLength: charLength(original),
      clamped: clamp.text,
      max,
    } as const;

    if (clamp.incomplete || clamp.text.length === 0) {
      issues.push({ ...base, reason: clamp.reason ?? "too_short" });
      return;
    }

    // Google's editorial SYMBOLS policy, checked on the FINAL text — the exact
    // characters a mutate would carry. Checking the original instead would
    // reject a line whose symbol the clamp had already removed.
    if (findProhibitedCharacters(clamp.text).length > 0) {
      issues.push({ ...base, reason: "prohibited_symbol" });
      return;
    }

    // Dedupe on the final, complete text — Google refuses duplicates, and two
    // headlines identical for their first 30 characters ARE the same headline.
    const key = lineKey(clamp.text);

    // ANOTHER AD GROUP'S LINE, checked BEFORE the within-set dedupe because it
    // is an absolute constraint rather than a relative one: this line is
    // unavailable however few of them survive. Dropped whole, exactly like a
    // duplicate — which lowers the count, which the caller turns into a retry
    // with this line named. The drafter over-draws 30 headlines for 15, so
    // losing a few to a sibling usually still fills the set.
    if (unavailable.has(key)) {
      issues.push({ ...base, reason: "used_elsewhere" });
      return;
    }

    if (seen.has(key)) {
      issues.push({ ...base, reason: "duplicate" });
      return;
    }
    seen.add(key);

    // `overBudget` rather than `clamp.truncated`: under `"whole"` a description
    // reaches `clampPhrase` already pulled back to a sentence boundary, so the
    // clamp itself sees text that fits. The writer still overran, and the retry
    // prompt has to be told or it never learns the real budget.
    if (overBudget || clamp.truncated || clamp.repaired) {
      issues.push({ ...base, reason: overBudget || clamp.truncated ? "truncated" : "dangling" });
    }

    values.push(clamp.text);
  });

  return { values: values.slice(0, limit), issues };
}

/**
 * Clamp → repair → dedupe a model's draft, reporting every deviation.
 *
 * NOTHING IS INVENTED. A set that comes back short stays short and says so; the
 * caller retries or refuses. Padding to fifteen would put a headline in front of
 * a searcher that nobody wrote.
 */
export function prepareDraft(
  raw: { headlines?: readonly string[]; descriptions?: readonly string[] },
  options: {
    overBudget?: OverBudgetStrategy;
    /**
     * Lines another ad group already uses, per field. Checked as normalised
     * keys, so case and spacing cannot smuggle a sibling's line back in.
     */
    unavailable?: { headlines?: ReadonlySet<string>; descriptions?: ReadonlySet<string> };
  } = {},
): PreparedDraft {
  const strategy = options.overBudget ?? "whole";
  const none: ReadonlySet<string> = new Set();
  const headlines = prepareField(
    raw.headlines ?? [],
    "headline",
    RSA_TARGET_HEADLINES,
    strategy,
    options.unavailable?.headlines ?? none,
  );
  const descriptions = prepareField(
    raw.descriptions ?? [],
    "description",
    RSA_TARGET_DESCRIPTIONS,
    strategy,
    options.unavailable?.descriptions ?? none,
  );

  const issues = [...headlines.issues, ...descriptions.issues];
  const complete =
    headlines.values.length === RSA_TARGET_HEADLINES &&
    descriptions.values.length === RSA_TARGET_DESCRIPTIONS;

  return {
    headlines: headlines.values,
    descriptions: descriptions.values,
    issues,
    complete,
    clean: complete && issues.length === 0,
  };
}

/**
 * One line of retry feedback per failed line, quoting the ACTUAL length the
 * writer produced so it learns the real budget rather than being told an
 * already-clamped stump is "truncated".
 */
export function describeLineIssues(issues: readonly LineIssue[]): string[] {
  return issues.map((issue) => {
    const label = issue.field;
    const n = issue.index + 1;
    switch (issue.reason) {
      case "truncated":
        return (
          `${label} ${n} "${issue.original}" is ${issue.originalLength} characters and the ` +
          `limit is ${issue.max}. Rewrite it to fit naturally in ${issue.max}; do not chop the end off.`
        );
      case "dangling":
        return (
          `${label} ${n} "${issue.original}" ends on an incomplete thought. Rewrite it as a ` +
          `finished phrase within ${issue.max} characters.`
        );
      case "too_short":
        return (
          `${label} ${n} "${issue.original}" could not be salvaged into a complete phrase ` +
          `within ${issue.max} characters. Write a shorter, self-contained one.`
        );
      case "duplicate":
        return `${label} ${n} "${issue.original}" duplicates another ${label}. Make a genuinely different point.`;
      case "prohibited_symbol":
        return (
          `${label} ${n} "${issue.original}" contains ` +
          `${describeProhibitedCharacters(findProhibitedCharacters(issue.clamped || issue.original))} ` +
          "Rewrite it in plain text — spell the idea out in words instead."
        );
      case "used_elsewhere":
        return (
          `${label} ${n} "${issue.original}" is ALREADY USED by another ad group in this ` +
          "campaign. Write a different one that makes a point specific to this ad group's own " +
          "theme — the same line in two ad groups is the same ad twice on one budget."
        );
    }
  });
}

/**
 * Deterministic guard against the "headline = keyword" failure mode.
 *
 * A headline that is just a keyword phrase ("canvas wall art", "shopify
 * developer india") is a search query with no persuasive value, and real
 * advertisers never ship copy like it. The prompt says so; this drops it anyway,
 * because a prompt instruction is something a model can ignore.
 *
 * Only an EXACT match to a whole keyword is stripped — a headline that weaves a
 * keyword into a fuller phrase is exactly what good copy does and is untouched.
 */
export function stripKeywordVerbatim(
  headlines: readonly string[],
  keywords: readonly string[],
): string[] {
  const set = new Set(keywords.map((k) => k.trim().toLowerCase()).filter(Boolean));
  if (set.size === 0) return [...headlines];
  return headlines.filter((h) => !set.has(collapseWhitespace(h).toLowerCase()));
}

export interface MergedLines {
  lines: string[];
  /** Which indexes in the result are the human's, for the next round trip. */
  editedIndexes: number[];
  /** Edits that could not be kept, so the caller can say so rather than hide it. */
  dropped: string[];
}

/**
 * Puts a human's own lines back into a freshly generated set.
 *
 * ── WHY REGENERATION DOES NOT SIMPLY WIN ──
 *
 * `AdCopy.editedHeadlineIndexes` exists, in its own words, "so regeneration
 * never overwrites their work". Without this function that field is a record of
 * something the app then does anyway: a merchant who rewrites headline 3 and
 * presses Regenerate loses it with no warning and no copy of it anywhere.
 *
 * ── WHAT IS PRESERVED, AND WHAT IS NOT ──
 *
 * An edited line is restored AT ITS OWN INDEX, displacing the generated line
 * there. It is dropped only when it would DUPLICATE another line in the set —
 * Google refuses duplicates, so keeping both would cost the whole ad — and a
 * dropped edit is reported rather than silently discarded.
 *
 * An index beyond the new set is ignored: the merchant's line has nowhere to go,
 * and appending it would change the count the generator just satisfied.
 */
export function mergeEditedLines(
  generated: readonly string[],
  previous: readonly string[],
  editedIndexes: readonly number[],
): MergedLines {
  const lines = [...generated];
  const kept: number[] = [];
  const dropped: string[] = [];

  for (const index of [...new Set(editedIndexes)].sort((a, b) => a - b)) {
    const edit = collapseWhitespace(previous[index] ?? "");
    if (!edit || index < 0 || index >= lines.length) {
      if (edit) dropped.push(edit);
      continue;
    }
    const collides = lines.some((line, i) => i !== index && line.toLowerCase() === edit.toLowerCase());
    if (collides) {
      dropped.push(edit);
      continue;
    }
    lines[index] = edit;
    kept.push(index);
  }

  return { lines, editedIndexes: kept, dropped };
}

/**
 * Which lines of a submitted set are a human's own work.
 *
 * DERIVED FROM THE TEXT, NOT TAKEN FROM THE CLIENT. The editor could send a
 * list, but then the record of "what a person wrote" would be whatever the
 * browser claimed — and any client that forgot the field would quietly turn the
 * protection off, which is exactly the state this field was in before: stored,
 * documented, and never populated by anything.
 *
 * A line counts as edited when it differs from what was previously stored at
 * that index, or when it was already recorded as edited and has not changed
 * back. Reverting a line to the generated wording clears its flag, which is
 * right: it is the model's line again.
 */
export function deriveEditedIndexes(
  next: readonly string[],
  previous: readonly string[],
  alreadyEdited: readonly number[] = [],
): number[] {
  // An index already recorded STAYS recorded. The stored text at that index is
  // the human's own, so a later save that changes nothing would otherwise
  // "diff clean" and quietly drop the flag that protects their line.
  const edited = new Set(alreadyEdited.filter((index) => index >= 0 && index < next.length));

  next.forEach((line, index) => {
    const before = previous[index];
    // A line beyond the previous set is one the human added — unless there was
    // no previous set at all, in which case they typed the whole thing.
    const changed =
      before === undefined ? true : collapseWhitespace(before) !== collapseWhitespace(line);
    if (changed) edited.add(index);
  });

  return [...edited].sort((a, b) => a - b);
}

/** The budget for a field, re-exported so the prompt builder has one source. */
export { MAX_HEADLINE_CHARS, MAX_DESCRIPTION_CHARS };
