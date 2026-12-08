// ─────────────────────────────────────────────────────────────────────────────
// What this business sells, derived from its OWN catalogue. PURE.
//
// Ported from `google-adsPilot/lib/keywords/campaign-defaults.ts`, minus its AOV
// derivation — that feeds a bid ceiling, which belongs to keyword research and
// is not built here. The category half is ported whole because it is the shared
// deriver the niche ladder calls, and the reference's own history is a record of
// what happens when a second copy appears: "four disagreeing budget checks and
// four disagreeing keyword scorers", which is why CLAUDE.md carries the "one
// implementation per rule" rule.
//
// THE RULE THIS FILE OBEYS: derive from real data or return null. A null leaves
// the field for a human to fill. An answer that is wrong but confident-looking
// is worse than a blank box, because the blank box gets filled in and the wrong
// value gets trusted — and this one is stored and reused as every later
// feature's product category.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The literal a prompt substitutes when no category is known, so a prompt reads
 * "Product category: products" rather than a dangling blank.
 *
 * It is a PROMPT fallback and nothing else. In the reference it was once
 * PERSISTED — a blank field at upload wrote the word "products" into the
 * database as though the merchant had typed it, and because a stored value beats
 * a derived one it then blocked every future derivation. `isPlaceholderCategory`
 * is how a reader un-sticks a row already carrying it.
 */
export const PRODUCT_CATEGORY_PROMPT_FALLBACK = "products";

/**
 * Whether a stored category is really just the prompt placeholder.
 *
 * Treated as "unset" everywhere it is read, which lets an affected row heal
 * itself on the next pass instead of needing a migration. The residual risk is a
 * business whose category genuinely is the bare word "products" — accepted,
 * because that string tells a keyword scorer nothing a blank would not.
 */
export function isPlaceholderCategory(value: string | null | undefined): boolean {
  return (value ?? "").trim().toLowerCase() === PRODUCT_CATEGORY_PROMPT_FALLBACK;
}

/** Products needed before a shared category phrase is proposed at all. */
export const MIN_PRODUCTS_FOR_CATEGORY = 3;

/**
 * Share of product names a phrase must appear in to be called the category.
 *
 * Two products out of ten sharing a word is a coincidence; six out of ten
 * sharing "canvas wall art" is what the business sells. Below this bar nothing
 * is proposed.
 */
export const CATEGORY_MIN_SHARE = 0.6;

/** Longest phrase considered. Beyond three words these stop being category names. */
const MAX_CATEGORY_WORDS = 3;

/**
 * Words that carry no category meaning on their own. Deliberately SHORT — this
 * is not a stopword list for language processing, only for rejecting a phrase
 * made entirely of filler ("with the", "for your").
 */
const FILLER_WORDS = new Set([
  "a", "an", "and", "the", "of", "for", "with", "in", "on", "to", "by", "or",
  "your", "our", "my", "set", "pack", "piece", "pieces", "new", "premium",
  "size", "small", "medium", "large", "cm", "inch", "inches", "ml", "kg", "g",
]);

export interface DerivedProductInput {
  name?: string | null;
  /**
   * A merchant's declared product type, from a product feed.
   *
   * ALWAYS ABSENT TODAY: this project has no product feed sync, so nothing
   * populates it and `deriveFromProductType` correctly declines. Kept in the
   * shape rather than removed, because it is tier 1 of the ladder and removing
   * it would mean the ladder changes shape — not just gains a source — when a
   * Merchant Center feed arrives.
   */
  productType?: string | null;
  price?: number | null;
  /** Whether this product was picked for a specific campaign. Always false here. */
  selected?: boolean | null;
}

export interface DerivedCategory {
  value: string;
  /** Fraction of products the value was found in, 0–1. */
  matchShare: number;
  productsMatched: number;
  /**
   * Where the category came from. `productType` is a merchant's own declared
   * field; `productName` is inferred from shared wording and is the fallback.
   */
  source: "productType" | "productName";
  /** One line naming the evidence — the "basis line" CLAUDE.md requires. */
  basis: string;
}

/**
 * Lowercased words of a product name, punctuation and digits stripped.
 *
 * Exported so every name-phrase consumer tokenizes IDENTICALLY to category
 * derivation, rather than growing a second implementation of "what counts as a
 * word in a product name".
 */
export function nameWords(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1);
}

/**
 * Every 1..MAX_CATEGORY_WORDS-gram in a name, deduped.
 *
 * Exported for the same reason as `nameWords` — a caller needing "what phrases
 * does this name contain" must get exactly what it means here, not a re-derived
 * approximation.
 */
export function phrasesOf(words: string[]): Set<string> {
  const out = new Set<string>();
  for (let n = 1; n <= MAX_CATEGORY_WORDS; n++) {
    for (let i = 0; i + n <= words.length; i++) {
      const parts = words.slice(i, i + n);
      // A phrase of nothing but filler is not a category.
      if (parts.every((w) => FILLER_WORDS.has(w))) continue;
      out.add(parts.join(" "));
    }
  }
  return out;
}

/**
 * The phrase that appears in most product names, when one clearly does.
 *
 * Deterministic, NO MODEL: count how many DISTINCT products contain each phrase,
 * keep only those clearing CATEGORY_MIN_SHARE, and prefer the LONGEST — "canvas
 * wall art" over "canvas", since the longer phrase is the more specific true
 * statement about the catalogue. Ties break on frequency then alphabetically, so
 * the same catalogue always yields the same answer.
 *
 * Returns null when no phrase clears the bar, which is the right answer for a
 * genuinely mixed catalogue.
 */
export function deriveProductCategory(
  products: DerivedProductInput[],
): DerivedCategory | null {
  return deriveFromProductType(products) ?? deriveFromProductNames(products);
}

/**
 * A merchant's own declared product type, when enough of the catalogue agrees.
 *
 * Preferred over name inference without contest: it is a field the merchant
 * filled in to say what they sell, whereas shared wording in titles is a guess
 * about it. The same share gate applies — a catalogue split evenly between "Wall
 * Art" and "Cushions" has no single category, and saying otherwise would put a
 * wrong one in front of every later feature.
 */
function deriveFromProductType(
  products: DerivedProductInput[],
): DerivedCategory | null {
  const typed = products
    .map((p) => (p.productType ?? "").trim())
    .filter((t) => t.length > 0);

  if (typed.length < MIN_PRODUCTS_FOR_CATEGORY) return null;

  const counts = new Map<string, number>();
  for (const t of typed) {
    const key = t.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const [value, productsMatched] =
    [...counts.entries()].sort((a, b) =>
      b[1] === a[1] ? a[0].localeCompare(b[0]) : b[1] - a[1],
    )[0] ?? [];

  if (!value) return null;
  const matchShare = productsMatched / typed.length;
  if (matchShare < CATEGORY_MIN_SHARE) return null;

  return {
    value,
    matchShare,
    productsMatched,
    source: "productType",
    basis: `Your declared product type on ${productsMatched} of ${typed.length} product${typed.length === 1 ? "" : "s"} — edit if this is not what you want to advertise.`,
  };
}

/** Fallback for catalogues with no product type: the phrase most names share. */
function deriveFromProductNames(
  products: DerivedProductInput[],
): DerivedCategory | null {
  const named = products
    .map((p) => (p.name ?? "").trim())
    .filter((n) => n.length > 0);

  if (named.length < MIN_PRODUCTS_FOR_CATEGORY) return null;

  const counts = new Map<string, number>();
  for (const name of named) {
    for (const phrase of phrasesOf(nameWords(name))) {
      counts.set(phrase, (counts.get(phrase) ?? 0) + 1);
    }
  }

  const threshold = named.length * CATEGORY_MIN_SHARE;
  const candidates = [...counts.entries()]
    .filter(([, count]) => count >= threshold)
    .sort((a, b) => {
      const wordsA = a[0].split(" ").length;
      const wordsB = b[0].split(" ").length;
      if (wordsA !== wordsB) return wordsB - wordsA; // longest (most specific) wins
      if (a[1] !== b[1]) return b[1] - a[1]; // then most frequent
      return a[0].localeCompare(b[0]); // then stable
    });

  const best = candidates[0];
  if (!best) return null;

  const [value, productsMatched] = best;
  return {
    value,
    matchShare: productsMatched / named.length,
    productsMatched,
    source: "productName",
    basis: `Found in ${productsMatched} of ${named.length} product names — edit if this is not what you sell.`,
  };
}
