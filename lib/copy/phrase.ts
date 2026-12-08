import { charLength, truncateChars } from "./rsa";

// ─────────────────────────────────────────────────────────────────────────────
// PHRASE CLAMPING — "make this text fit a budget without shipping a stump".
// **PURE.** No I/O, no clock, no model call.
//
// Ported from `google-adsPilot/lib/copy/phrase.ts` with ONE deliberate change,
// and it is the change decision D38 already made for `rsa.ts`: every length
// here is measured in **code points**, not UTF-16 units. The reference measures
// `cleaned.length` and slices with `String.prototype.slice`, which counts an
// emoji as 2 and mis-measures Devanagari — so it over-truncates copy for a
// merchant advertising in Hindi, which is exactly the Workspace shape this
// product is being built for. `charLength` and `truncateChars` from `rsa.ts`
// are the one implementation of that counting and this module uses them rather
// than a second one.
//
// ── WHY THIS EXISTS AT ALL ──
//
// `prepareRsaAssets` shortened over-budget generated copy with a hard
// `truncateChars`, which is the blind-slice defect the reference spent a whole
// phase removing: every stored Google headline cut mid-word at exactly 30
// characters ("Transform Your Wall Into Sacre") and every description at 90.
// It was unreachable until now because nothing generated copy. It is reachable
// as of this batch, so the repair has to exist before the generator does.
//
// ── THE TWO SIGNALS A CALLER ACTS ON ──
//
//   `incomplete` — the phrase ends on an English function word, or on
//     punctuation that promises another clause, and dropping that tail did not
//     rescue it. High confidence: this text must never ship.
//   `truncated`  — the writer overran the budget, so whatever survives is a
//     fragment of a sentence they meant to finish. This module only REPORTS it;
//     the decision belongs to the caller that owns the retry budget.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Below this, a repaired phrase has lost so much of the original idea that it
 * is not worth shipping — regenerate instead. Ten code points is roughly two
 * short words.
 *
 * Asset values are legitimately shorter than this ("Rings", "Types"), so the
 * floor is a PARAMETER rather than a constant baked into the check — the asset
 * path passes 1.
 */
export const MIN_PHRASE_CHARS = 10;

/**
 * Articles, determiners and possessives. Split out from the wider set below
 * because the attributive-adjective rule needs exactly this subset to decide
 * what counts as "immediately preceded by a determiner".
 */
const DETERMINERS = new Set([
  "a", "an", "the", "this", "that", "these", "those",
  "its", "your", "our", "their", "my", "his", "her",
]);

/**
 * Closed-class English words that cannot legitimately end an ad phrase. Each
 * one demands a word after it, so ending on one reliably marks a cut-off
 * thought.
 *
 * Kept deliberately short. A longer list buys nothing and starts flagging
 * legitimate copy.
 */
const DANGLING_TAIL_WORDS = new Set([
  ...DETERMINERS,
  // conjunctions
  "and", "or", "but", "nor", "so", "yet", "if", "as", "than",
  "because", "while", "when", "whether",
  // prepositions
  "of", "in", "on", "at", "to", "for", "with", "from", "by",
  "into", "onto", "over", "under", "through", "about", "between",
  "across", "against", "around", "before", "after", "without",
  "within", "per", "via", "up", "out", "off",
]);

/**
 * Adjectives that essentially never function as a noun, so
 * "<determiner> <adjective>" at the very end is reliably incomplete — the noun
 * the adjective described was cut off.
 *
 * Gated on an immediately preceding determiner, never triggered by the word
 * alone: "Simply sacred." is terse but complete; "a sacred" never is, with or
 * without a period, because a determiner grammatically demands a noun.
 *
 * Any word with a plausible noun reading is deliberately excluded — "premium"
 * reads as an adjective in "a premium canvas" and as a plain noun in "priced at
 * a premium", which is itself a common ad idiom.
 */
const DANGLING_ATTRIBUTIVE_ADJECTIVES = new Set([
  "sacred", "ancient", "divine", "eternal", "timeless",
  "authentic", "genuine", "elegant", "exclusive", "luxurious",
  "artisanal", "bespoke", "iconic", "handmade", "rare", "priceless",
  // "full" is safe under the determiner gate specifically: its noun reading
  // ("paid in full") always follows a PREPOSITION, never a determiner.
  "full",
]);

/**
 * Auxiliaries and copulas — dangling ONLY when nothing closes the thought.
 *
 * A copula genuinely can be sentence-final ("…who you actually are."), whereas
 * a preposition or an article essentially never can. That is why only this word
 * class is conditional on terminal punctuation.
 */
const DANGLING_UNLESS_CLOSED = new Set([
  "is", "are", "was", "were", "be", "been", "being",
  "has", "have", "had", "will", "can", "may",
  // Negative contractions are absent from both sets on purpose: "Others don't"
  // is a finished thought.
  "i'm", "it's", "that's", "what's", "there's", "here's",
  "you're", "we're", "they're", "he's", "she's",
]);

/** Coordinating conjunctions, for the "<coordinator> <promise adjective>" rule. */
const COORDINATORS = new Set(["and", "or", "plus", "&"]);

/**
 * Adjectives that promise a noun once they arrive after a coordinator:
 * "…7-day returns & free" was being written as "& free shipping".
 *
 * Gated on what precedes it, so "Shipping is free" and "Returns are easy"
 * (predicate position, complete thoughts) are never flagged.
 */
const DANGLING_AFTER_COORDINATOR = new Set([
  "free", "fast", "easy", "quick", "secure", "safe", "flat", "same",
]);

/**
 * Imperative verbs a budget leaves stranded as a one-word final "sentence":
 * "…refunds in 7–10 days. Start" — the CTA sentence was cut off.
 */
const DANGLING_IMPERATIVE_VERBS = new Set([
  "start", "shop", "explore", "discover", "buy", "order", "get", "browse",
  "find", "view", "see", "add", "choose", "pick", "save", "book", "grab",
  "claim", "visit",
]);

/** Punctuation that CLOSES a thought, optionally inside a quote or bracket. */
const TERMINAL_PUNCTUATION = /[.!?]["')\]]?$/u;

/**
 * Punctuation that cannot end a phrase because it promises another clause.
 * Terminal punctuation is deliberately absent — that closes a sentence.
 */
const DANGLING_TAIL_PUNCTUATION = /[\s,;:&+/\\–—-]+$/u;

/** Strips wrapping punctuation for a single-word comparison: "…than." → "than". */
export function bareWord(raw: string): string {
  return raw.replace(/[^\p{L}\p{N}']/gu, "").toLowerCase();
}

/** True when the final word leaves the thought unfinished. */
export function endsOnDanglingWord(text: string): boolean {
  const trimmed = text.trim();
  const words = trimmed.split(/\s+/);
  const word = bareWord(words[words.length - 1] ?? "");
  if (word.length === 0) return false;

  if (DANGLING_TAIL_WORDS.has(word)) return true;

  // A copula only dangles when the thought was left open. Truncation strips the
  // terminal punctuation along with the rest of the sentence, so a clamped
  // fragment ending on one is still caught — the case that matters.
  if (DANGLING_UNLESS_CLOSED.has(word) && !TERMINAL_PUNCTUATION.test(trimmed)) {
    return true;
  }

  // "<determiner> <adjective>" — the noun is missing. No terminal-punctuation
  // exception, unlike the copula case: a period cannot supply a missing noun.
  if (words.length >= 2 && DANGLING_ATTRIBUTIVE_ADJECTIVES.has(word)) {
    if (DETERMINERS.has(bareWord(words[words.length - 2] ?? ""))) return true;
  }

  // A trailing promise adjective, in the two shapes truncation produces: after a
  // coordinator ("returns & free"), or alone as the final sentence ("…canvas. Free").
  if (words.length >= 2 && DANGLING_AFTER_COORDINATOR.has(word)) {
    const prevRaw = words[words.length - 2] ?? "";
    const prev = bareWord(prevRaw);
    if (COORDINATORS.has(prev) || prevRaw === "&" || prevRaw.endsWith("&")) return true;
    if (TERMINAL_PUNCTUATION.test(prevRaw)) return true;
  }

  // A bare imperative opening — and being the whole of — the final sentence.
  // Two gates keep it tight: the previous word must close a sentence (so "Shop
  // Ganesha Canvas Paintings" is untouched), and the verb must not carry its own
  // terminal punctuation (so "…free shipping. Shop." is left alone).
  const lastRaw = words[words.length - 1] ?? "";
  if (
    words.length >= 2 &&
    DANGLING_IMPERATIVE_VERBS.has(word) &&
    !TERMINAL_PUNCTUATION.test(lastRaw) &&
    TERMINAL_PUNCTUATION.test(words[words.length - 2] ?? "")
  ) {
    return true;
  }

  return false;
}

/** A function word OR punctuation that promises more. */
export function hasDanglingTail(text: string): boolean {
  return DANGLING_TAIL_PUNCTUATION.test(text.trim()) || endsOnDanglingWord(text);
}

/**
 * Drops the dangling tail: trailing punctuation first (cheap, and it keeps the
 * word), then up to two trailing function words — "…deeper than the" needs two.
 * Bounded rather than looping to the empty string, which would silently turn a
 * fragment into nothing at all.
 */
function stripDanglingTail(text: string): string {
  let out = text.trim().replace(DANGLING_TAIL_PUNCTUATION, "");
  for (let i = 0; i < 2 && endsOnDanglingWord(out); i++) {
    const cut = out.replace(/\s*\S+$/, "").replace(DANGLING_TAIL_PUNCTUATION, "");
    if (!cut) return "";
    out = cut;
  }
  return out;
}

export interface ClampedPhrase {
  /** The best usable text. Never ends on a dangling tail unless `incomplete`. */
  text: string;
  /** The input exceeded `max`, so `text` is a fragment of a longer thought. */
  truncated: boolean;
  /** A dangling tail was dropped to produce `text`. */
  repaired: boolean;
  /** `text` still cannot be trusted as a complete phrase — regenerate it. */
  incomplete: boolean;
  /** Present only when `truncated` or `incomplete`; drives the retry prompt. */
  reason?: "truncated" | "dangling" | "too_short";
}

/**
 * Trim, strip wrapping quotes, clamp at the last word boundary inside the
 * budget, then repair a dangling tail — REPORTING what happened rather than
 * hiding it.
 *
 * The budget is counted in code points throughout, so the word-boundary search
 * runs over the code-point array and never splits a surrogate pair.
 */
export function clampPhrase(
  raw: string,
  max: number,
  minPhraseChars: number = MIN_PHRASE_CHARS,
): ClampedPhrase {
  const cleaned = raw.trim().replace(/^["']|["']$/g, "").trim();
  if (!cleaned) {
    return { text: "", truncated: false, repaired: false, incomplete: false };
  }

  const truncated = charLength(cleaned) > max;
  let text = cleaned;
  if (truncated) {
    const cut = truncateChars(cleaned, max);
    const lastSpace = cut.lastIndexOf(" ");
    // No space inside the budget means a single word longer than the limit. A
    // hard cut is the only option left, and it is still better than nothing —
    // the caller sees `truncated` and can ask for a different line.
    text = (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim();
  }

  if (!hasDanglingTail(text)) {
    return {
      text,
      truncated,
      repaired: false,
      incomplete: false,
      ...(truncated && { reason: "truncated" as const }),
    };
  }

  const repaired = stripDanglingTail(text);
  const usable = charLength(repaired) >= minPhraseChars && !hasDanglingTail(repaired);
  if (usable) {
    return { text: repaired, truncated, repaired: true, incomplete: false, reason: "dangling" };
  }

  // Repair failed: too little left, or it still ends badly. Hand back the best
  // remnant and say plainly that it needs regenerating.
  return {
    text: repaired || text,
    truncated,
    repaired: repaired !== text,
    incomplete: true,
    reason: repaired ? "dangling" : "too_short",
  };
}

/**
 * The longest run of COMPLETE SENTENCES that fits the budget, or "" when not
 * even the first one does.
 *
 * A two-sentence description usually carries a complete first sentence well
 * inside the limit, so cutting at the sentence boundary keeps a finished
 * thought where a word-boundary clamp would leave a stump.
 *
 * A SENTENCE ENDS ON TERMINAL PUNCTUATION FOLLOWED BY WHITESPACE OR THE END OF
 * THE TEXT. The naive `/[^.!?]+[.!?]+/` split counts the dot inside
 * "info@example.org", "+55.84%" and "₹1.5L" as a sentence end — a cut email
 * address is the same defect as a cut phone number, one character wider.
 */
export function clampToSentence(raw: string, max: number): string {
  const text = raw.trim();
  if (charLength(text) <= max) return text;

  const boundary = /[.!?]+(?=\s|$)/g;
  let out = "";
  let match: RegExpExecArray | null;
  while ((match = boundary.exec(text)) !== null) {
    const candidate = text.slice(0, match.index + match[0].length);
    if (charLength(candidate) > max) break;
    out = candidate;
  }
  return out;
}
