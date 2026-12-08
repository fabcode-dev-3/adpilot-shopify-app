// ─────────────────────────────────────────────────────────────────────────────
// Competitor and marketplace brand names, refused BEFORE a model ever sees them.
// **PURE — no I/O, no clock, no DB, no Anthropic import.**
//
// WHY THIS IS DETERMINISTIC AND NOT A PROMPT INSTRUCTION
//
// The classifier prompt does also carry a brand rule, and it has to — no constant
// list can name every retailer on earth. But a prompt instruction is a REQUEST,
// and this needs to be a GUARANTEE for the brands we can name. The reference
// measured what happens without it: a live CSV import for a store selling Indian
// devotional canvas prints came back with "wayfair wall art", "kirklands wall
// decor", "home depot canvas art", "amazon wall art", "ikea wall art" and "etsy
// wall art" all classified INCLUDE or REVIEW — queued for bidding — because the
// model was judging them against the single string "wall art" and they are,
// quite literally, wall-art searches.
//
// Bidding on those is a trademark exposure and a guaranteed waste: the searcher
// has already named the shop they intend to buy from, and it is not this one.
//
// Refusing them here also means they never occupy a model batch slot, which on a
// multi-tenant deployment is a shared allowance (register item **V1**'s sibling
// concern for Anthropic), not one merchant's own budget.
//
// WHERE THIS RUNS — two places, ONE implementation:
//   1. `preFilterRows` (lib/keywords/planner-parser.ts), the shared pre-filter
//      every source runs. A matched row is stored `exclude` and never claimable.
//   2. the analysis driver, again on each claimed batch, because rows imported
//      BEFORE this filter existed are already in the database unanalysed.
//
// A MATCH IS VISIBLE AND REVERSIBLE, WHICH IS WHAT SETS THE BAR
//
// This is the OPPOSITE asymmetry to the self-blocking firewall in
// `lib/keywords/negatives.ts`. There, a wrong drop is silent and unrecoverable,
// so the rule is strict in the other direction. Here, an excluded keyword still
// appears in the table with its reason stated and the merchant can tick it back
// to included in one click. A false positive costs one click; a false negative
// costs a bid on someone else's trademark. The bar is set accordingly.
// ─────────────────────────────────────────────────────────────────────────────

import { containsPhrase, normalizeTerm } from "./term-text";

/**
 * Retailer, marketplace and print-on-demand brand names.
 *
 * POSSESSIVE FORMS ARE LISTED TWICE ON PURPOSE. `normalizeTerm` strips
 * punctuation to spaces, so "kirkland's" becomes the two words `kirkland s` while
 * "kirklands" stays one word `kirklands`. Neither contains the other, so both
 * spellings have to be present or half the real-world queries slip through. Same
 * for the ampersand forms: "crate & barrel" normalizes to `crate barrel`, which is
 * not `crate and barrel`.
 *
 * This list is not, and cannot be, exhaustive. It is the FLOOR. The classifier
 * prompt carries a general "another retailer's brand name" rule above it.
 *
 * Ported verbatim from `google-adsPilot/lib/keywords/brand-filter.ts`. Its India
 * entries are kept even though this project has no default market — a Workspace
 * targeting India is exactly the shape this product is built for, and a list that
 * only named American retailers would be a single-tenant assumption in a
 * multi-tenant app.
 */
export const COMPETITOR_BRAND_TERMS: readonly string[] = [
  // ── General marketplaces ────────────────────────────────────────────────
  "amazon",
  "etsy",
  "ebay",
  "alibaba",
  "aliexpress",
  "temu",
  "wish",

  // ── India-focused marketplaces ──────────────────────────────────────────
  // The default target market for this platform is India, so these are where a
  // brand-name query is most likely to actually appear in a Keyword Planner
  // export for these merchants.
  "flipkart",
  "meesho",
  "myntra",
  "snapdeal",
  "indiamart",
  "ajio",
  "nykaa",

  // ── Big-box and home / furniture retailers ──────────────────────────────
  "wayfair",
  "kirklands",
  "kirkland",
  "home depot",
  "homedepot",
  "lowes",
  "lowe",
  "ikea",
  "walmart",
  "target",
  "overstock",
  "pottery barn",
  "west elm",
  "crate and barrel",
  "crate barrel",
  "bed bath and beyond",
  "bed bath beyond",
  "homegoods",
  "home goods",
  "tj maxx",
  "tjmaxx",
  "marshalls",
  "urban outfitters",
  "anthropologie",
  "kohls",
  "kohl",
  "macys",
  "macy",
  "costco",
  "sams club",

  // ── India-focused home decor / furniture retailers ──────────────────────
  "pepperfry",
  "urban ladder",
  "fabindia",
  "chumbak",
  "nestasia",
  "home centre",
  "hometown",

  // ── Art marketplaces and print-on-demand ────────────────────────────────
  // The closest competitors of all for a canvas-print store, and the ones a
  // generic "wall art" category label is least able to distinguish.
  // "society" and not "society6": normalizeTerm strips digits to spaces, so a
  // brand term containing one can never match anything — "society6 wall art"
  // arrives here as "society wall art". Listing the digit form would have been a
  // silent no-op, which is exactly the failure mode this whole module exists to
  // remove. Caught by brand-filter.test.ts, which asserts every entry survives
  // normalization.
  "society",
  "redbubble",
  "displate",
  "minted",
  "saatchi art",
  "artfinder",
  "fine art america",
  "zazzle",
  "printify",
  "printful",
  "shutterstock",
  "getty images",
  "desenio",
  "posterstore",
  "poster store",];

/**
 * Brand tokens that are also ordinary English words.
 *
 * These are the only entries where a match can plausibly mean something other
 * than the retailer, so they are the only ones checked against
 * `BRAND_EXEMPT_PHRASES` before being refused.
 */
export const AMBIGUOUS_BRAND_TERMS: ReadonlySet<string> = new Set([
  "amazon",
  "target",
  "society",
  "wish",
  "minted",
  "lowe",
  "macy",
  "kirkland",
  "kohl",
  "home goods",
  "hometown",]);

/**
 * Phrases where an ambiguous token is plainly NOT the retailer.
 *
 * "amazon rainforest canvas print" is a real product a canvas-art store may well
 * sell, and refusing it would delete a legitimate keyword on the strength of a
 * word collision. Deliberately short: this is a carve-out for known collisions,
 * not a general disambiguator, and anything not listed here is refused.
 */
export const BRAND_EXEMPT_PHRASES: readonly string[] = [
  "amazon rainforest",
  "amazon forest",
  "amazon jungle",
  "amazon river",
  "amazon basin",
  "target practice",
  "target board",
  "wish you",
  "wish list",
  "birthday wish",
  "make a wish",
  "gold minted",
  "minted coin",
  "society islands",];

export interface BrandMatch {
  /** The brand phrase that matched, as listed in `COMPETITOR_BRAND_TERMS`. */
  brand: string;
  /** Ready-to-store `excludeReason`, naming the brand so the drop is explainable. */
  reason: string;
}

/** The stem of every reason this module produces. */
export const COMPETITOR_BRAND_REASON =
  "Competitor brand name — not eligible for bidding";

/** `excludeReason` text for a matched brand. */
export function competitorBrandReason(brand: string): string {
  return `${COMPETITOR_BRAND_REASON} (matched "${brand}")`;
}

/**
 * The brands ordered longest-phrase-first.
 *
 * Computed ONCE at module load rather than inside `matchCompetitorBrand`, which
 * is where the reference sorts it. That function is called per keyword, and a CSV
 * import is thousands of keywords — re-sorting a 70-entry list per row is a
 * measurable cost for an answer that cannot change.
 */
const ORDERED_BRANDS: readonly string[] = [...COMPETITOR_BRAND_TERMS].sort(
  (a, b) => b.split(" ").length - a.split(" ").length || b.length - a.length,
);

/**
 * The brand this keyword names, or null.
 *
 * Longest brand phrase first, so "home depot" is reported rather than a partial,
 * and so the reason the merchant reads names the brand they would recognise.
 */
export function matchCompetitorBrand(keyword: string): BrandMatch | null {
  const term = normalizeTerm(keyword);
  if (!term) return null;

  for (const brand of ORDERED_BRANDS) {
    if (!containsPhrase(term, brand)) continue;

    // Only the ordinary-English entries can be rescued by context. A query
    // containing "wayfair" is about Wayfair, full stop.
    if (AMBIGUOUS_BRAND_TERMS.has(brand)) {
      if (BRAND_EXEMPT_PHRASES.some((phrase) => containsPhrase(term, phrase))) {
        continue;
      }
    }

    return { brand, reason: competitorBrandReason(brand) };
  }

  return null;
}

/** Convenience predicate for call sites that do not need the matched brand. */
export function isCompetitorBrandKeyword(keyword: string): boolean {
  return matchCompetitorBrand(keyword) !== null;
}
