import { isWordVariant } from "../keywords/phrase-match";
import { containsPhrase, normalizeTerm } from "../keywords/term-text";

// ─────────────────────────────────────────────────────────────────────────────
// THE BUSINESS'S OWN WORDS — the only vocabulary a structured snippet value may
// use. **PURE.**
//
// A structured snippet is Google showing a searcher a LIST OF WHAT YOU STOCK or
// WHAT YOU DO. An invented value is therefore not a stylistic slip: it is an ad
// promising a category the click cannot deliver. The reference shipped
// "Trip Posters" for a store whose real collection is "Travel Posters", plus
// "Handmade Pottery" and "Silk Tapestry" for a business that sells neither.
//
// ── WORD-LEVEL, NOT EXACT-MATCH, AND THAT IS THE DESIGN ──
//
// A good snippet legitimately rewords a category — "Mithila Painting" from a
// catalogue of "Madhubani Art" — so demanding an exact title would throw away
// most real values. What it may NOT do is introduce a word the business never
// uses. So every WORD of a value has to appear somewhere in the business's own
// text, and plural forms go through `isWordVariant` because a catalogue says
// "print" while a snippet says "Prints".
//
// ── ABSENCE OF EVIDENCE IS NOT EVIDENCE OF INVENTION ──
//
// An empty vocabulary accepts everything. A Workspace whose crawl found no
// catalogue metadata must not have every snippet silently deleted by a check
// with nothing to check against — that would present "we know nothing" as "you
// made this up".
//
// The helpers are the project's existing ones (`isWordVariant`, `containsPhrase`,
// `normalizeTerm`). A second normalizer here is how two parts of one app come to
// disagree about whether "how to" is store language.
// ─────────────────────────────────────────────────────────────────────────────

export interface VocabularySource {
  /** Product or service names the crawl found. */
  name?: string | null;
  /**
   * The DESCRIPTION is part of the vocabulary, and that is a measured choice in
   * the reference: names alone rejected real wording from the merchant's own
   * product copy while still blocking every invented value, because ordinary
   * marketing prose does not contain "trip", "pottery" or "tapestry" either.
   */
  description?: string | null;
  /** A declared category — a product type, a service line. */
  category?: string | null;
}

export interface StoreVocabulary {
  /**
   * Every word the business says anywhere, descriptions included. The evidence
   * for "is this real language from this business".
   */
  words: Set<string>;
  /**
   * NAMES and CATEGORIES only — no descriptions.
   *
   * A separate set because the two questions need different evidence. "Does this
   * business ever say this word" wants the prose; "is this one of its own
   * product terms" must not, or ordinary English in a description lets a
   * negative keyword like "how to" count as catalogue language on the strength
   * of "how" and "to".
   */
  catalogueWords: Set<string>;
  /**
   * The business's own category NAMES, deduplicated and in source order. These
   * are what a snippet should be built FROM, and what the prompt is shown.
   */
  labels: string[];
}

/** Lowercased alphabetic words of two characters or more. */
function words(text: string | null | undefined): string[] {
  return (text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1);
}

export function buildStoreVocabulary(
  sources: readonly VocabularySource[],
  extraLabels: readonly string[] = [],
): StoreVocabulary {
  const vocabulary = new Set<string>();
  const catalogueWords = new Set<string>();
  const labels: string[] = [];
  const seenLabels = new Set<string>();

  const addLabel = (raw: string | null | undefined) => {
    const label = (raw ?? "").replace(/\s+/g, " ").trim();
    if (!label) return;
    const key = label.toLowerCase();
    if (seenLabels.has(key)) return;
    seenLabels.add(key);
    labels.push(label);
  };

  const addCatalogue = (text: string | null | undefined) => {
    for (const word of words(text)) {
      vocabulary.add(word);
      catalogueWords.add(word);
    }
  };

  for (const source of sources) {
    // NAMES feed the word set but are never labels: "Cosmic Ganesha Abstract
    // Art" is one artwork, not a category a shopper browses.
    addCatalogue(source.name);
    for (const word of words(source.description)) vocabulary.add(word);
    addCatalogue(source.category);
    addLabel(source.category);
  }

  // A confirmed niche, or an ad group's own theme name — categories the business
  // has in its structure rather than in a product row.
  for (const label of extraLabels) {
    addCatalogue(label);
    addLabel(label);
  }

  return { words: vocabulary, catalogueWords, labels };
}

/**
 * Whether every word of a value is one this business actually uses.
 *
 * An empty vocabulary returns TRUE — see the header.
 */
export function isStoreGroundedValue(value: string, vocabulary: StoreVocabulary): boolean {
  if (vocabulary.words.size === 0) return true;
  const parts = words(value);
  if (parts.length === 0) return false;
  const known = [...vocabulary.words];
  return parts.every(
    (part) => vocabulary.words.has(part) || known.some((word) => isWordVariant(part, word)),
  );
}

/**
 * The negative keyword a piece of text matches, or null.
 *
 * Phrase containment on normalized text, so "wallpaper" does not fire on the
 * negative "wall" while "free wallpaper download" does fire on "wallpaper
 * download". The one implementation of that containment is
 * `keywords/term-text.ts`'s, reused rather than rewritten.
 */
export function matchesNegativeKeyword(
  text: string,
  negatives: readonly string[],
): string | null {
  const haystack = normalizeTerm(text);
  if (!haystack) return null;
  for (const negative of negatives) {
    const phrase = normalizeTerm(negative);
    if (phrase && containsPhrase(haystack, phrase)) return negative;
  }
  return null;
}

/**
 * The negatives whose words this business's OWN text never uses.
 *
 * ── WHY THE LIST IS FILTERED AT ALL ──
 *
 * Campaign negatives are chosen to keep the wrong SEARCHER out, and they are
 * routinely words the business itself uses about its own offer. A live example:
 * a store's negatives include "free" while its single strongest verified callout
 * is "Free replacement if damaged". Forbidding the drafter every negative would
 * delete the business's best true claims.
 *
 * So only negatives that are FOREIGN to this business — no word of which appears
 * in its product or policy text — are handed to the drafter as terms to avoid.
 * The rest are left to the keyword layer, which is where they belong.
 */
export function storeForeignNegatives(
  negatives: readonly string[],
  vocabulary: StoreVocabulary,
  policyText = "",
): string[] {
  const policyWords = new Set(words(policyText));
  const out: string[] = [];
  const seen = new Set<string>();

  for (const negative of negatives) {
    const parts = words(negative);
    if (parts.length === 0) continue;
    const familiar = parts.some(
      (part) => vocabulary.catalogueWords.has(part) || policyWords.has(part),
    );
    if (familiar) continue;
    const key = negative.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(negative.trim());
  }

  return out;
}
