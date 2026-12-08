import { phrasesOf, termWords } from "./term-text";

// ─────────────────────────────────────────────────────────────────────────────
// "WHICH OF THESE CANDIDATES IS THIS TEXT ABOUT?" — one scorer. **PURE.**
//
// Three features ask it. The ad-group planner assigns an ungrouped keyword to
// the group it best matches. The landing-page resolver picks ONE product page for
// one ad group. The copy prompt picks the most relevant products out of a hundred
// for a whole keyword set. Different questions and different tie-breaks, but the
// same scoring, and this file is the one implementation of it.
//
// It exists as its own module because the reference's second caller was written
// without it and immediately reproduced, verbatim, both defects the first had
// already fixed.
//
// ── DEFECT 1: A CATEGORY PHRASE OUTSCORING THE ACTUAL SUBJECT ──
//
// On a live 113-product catalogue "wall art" appears in only 6 product names —
// most titles just end in "Art" — so BY FREQUENCY it looks like a distinguishing
// phrase, and six unrelated "… Wall Art" products outscored "Ganesha Blessing
// Canvas Art" for the ad group "Ganesha Canvas & Wall Art". The merchant had
// already told us the category; words that describe every product must not be
// allowed to pick one. Hence TWO independent generic rules — frequency AND the
// store's own category vocabulary — because neither derives from the other.
//
// ── DEFECT 2: ONE OVERLAP COUNTED THREE TIMES ──
//
// The 1..3-word phrase sets of a two-word overlap contain "wall", "art" and
// "wall art", and scoring all three counts one match three times. Hence
// `withoutSubPhrases`.
//
// ── AND ONE MORE THE REFERENCE FOUND LATER ──
//
// `matchedWords` — the coverage tie-break's numerator — used to count matched
// phrases that happened to be single words, taken AFTER sub-phrase collapsing had
// already folded those words into the longer phrase containing them. So a
// candidate matching a 2-gram reported ZERO matched words, and coverage came out
// 0 exactly when the match was strongest: for the ad group "Web Development
// Services", both "WEB DEVELOPMENT" and "PYTHON DEVELOPMENT SERVICES" scored 7.82
// with `matchedWords: 0`, the tie fell through to alphabetical order, and the ad
// group landed on the Python page. Counting is now done THROUGH multi-word
// matches.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Share of the candidate set a phrase may appear in before it stops
 * distinguishing one candidate from another.
 *
 * On the reference's live catalogue "art" appears in 99% of product names and
 * "wall art" in 97% of the ad-group names, so matching on either picks an
 * essentially random candidate.
 */
export const GENERIC_PHRASE_MAX_SHARE = 0.5;

/** Every 1..3-word phrase across some text, PER STRING (no cross-string joins). */
export function phraseSet(sources: readonly (string | null | undefined)[]): Set<string> {
  const out = new Set<string>();
  for (const source of sources) {
    const text = (source ?? "").trim();
    if (!text) continue;
    for (const phrase of phrasesOf(termWords(text))) out.add(phrase);
  }
  return out;
}

/** Every word the store uses to describe its whole catalogue. */
export function categoryWords(
  terms: readonly (string | null | undefined)[] | null | undefined,
): Set<string> {
  const out = new Set<string>();
  for (const term of terms ?? []) {
    for (const word of termWords((term ?? "").trim())) out.add(word);
  }
  return out;
}

/**
 * Drops any matched phrase contained inside another matched phrase.
 *
 * See DEFECT 2 in the header: without this the overlapping n-grams of ONE overlap
 * are all counted.
 */
export function withoutSubPhrases(matched: readonly string[]): string[] {
  return matched.filter(
    (phrase) =>
      !matched.some((other) => other !== phrase && ` ${other} `.includes(` ${phrase} `)),
  );
}

/**
 * Shortest word that may act as a stem, and the most extra characters a variant
 * may carry.
 *
 * Deliberately tight: "ganesh"/"ganesha" and "print"/"prints" match, while
 * "art"/"artisan" (stem too short) and "canvas"/"canvasboard" (suffix too long)
 * do not. Widening either number turns this into fuzzy matching, which would let
 * a theme claim a candidate it has nothing to do with.
 */
export const MIN_VARIANT_STEM = 5;
export const MAX_VARIANT_SUFFIX = 2;

/** Whether two words are the same word, allowing a short trailing difference. */
export function isWordVariant(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return (
    short.length >= MIN_VARIANT_STEM &&
    long.length - short.length <= MAX_VARIANT_SUFFIX &&
    long.startsWith(short)
  );
}

/**
 * The theme's phrases plus any CANDIDATE vocabulary word that is a variant of one
 * of them.
 *
 * Exists for a single measured case: the reference's live store has a collection
 * titled "Lord Ganesh" and the ad group is "Ganesha Canvas & Wall Art".
 * `ganesh` and `ganesha` are the same word and matched nothing, so the group
 * landed on "The Indian Canvas" — matched on the word "canvas". Across all eleven
 * live ad groups this changes exactly that one outcome and leaves the other ten
 * byte-identical, which is why it is a prefix rule and not a stemmer.
 *
 * Expansion is driven by the CANDIDATES' vocabulary, never the other way round:
 * only words the candidates actually use can enter the theme, so this cannot
 * invent a match against a word nothing carries.
 */
export function expandWithVariants(
  theme: ReadonlySet<string>,
  vocabulary: Iterable<string>,
): Set<string> {
  const words = [...theme].filter((phrase) => !phrase.includes(" "));
  if (words.length === 0) return new Set(theme);
  const out = new Set(theme);
  for (const candidate of vocabulary) {
    if (candidate.includes(" ") || out.has(candidate)) continue;
    if (words.some((word) => isWordVariant(word, candidate))) out.add(candidate);
  }
  return out;
}

export interface PhraseMatch {
  /** Weight of the overlap. */
  score: number;
  /**
   * How many of the candidate's distinctive single words the theme accounted for
   * — the numerator of the "how fully does this theme cover the candidate"
   * tie-break, against `distinctiveWords` as the denominator. Counted THROUGH
   * multi-word matches; see the header.
   */
  matchedWords: number;
}

export interface PhraseScorer {
  /** Weight of the overlap between one candidate's phrases and the theme. */
  match(candidatePhrases: ReadonlySet<string>, themePhrases: ReadonlySet<string>): PhraseMatch;
  /** Whether a phrase is too common (or too category-ish) to distinguish anything. */
  isGeneric(phrase: string): boolean;
  /** Distinctive single words a candidate carries — the denominator for coverage. */
  distinctiveWords(candidatePhrases: ReadonlySet<string>): number;
}

/**
 * A scorer calibrated against THIS candidate set.
 *
 * Two independent reasons a phrase scores nothing, and both are needed:
 *
 *   - it appears in more than `GENERIC_PHRASE_MAX_SHARE` of the candidates, or
 *   - it is made only of words from the store's own category vocabulary.
 *
 * The second cannot be derived from the first — see DEFECT 1 in the header.
 *
 * Surviving phrases are weighted `words × ln(candidates ÷ candidates carrying
 * it)`, so a rarer phrase and a longer overlap both count for more.
 */
export function buildPhraseScorer(
  candidatePhrases: readonly ReadonlySet<string>[],
  categoryTerms?: readonly (string | null | undefined)[] | null,
): PhraseScorer {
  const total = candidatePhrases.length;
  const documentFrequency = new Map<string, number>();
  for (const phrases of candidatePhrases) {
    for (const phrase of phrases) {
      documentFrequency.set(phrase, (documentFrequency.get(phrase) ?? 0) + 1);
    }
  }
  const category = categoryWords(categoryTerms);
  const genericAbove = total * GENERIC_PHRASE_MAX_SHARE;

  const isGeneric = (phrase: string) =>
    (documentFrequency.get(phrase) ?? 0) > genericAbove ||
    (category.size > 0 && phrase.split(" ").every((word) => category.has(word)));

  const weight = (phrase: string) =>
    phrase.split(" ").length *
    Math.log(Math.max(1, total) / Math.max(1, documentFrequency.get(phrase) ?? 1));

  return {
    isGeneric,
    match(phrases, theme) {
      const hits: string[] = [];
      for (const phrase of phrases) {
        if (isGeneric(phrase) || !theme.has(phrase)) continue;
        hits.push(phrase);
      }
      const kept = withoutSubPhrases(hits);
      // Every distinctive single word the kept phrases cover, deduped — including
      // the words INSIDE a matched multi-word phrase. Restricted to words the
      // candidate carries as distinctive single words, so this stays the exact
      // numerator for `distinctiveWords`.
      const covered = new Set<string>();
      for (const phrase of kept) {
        for (const word of phrase.split(" ")) {
          if (phrases.has(word) && !isGeneric(word)) covered.add(word);
        }
      }
      return {
        score: kept.reduce((sum, phrase) => sum + weight(phrase), 0),
        matchedWords: covered.size,
      };
    },
    distinctiveWords(phrases) {
      let count = 0;
      for (const phrase of phrases) {
        if (phrase.includes(" ") || isGeneric(phrase)) continue;
        count += 1;
      }
      return count;
    },
  };
}

/**
 * Words a category label may carry and still be treated AS a category label for
 * relevance scoring. Three.
 *
 * WHY THIS IS A GUARD AND NOT A TRIM. Category words score ZERO — they describe
 * the whole catalogue, so they cannot distinguish one candidate from another.
 * Feeding an ENUMERATION in wipes out exactly the words that do distinguish.
 * Measured on the reference's live agency store, with the category set to "seo
 * paid marketing and ecommerce web development services", the ad group "SEO
 * Services" resolved to the product "Local SEO" instead of "SEO SERVICES", and
 * "Ecommerce Development Services" to "MAGENTO" instead of "ECOMMERCE
 * DEVELOPMENT". With the label refused, both resolve correctly.
 *
 * "canvas wall art" is a label; the eight-word niche a services business falls
 * back to is an enumeration, not a label.
 */
export const MAX_CATEGORY_LABEL_WORDS = 3;

/** The value when it reads as a category label, else null — never a truncation. */
export function categoryLabelOrNull(raw: string | null | undefined): string | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  return value.split(/\s+/).length <= MAX_CATEGORY_LABEL_WORDS ? value : null;
}
