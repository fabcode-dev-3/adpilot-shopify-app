// ─────────────────────────────────────────────────────────────────────────────
// GOOGLE ADS' EDITORIAL CHARACTER POLICY for ad text — the "SYMBOLS" topic.
// **PURE — no I/O, no clock, no DB.**
//
// THE FAILURE THIS EXISTS TO END, captured from Google itself rather than
// guessed at. A launch in the reference project died at
// `operations[0].create.ad` with:
//
//   "The resource has been disapproved since the policy summary includes policy
//    topics of type PROHIBITED."
//
// Re-running the same payload with `validateOnly: true` returned the finding
// Google had withheld from the message, verbatim:
//
//   policy_topic_entries: [{
//     topic: "SYMBOLS",
//     type: "PROHIBITED",
//     evidences: [{ text_list: { texts: ["★"] } }],
//   }]
//
// The responsible asset was one headline, "134 Verified Reviews, 4.8★".
// Removing that single character removed the finding entirely — measured, by
// re-validating the same request with the star replaced.
//
// Nothing in that app looked at ad text CHARACTERS. Its length clamp checked
// counts and lengths; its launch gate checked counts, lengths, duplicates and
// URLs; and its thirteen-key model-based policy reviewer graded the set "policy
// clean" — which it would, because that is a language judgement with no notion
// of Google's editorial character rules, and it is the wrong place to enforce a
// mechanical constraint anyway.
//
// ── WHY AN ALLOWLIST, NOT A LIST OF BANNED SYMBOLS ──
//
// Banning "★" would fix that one ad and nothing else: the next generation
// reaches for ✓, ➤, ♥, → or an emoji, and each one needs its own incident to
// discover. Google's actual editorial rule runs the other way round — ad text
// must use STANDARD characters — so that is what is encoded here. Everything an
// ordinary sentence is made of is allowed, IN ANY SCRIPT, and every decorative
// symbol and pictograph falls outside it automatically, including ones that do
// not exist yet.
//
// Allowed, by Unicode category rather than by enumeration:
//   \p{L}   letters, any script — a Hindi, Arabic or Thai ad is unaffected
//   \p{M}   combining marks — required by Devanagari, Arabic and Vietnamese
//   \p{N}   numbers
//   \p{P}   punctuation — & - — ' " … ! ? , . : ; / ( ) all live here
//   \p{Zs}  space separators, plus tab, newline and carriage return
//   \p{Sc}  currency — $ ₹ € £ ¥
//
// Plus two small explicit sets, because the Unicode category alone gets them
// wrong:
//
//   ASCII_MATH    + < = > | ~ ^ — category Sm, but ordinary keyboard
//                 characters, and "250+ Stores Built" is real copy that must
//                 keep working. Deliberately ASCII-only, so the arrows → ⇒ ⟶
//                 (also Sm) stay refused.
//   STATUS_MARKS  ® ™ © ° — category So, the SAME category as ★, but permitted
//                 by Google: a trademark or degree sign is standard usage, not
//                 decoration. Excluding these four is what makes the whole So
//                 category safe to refuse.
//
// ── THE MULTI-TENANT REASON THIS MATTERS MORE HERE ──
//
// In a single-tenant app a SYMBOLS rejection is one merchant's launch failing
// once. Here the generated copy is produced by one shared model configuration
// across every Workspace, so a decorative character the model favours is a
// systematic failure across every tenant at once — and it fails at the LAST
// step, after the merchant has reviewed and approved the copy.
// ─────────────────────────────────────────────────────────────────────────────

/** The Google Ads policy topic this module enforces, as Google names it. */
export const POLICY_TOPIC = "SYMBOLS";

/** Ordinary keyboard symbols in Unicode category Sm — allowed. Arrows are not. */
const ASCII_MATH = "+<=>|~^";

/** Category-So characters Google permits: trademark, registered, copyright, degree. */
const STATUS_MARKS = "®™©°";

const ALLOWED_CHARACTER = /[\p{L}\p{M}\p{N}\p{P}\p{Zs}\p{Sc}\t\n\r+<=>|~^®™©°]/u;

/** Everything the allowlist admits, for messages that have to explain it. */
export const ALLOWED_SUMMARY =
  `letters, numbers, punctuation, currency symbols, ` +
  `${ASCII_MATH.split("").join(" ")} and ${STATUS_MARKS.split("").join(" ")}`;

/**
 * The characters in `text` that Google's SYMBOLS policy prohibits.
 *
 * Iterated BY CODE POINT (`[...text]`), not by UTF-16 unit, so an emoji outside
 * the Basic Multilingual Plane is examined as the single character a reader sees
 * rather than as two lone surrogates — which would report two meaningless
 * findings instead of one real one. The same code-point rule decision D38
 * applies to length.
 *
 * Each offending character is returned ONCE, in order of first appearance, so a
 * line repeating the same symbol produces one actionable finding rather than
 * five.
 */
export function findProhibitedCharacters(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const character of text ?? "") {
    if (ALLOWED_CHARACTER.test(character) || seen.has(character)) continue;
    seen.add(character);
    out.push(character);
  }
  return out;
}

export function hasProhibitedCharacters(text: string): boolean {
  return findProhibitedCharacters(text).length > 0;
}

/**
 * One sentence naming the characters and the policy.
 *
 * The characters are quoted INDIVIDUALLY AND WITH THEIR CODE POINT because
 * several of them are invisible or near-invisible in a text field — a zero-width
 * joiner, a variation selector, a non-breaking space — and "remove the symbol"
 * is not actionable when the author cannot see which one it is.
 */
export function describeProhibitedCharacters(characters: readonly string[]): string {
  const quoted = characters
    .map(
      (character) =>
        `"${character}" (U+${character
          .codePointAt(0)!
          .toString(16)
          .toUpperCase()
          .padStart(4, "0")})`,
    )
    .join(", ");
  return (
    `${quoted} — Google Ads rejects ad text containing decorative symbols or emoji under ` +
    `its ${POLICY_TOPIC} policy. Use ${ALLOWED_SUMMARY}.`
  );
}

/**
 * Strips prohibited characters, and reports what it removed.
 *
 * FOR GENERATED TEXT ONLY, and the split is decision D38's: text this app
 * produced may be corrected, text a merchant approved may only be refused. The
 * removal is reported so a generated headline that lost its star is visibly
 * different from one that never had it.
 *
 * Whitespace is collapsed AFTER the removal, because deleting a character
 * mid-sentence commonly leaves a double space — "4.8 ★ rated" becoming
 * "4.8  rated" — and a stray double space in a headline is its own small
 * embarrassment.
 */
export function stripProhibitedCharacters(text: string): {
  text: string;
  removed: string[];
} {
  const removed = findProhibitedCharacters(text);
  if (removed.length === 0) return { text, removed };
  let out = "";
  for (const character of text) {
    if (ALLOWED_CHARACTER.test(character)) out += character;
  }
  return { text: out.replace(/\s+/g, " ").trim(), removed };
}
