// ─────────────────────────────────────────────────────────────────────────────
// RESPONSIVE SEARCH AD ASSET RULES.
//
// Google's constraints on an RSA, and the reason this is a module rather than a
// few inline `.slice(0, 30)` calls: the mutate that creates a Search ad is the
// LAST step of a launch, so an asset Google refuses fails a launch the merchant
// has already approved. Every rule below is enforced before the copy is stored
// AND again before the mutate, because the two happen at different times and
// copy can be edited in between.
//
//   headlines     3–15, each ≤ 30 characters
//   descriptions  2–4,  each ≤ 90 characters
//   no duplicates within a field (Google rejects them)
//   no `!` in a headline; at most one `!` overall in descriptions
//
// THE LIMITS ARE COUNTED IN CHARACTERS, AND THAT IS SUBTLER THAN IT LOOKS.
// Google counts a "character" as a Unicode code point, not a UTF-16 code unit —
// so an emoji or a Devanagari conjunct that `"".length` counts as 2 counts as 1
// or 2 depending on which unit you use. `[...text].length` is the code-point
// count and is what this module uses. Getting it wrong the other way would
// silently over-truncate copy for a merchant advertising in Hindi, which is
// exactly the Workspace shape this product is being built for.
//
// TRUNCATION IS A LAST RESORT AND IS ALWAYS REPORTED. The reference clamps
// silently (`clampText`), which is defensible for PMax assets it generates
// itself and wrong for a headline a merchant wrote and approved: they should be
// told their text was shortened, not discover it in their live ad. So
// `prepareRsaAssets` reports every change and `validateRsaAssets` refuses
// rather than fixing.
//
// PURE. No I/O, no clock, no Google import.
// ─────────────────────────────────────────────────────────────────────────────

export const MAX_HEADLINE_CHARS = 30;
export const MAX_DESCRIPTION_CHARS = 90;
export const MIN_HEADLINES = 3;
export const MAX_HEADLINES = 15;
export const MIN_DESCRIPTIONS = 2;
export const MAX_DESCRIPTIONS = 4;

/**
 * Code POINTS, not UTF-16 units. See the header — this is the difference
 * between correct and quietly-wrong for any non-Latin script.
 */
export function charLength(text: string): number {
  return [...text].length;
}

/** Truncate to a code-point count without splitting a surrogate pair. */
export function truncateChars(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : points.slice(0, max).join("");
}

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export type AssetField = "headline" | "description";

export function maxCharsFor(field: AssetField): number {
  return field === "headline" ? MAX_HEADLINE_CHARS : MAX_DESCRIPTION_CHARS;
}

export type AssetProblem =
  | { kind: "empty"; index: number; field: AssetField }
  | { kind: "too_long"; index: number; field: AssetField; length: number; max: number }
  | { kind: "duplicate"; index: number; field: AssetField }
  | { kind: "banned_character"; index: number; field: AssetField; character: string }
  | { kind: "too_few"; field: AssetField; count: number; min: number }
  | { kind: "too_many"; field: AssetField; count: number; max: number };

/**
 * A merchant-readable sentence for a problem.
 *
 * One function, so the message a form shows and the message a refused launch
 * gives are the same string — the same discipline `lib/google-ads/availability.ts`
 * follows for its reasons.
 */
export function describeProblem(problem: AssetProblem): string {
  const label = problem.field === "headline" ? "Headline" : "Description";
  switch (problem.kind) {
    case "empty":
      return `${label} ${problem.index + 1} is blank.`;
    case "too_long":
      return `${label} ${problem.index + 1} is ${problem.length} characters; Google allows ${problem.max}.`;
    case "duplicate":
      return `${label} ${problem.index + 1} repeats an earlier one — Google refuses duplicates.`;
    case "banned_character":
      return `${label} ${problem.index + 1} contains "${problem.character}", which Google does not allow here.`;
    case "too_few":
      return `Google needs at least ${problem.min} ${problem.field}s; there ${problem.count === 1 ? "is" : "are"} ${problem.count}.`;
    case "too_many":
      return `Google allows at most ${problem.max} ${problem.field}s; there are ${problem.count}.`;
  }
}

/**
 * Every problem with a set of assets, or an empty list.
 *
 * RETURNS ALL PROBLEMS, not the first. A merchant fixing copy should see
 * everything wrong at once rather than resubmitting fifteen times, and a launch
 * gate should be able to list them.
 */
export function validateRsaAssets(input: {
  headlines: readonly string[];
  descriptions: readonly string[];
}): AssetProblem[] {
  return [
    ...validateField(input.headlines, "headline"),
    ...validateField(input.descriptions, "description"),
  ];
}

function validateField(assets: readonly string[], field: AssetField): AssetProblem[] {
  const problems: AssetProblem[] = [];
  const max = maxCharsFor(field);
  const min = field === "headline" ? MIN_HEADLINES : MIN_DESCRIPTIONS;
  const maxCount = field === "headline" ? MAX_HEADLINES : MAX_DESCRIPTIONS;

  if (assets.length < min) {
    problems.push({ kind: "too_few", field, count: assets.length, min });
  }
  if (assets.length > maxCount) {
    problems.push({ kind: "too_many", field, count: assets.length, max: maxCount });
  }

  // Case-insensitive: Google treats "Free Shipping" and "free shipping" as the
  // same asset, so keeping both is a rejection rather than variety.
  const seen = new Set<string>();

  assets.forEach((asset, index) => {
    const text = collapseWhitespace(asset);

    if (text.length === 0) {
      problems.push({ kind: "empty", index, field });
      return;
    }

    const length = charLength(text);
    if (length > max) {
      problems.push({ kind: "too_long", index, field, length, max });
    }

    // `!` is refused in a headline outright. In a description Google allows
    // one; enforcing "at most one per description" is stricter than the API and
    // matches its policy guidance, so a compliant ad is never rejected.
    const exclamations = (text.match(/!/g) ?? []).length;
    if (field === "headline" && exclamations > 0) {
      problems.push({ kind: "banned_character", index, field, character: "!" });
    } else if (field === "description" && exclamations > 1) {
      problems.push({ kind: "banned_character", index, field, character: "!" });
    }

    const key = text.toLowerCase();
    if (seen.has(key)) {
      problems.push({ kind: "duplicate", index, field });
    }
    seen.add(key);
  });

  return problems;
}

export interface PreparedAssets {
  headlines: string[];
  descriptions: string[];
  /** What was changed, so the merchant can be told rather than discovering it. */
  changes: { field: AssetField; index: number; from: string; to: string; why: string }[];
  /** What was removed entirely — a duplicate or a blank. */
  removed: { field: AssetField; original: string; why: string }[];
  /** Problems that CANNOT be fixed automatically. Non-empty means: refuse. */
  unresolved: AssetProblem[];
}

/**
 * Make a best effort at a sendable asset set, reporting every change.
 *
 * FOR GENERATED COPY, NOT FOR MERCHANT-EDITED COPY. Truncating text a human
 * wrote and approved is the behaviour this module's header argues against, so
 * the launch path validates and refuses; this exists for the AI-generation path,
 * where a model returning a 34-character headline should not fail a pipeline.
 *
 * `unresolved` is what it could not fix — too few assets is the main one,
 * because inventing a headline to reach the minimum would be fabricating copy.
 */
export function prepareRsaAssets(input: {
  headlines: readonly string[];
  descriptions: readonly string[];
}): PreparedAssets {
  const changes: PreparedAssets["changes"] = [];
  const removed: PreparedAssets["removed"] = [];

  const fix = (assets: readonly string[], field: AssetField): string[] => {
    const max = maxCharsFor(field);
    const maxCount = field === "headline" ? MAX_HEADLINES : MAX_DESCRIPTIONS;
    const out: string[] = [];
    const seen = new Set<string>();

    for (const asset of assets) {
      const collapsed = collapseWhitespace(asset);

      if (collapsed.length === 0) {
        removed.push({ field, original: asset, why: "blank" });
        continue;
      }

      // `!` stripped rather than the asset dropped: the words are still the
      // merchant's, and dropping a headline changes what the ad can say.
      let text = field === "headline" ? collapsed.replace(/!/g, "") : collapsed;
      text = collapseWhitespace(text);
      if (text !== collapsed) {
        changes.push({ field, index: out.length, from: collapsed, to: text, why: "removed !" });
      }

      if (charLength(text) > max) {
        const truncated = truncateChars(text, max).trim();
        changes.push({
          field,
          index: out.length,
          from: text,
          to: truncated,
          why: `shortened to Google's ${max}-character limit`,
        });
        text = truncated;
      }

      if (text.length === 0) {
        removed.push({ field, original: asset, why: "nothing left after cleanup" });
        continue;
      }

      const key = text.toLowerCase();
      if (seen.has(key)) {
        removed.push({ field, original: asset, why: "duplicate" });
        continue;
      }
      seen.add(key);

      if (out.length >= maxCount) {
        removed.push({ field, original: asset, why: `over Google's limit of ${maxCount}` });
        continue;
      }

      out.push(text);
    }

    return out;
  };

  const headlines = fix(input.headlines, "headline");
  const descriptions = fix(input.descriptions, "description");

  return {
    headlines,
    descriptions,
    changes,
    removed,
    // Re-validated, so `unresolved` is what genuinely remains — never a
    // hand-maintained second opinion about what `fix` managed.
    unresolved: validateRsaAssets({ headlines, descriptions }),
  };
}

/** True when this set can be sent to Google as-is. */
export function isSendable(input: {
  headlines: readonly string[];
  descriptions: readonly string[];
}): boolean {
  return validateRsaAssets(input).length === 0;
}
