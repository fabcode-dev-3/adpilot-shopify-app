import type { KeywordMatchType } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// KEYWORD NORMALIZATION, DEDUPE AND MATCH TYPES.
//
// Small and pure, and it earns its own file because every one of these rules
// exists to stop a Google mutate being REJECTED — and a rejected mutate in an
// atomic batch fails the whole launch, so one bad keyword out of two hundred
// stops a merchant's campaign.
//
// Google's own constraints, each enforced below:
//   · max 80 characters
//   · max 10 words
//   · no `!` — and `,` is stripped rather than refused
//   · match-type SYNTAX (`"phrase"`, `[exact]`) is expressed in the match_type
//     FIELD, not in the text. `[shoes]` sent as EXACT means the literal string
//     "[shoes]" as an exact keyword, which matches nothing a human types. This
//     is the mistake most easily made when importing a Keyword Planner CSV,
//     because that is exactly how the CSV writes them.
//   · duplicates within one ad group are rejected by Google
//
// DEDUPE IS ON `text::matchType`, NOT ON TEXT. The same word as EXACT and as
// PHRASE are two legitimate, differently-bidding criteria and collapsing them
// would silently drop coverage the merchant chose.
//
// NORMALIZATION IS LOSSLESS-ISH AND SAYS WHICH: case is folded (Google matches
// case-insensitively, so "Running Shoes" and "running shoes" ARE duplicates and
// keeping both is a rejection), whitespace is collapsed, surrounding match-type
// punctuation is stripped. Nothing else is changed — we do not stem, we do not
// singularize, and we do not "clean up" a merchant's own words.
// ─────────────────────────────────────────────────────────────────────────────

export const MAX_KEYWORD_LENGTH = 80;
export const MAX_KEYWORD_WORDS = 10;

export interface KeywordInput {
  text: string;
  matchType: KeywordMatchType;
}

export type KeywordRejection =
  | "empty"
  | "too_long"
  | "too_many_words"
  | "invalid_character";

export interface NormalizedKeyword extends KeywordInput {
  /** What the merchant or the CSV actually gave us, for a "we changed this" note. */
  original: string;
}

/**
 * Strip match-type punctuation and collapse to Google's accepted shape.
 *
 * `"[running shoes]"` → `running shoes`, and the caller's `matchType` decides
 * how it matches. See the header for why leaving the brackets in is a silent
 * catastrophe rather than an error.
 */
export function normalizeKeywordText(raw: string): string {
  return raw
    .replace(/\s+/g, " ")
    .trim()
    // Match-type syntax, only when it WRAPS the whole term — a stray bracket
    // mid-term is a character problem, reported by `rejectionFor`, not silently
    // deleted.
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/^"(.*)"$/, "$1")
    // Commas are stripped: Google refuses them and a comma inside a keyword is
    // always a CSV artefact rather than intent.
    .replace(/,/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function wordCount(text: string): number {
  return text.length === 0 ? 0 : text.split(" ").filter(Boolean).length;
}

/**
 * Why Google would refuse this text, or null.
 *
 * Returns the REASON rather than a boolean so a merchant can be told which of
 * their two hundred keywords is the problem and why — a launch that fails with
 * "invalid keyword" and no subject is unactionable.
 */
export function rejectionFor(text: string): KeywordRejection | null {
  if (text.length === 0) return "empty";
  if (text.length > MAX_KEYWORD_LENGTH) return "too_long";
  if (wordCount(text) > MAX_KEYWORD_WORDS) return "too_many_words";
  // `!` is refused outright by Google. Brackets and quotes surviving
  // normalization mean they were mid-term, which Google also refuses.
  if (/[!\[\]"]/.test(text)) return "invalid_character";
  return null;
}

export const REJECTION_MESSAGES: Readonly<Record<KeywordRejection, string>> = {
  empty: "the keyword is blank",
  too_long: `longer than Google's ${MAX_KEYWORD_LENGTH}-character limit`,
  too_many_words: `more than Google's ${MAX_KEYWORD_WORDS}-word limit`,
  invalid_character: 'contains a character Google refuses (! [ ] ")',
};

export interface PreparedKeywords {
  /** Ready to send, normalized and deduped, in first-seen order. */
  accepted: NormalizedKeyword[];
  /** Refused, each with the reason — so the merchant is told which and why. */
  rejected: { original: string; matchType: KeywordMatchType; reason: KeywordRejection }[];
  /** Collapsed as duplicates. Reported, not silently dropped. */
  duplicates: { original: string; matchType: KeywordMatchType }[];
}

/**
 * Normalize, validate and dedupe a list, reporting everything it changed.
 *
 * ORDER-PRESERVING, FIRST-SEEN-WINS. The reference records the same decision
 * for its own concurrency helper ("order-preserving, because dedupe is
 * first-seen-wins"), and it matters for the same reason: the caller ranked these
 * — by search volume, usually — and a dedupe that reordered them would quietly
 * discard the ranking the merchant is about to see.
 *
 * NOTHING IS SILENTLY DROPPED. Every input ends up in exactly one of the three
 * lists, which a test asserts as a conservation property.
 */
export function prepareKeywords(inputs: readonly KeywordInput[]): PreparedKeywords {
  const accepted: NormalizedKeyword[] = [];
  const rejected: PreparedKeywords["rejected"] = [];
  const duplicates: PreparedKeywords["duplicates"] = [];
  const seen = new Set<string>();

  for (const input of inputs) {
    const text = normalizeKeywordText(input.text);
    const reason = rejectionFor(text);

    if (reason !== null) {
      rejected.push({ original: input.text, matchType: input.matchType, reason });
      continue;
    }

    // `text::matchType` — see the header for why not text alone.
    const key = `${text}::${input.matchType}`;
    if (seen.has(key)) {
      duplicates.push({ original: input.text, matchType: input.matchType });
      continue;
    }

    seen.add(key);
    accepted.push({ text, matchType: input.matchType, original: input.text });
  }

  return { accepted, rejected, duplicates };
}

/** Google's enum values, mapped at the transport boundary and nowhere else. */
const GOOGLE_MATCH_TYPE: Readonly<Record<KeywordMatchType, string>> = {
  exact: "EXACT",
  phrase: "PHRASE",
  broad: "BROAD",
};

export function googleMatchType(matchType: KeywordMatchType): string {
  return GOOGLE_MATCH_TYPE[matchType];
}

/**
 * The keywords an ad group does not already carry.
 *
 * Needed because re-sending a keyword Google already has is REJECTED, which in
 * an atomic batch fails the entire retry. The reference added the same helper
 * for the same incident.
 */
export function keywordsToAdd(
  wanted: readonly NormalizedKeyword[],
  existing: readonly KeywordInput[],
): NormalizedKeyword[] {
  const have = new Set(
    existing.map((kw) => `${normalizeKeywordText(kw.text)}::${kw.matchType}`),
  );
  return wanted.filter((kw) => !have.has(`${kw.text}::${kw.matchType}`));
}
