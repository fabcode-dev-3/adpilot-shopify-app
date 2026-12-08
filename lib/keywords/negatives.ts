import type { KeywordMatchType } from "../domain/vocabulary";
import { containsPhrase, normalizeTerm } from "./term-text";
import { normalizeKeywordText, rejectionFor, REJECTION_MESSAGES } from "./match-types";

// ─────────────────────────────────────────────────────────────────────────────
// NEGATIVE KEYWORDS, and the firewall that stops one deleting a merchant's own
// traffic. **PURE — no I/O, no clock, no DB, no model call.**
//
// ── THE ASYMMETRY THAT SETS EVERY RULE IN THIS FILE ──
//
// A negative keyword that matches one of the campaign's OWN positive keywords
// does not filter bad traffic — it switches that keyword off, inside Google,
// silently. Negatives outrank keywords in Google's matching, so "wall art" as a
// campaign negative kills the "wall art" keyword the merchant is paying to rank
// for. The keyword still exists. It still shows as enabled. It simply never
// serves, and NOTHING in any interface — ours or Google's — reports it.
//
// The same is true one level out for a Shopping campaign, where the "keywords"
// are the merchant's own product titles: the reference measured "art print"
// appearing in 38 of 628 live product titles, which cleared its original 10%
// share-based bar while being, unambiguously, the product itself. Accepting it
// would have removed 38 real products from every auction they could have won.
//
// So the bar is ONE OCCURRENCE, not a share. A false positive costs one lost
// suggestion out of twenty and is visible; a false negative costs real inventory,
// silently, with nothing that would ever reveal it. That is the opposite
// asymmetry to `lib/keywords/brand-filter.ts`, where a wrong drop is one click to
// undo — and the two files set opposite bars for exactly that reason.
//
// ── THIS IS A REFUSAL, NOT A WARNING ──
//
// The reference's prompt asks the model not to suggest self-blocking negatives,
// and a prompt instruction is a request. This runs AFTER the model, is
// deterministic, and drops the term. Same reasoning as the groundedness check on
// generated copy.
// ─────────────────────────────────────────────────────────────────────────────

export interface NegativeInput {
  text: string;
  matchType: KeywordMatchType;
  /**
   * Present on a generated suggestion; stated to the merchant, never inferred.
   *
   * `null` is accepted as well as absent because a stored row reads back as
   * null, and forcing every caller to map one to the other is how a `?? ""`
   * turns "no reason given" into an empty sentence in the UI.
   */
  reason?: string | null;
}

/**
 * The campaign's own vocabulary — everything a negative must NOT block.
 *
 * All three fields are NORMALIZED at construction, once, because the check runs
 * per suggestion against every entry and normalizing inside the loop is the same
 * work repeated thousands of times for an answer that cannot change.
 */
export interface CampaignVocabulary {
  /** The positive keywords this campaign is bidding on. */
  keywords: string[];
  /** Merchant Center product titles, for a Shopping or PMax campaign. */
  productTitles: string[];
  /** The store's own category label, when one is known. */
  category: string | null;
}

export function buildCampaignVocabulary(input: {
  keywords?: readonly string[];
  productTitles?: readonly string[];
  category?: string | null;
}): CampaignVocabulary {
  return {
    keywords: (input.keywords ?? []).map(normalizeTerm).filter(Boolean),
    productTitles: (input.productTitles ?? []).map(normalizeTerm).filter(Boolean),
    category: input.category ? normalizeTerm(input.category) || null : null,
  };
}

export type NegativeRejection =
  /** The text is empty once normalized, or fails the shared keyword rules. */
  | "invalid"
  /** It IS the store's category — "wall art" for a wall-art store. */
  | "matches_category"
  /** It appears in the campaign's own positive keywords. */
  | "matches_own_keyword"
  /** It appears in the merchant's own product titles. */
  | "matches_own_products"
  /** Already present in the set, or already stored. */
  | "duplicate";

export interface RejectedNegative extends NegativeInput {
  rejection: NegativeRejection;
  /** The one sentence shown to the merchant. Never a bare code. */
  message: string;
  /** How many of the merchant's own items it would have blocked. */
  blockedCount: number;
  /** Up to three of them, quoted, so the refusal is checkable rather than trusted. */
  examples: string[];
}

export interface NegativeFilterResult<T extends NegativeInput = NegativeInput> {
  /**
   * The survivors, WITH WHATEVER FIELDS THE CALLER PUT ON THEM.
   *
   * Generic rather than narrowed to `NegativeInput`, because the caller almost
   * always carries more than the three fields this module reasons about — a
   * level, an ad group id, a source. Narrowing forced callers to re-pair the
   * survivors against their own input BY INDEX, and that pairing is wrong the
   * moment anything is rejected: every entry after the first refusal shifts by
   * one and picks up a different keyword's ad group. Carrying the fields through
   * removes the opportunity.
   */
  keep: T[];
  rejected: RejectedNegative[];
}

/** Examples quoted in a refusal. Three is enough to be convincing and to fit. */
const MAX_EXAMPLES = 3;

/**
 * Occurrences in the merchant's own material that make a term unusable. ONE.
 *
 * See the header for the 38-product measurement that settled this. Exported so a
 * test can assert it is 1 rather than a share — a future "tuning" of this number
 * is the exact regression the header argues against.
 */
export const SELF_BLOCK_THRESHOLD = 1;

/**
 * Refuses negatives that would block the campaign's own traffic.
 *
 * A longer phrase CONTAINING the category is still fine, and that distinction is
 * the whole point: "wall art stickers" is a different product from "wall art",
 * and excluding it is exactly the wrong-product-type negative this feature exists
 * to produce. It survives because no product title contains that phrase.
 *
 * The containment DIRECTION matters and is easy to get backwards: a negative
 * blocks a keyword when the KEYWORD contains the negative phrase. Broad-match
 * "free canvas art" as a negative does not block the keyword "canvas art" (the
 * keyword lacks "free"); "canvas art" as a negative does block it.
 */
export function filterSelfBlocking<T extends NegativeInput>(
  suggestions: readonly T[],
  vocabulary: CampaignVocabulary,
  existing: readonly NegativeInput[] = [],
): NegativeFilterResult<T> {
  const keep: T[] = [];
  const rejected: RejectedNegative[] = [];

  const seen = new Set(existing.map((n) => `${normalizeTerm(n.text)} ${n.matchType}`));

  for (const suggestion of suggestions) {
    const normalized = normalizeKeywordText(suggestion.text);
    const term = normalizeTerm(suggestion.text);

    const invalid = normalized ? rejectionFor(normalized) : "empty";
    if (!term || invalid) {
      rejected.push({
        ...suggestion,
        rejection: "invalid",
        message: invalid
          ? REJECTION_MESSAGES[invalid]
          : "A negative keyword needs at least one word.",
        blockedCount: 0,
        examples: [],
      });
      continue;
    }

    const key = `${term} ${suggestion.matchType}`;
    if (seen.has(key)) {
      rejected.push({
        ...suggestion,
        rejection: "duplicate",
        message: `"${suggestion.text}" is already a negative keyword on this campaign.`,
        blockedCount: 0,
        examples: [],
      });
      continue;
    }

    if (vocabulary.category && term === vocabulary.category) {
      rejected.push({
        ...suggestion,
        rejection: "matches_category",
        message:
          `"${suggestion.text}" is what this store sells. Adding it as a negative would ` +
          "stop the campaign matching any search for it, including the ones you want.",
        blockedCount: 0,
        examples: [],
      });
      continue;
    }

    const blockedKeywords = vocabulary.keywords.filter((k) => containsPhrase(k, term));
    if (blockedKeywords.length >= SELF_BLOCK_THRESHOLD) {
      rejected.push({
        ...suggestion,
        rejection: "matches_own_keyword",
        message:
          `"${suggestion.text}" appears in ${countLabel(blockedKeywords.length, "keyword")} ` +
          "this campaign is bidding on. A negative outranks a keyword in Google's " +
          "matching, so adding it would switch those keywords off without any warning " +
          "from Google or from us.",
        blockedCount: blockedKeywords.length,
        examples: blockedKeywords.slice(0, MAX_EXAMPLES),
      });
      continue;
    }

    const blockedProducts = vocabulary.productTitles.filter((t) =>
      containsPhrase(t, term),
    );
    if (blockedProducts.length >= SELF_BLOCK_THRESHOLD) {
      rejected.push({
        ...suggestion,
        rejection: "matches_own_products",
        message:
          `"${suggestion.text}" appears in ${countLabel(blockedProducts.length, "product")} ` +
          "in your feed. Adding it would remove those products from every auction they " +
          "could win, and nothing would report it.",
        blockedCount: blockedProducts.length,
        examples: blockedProducts.slice(0, MAX_EXAMPLES),
      });
      continue;
    }

    seen.add(key);
    keep.push({
      // The caller's own fields first, then the normalized text over the top —
      // so a level, an ad group id or a source travels with its own keyword and
      // cannot be paired with a different one downstream.
      ...suggestion,
      text: normalized,
      reason: suggestion.reason?.trim() || undefined,
    });
  }

  return { keep, rejected };
}

function countLabel(count: number, noun: string): string {
  return count === 1 ? `1 ${noun}` : `${count} ${noun}s`;
}

/**
 * Most negatives one campaign carries.
 *
 * Google's own limit is far higher (10,000 campaign-level criteria). This is a
 * product limit: a campaign carrying a thousand negatives is one nobody can
 * review, and every one of them is a chance to have blocked something silently.
 */
export const MAX_NEGATIVES_PER_CAMPAIGN = 200;

/** Most suggestions a generation run asks for. Matches the reference's cap. */
export const MAX_NEGATIVE_SUGGESTIONS = 20;

/** Case-insensitive dedupe, keeping the first occurrence and its reason. */
export function dedupeNegatives<T extends NegativeInput>(negatives: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const negative of negatives) {
    const term = normalizeTerm(negative.text);
    if (!term) continue;
    const key = `${term} ${negative.matchType}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(negative);
  }
  return out;
}

/**
 * The Google enum for a NEGATIVE keyword's match type.
 *
 * The same three names as the positive side, and deliberately its own function
 * rather than a reuse of `googleMatchType`. The SEMANTICS differ — a negative
 * broad-match keyword blocks only queries containing every one of its words and
 * does NOT expand to synonyms or close variants the way a positive broad keyword
 * does — and a shared function invites a caller to assume the behaviours match.
 */
export function googleNegativeMatchType(matchType: KeywordMatchType): string {
  switch (matchType) {
    case "exact":
      return "EXACT";
    case "phrase":
      return "PHRASE";
    case "broad":
      return "BROAD";
  }
}

/**
 * What a merchant should be told about a negative's match type before they add it.
 *
 * Shown at the point of choice rather than in help text, because the broad-match
 * difference above is the single most common way a merchant adds a negative that
 * does not do what they expected.
 */
export function describeNegativeMatchType(matchType: KeywordMatchType): string {
  switch (matchType) {
    case "exact":
      return "Blocks only this exact search, nothing else.";
    case "phrase":
      return "Blocks searches containing this phrase in this order.";
    case "broad":
      return (
        "Blocks searches containing all of these words, in any order. Unlike a broad " +
        "keyword, it does not expand to synonyms or close variants."
      );
  }
}
