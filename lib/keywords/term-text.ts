// ─────────────────────────────────────────────────────────────────────────────
// "Does this term appear inside that text?" — ONE implementation. **PURE.**
//
// Three separate features ask this question and every one of them gets it wrong
// in a different way if it answers on its own:
//
//   • the competitor-brand filter, matching multi-word brands ("home depot")
//   • the self-blocking negative-keyword firewall, matching a negative against
//     the store's own product titles and its own active keywords
//   • the ad-group planner, matching a theme phrase against a keyword
//
// The failure they share is SUBSTRING MATCHING: `"artisan".includes("art")` is
// true, and every one of those three features has a version of the bug where
// "art" blocks "artisan". Word-boundary containment is the only correct rule and
// it is four characters of padding, so there is no reason for three copies.
//
// The reference keeps these two functions inside `lib/shopping/negatives.ts` and
// then imports them from `lib/keywords/brand-filter.ts`, with a comment
// explaining that a keyword module importing a shopping module is not a mistake.
// It is not a mistake, but it is a signal — so here they live in neither and both
// import them.
//
// ── DIGITS AND PUNCTUATION ARE STRIPPED TO SPACES, AND THAT HAS A COST ──
//
// `normalizeTerm("society6")` is `"society "` → `"society"`, and
// `normalizeTerm("crate & barrel")` is `"crate barrel"`. This is what makes
// possessives and ampersands match across their spellings, and it is also why a
// brand term containing a digit can never match anything if it is written WITH
// the digit. The reference discovered that the hard way — a `"society6"` entry in
// its brand list was a silent no-op — so `brand-filter.test.ts` there asserts
// every entry survives normalization, and this project's does the same.
// ─────────────────────────────────────────────────────────────────────────────

/** Lowercased words, punctuation and digits collapsed to separators. */
export function termWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/** The normalized form every comparison in this codebase uses. */
export function normalizeTerm(term: string): string {
  return termWords(term).join(" ");
}

/**
 * Whether `phrase` occurs inside `haystack` ON WORD BOUNDARIES.
 *
 * Both arguments must already be normalized — passing raw text is the one way to
 * misuse this, and it fails open (no match) rather than matching wrongly.
 */
export function containsPhrase(haystack: string, phrase: string): boolean {
  if (!phrase) return false;
  return ` ${haystack} `.includes(` ${phrase} `);
}

/** Every 1..n-word phrase in a normalized word list. Used for theme matching. */
export function phrasesOf(words: readonly string[], maxWords = 3): string[] {
  const out: string[] = [];
  for (let size = 1; size <= maxWords; size += 1) {
    for (let i = 0; i + size <= words.length; i += 1) {
      out.push(words.slice(i, i + size).join(" "));
    }
  }
  return out;
}
