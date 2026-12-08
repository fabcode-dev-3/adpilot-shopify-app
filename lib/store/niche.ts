// ─────────────────────────────────────────────────────────────────────────────
// What this business sells — the niche. PURE. No I/O, no clock, no model call.
//
// TWO AXES, TWO FIELDS, DELIBERATELY
//
// `nicheSource` answers WHO said it — merchant, derived, or user_confirmed — and
// is the display-critical one: this project's "two voices, never mixed" rule
// (CLAUDE.md) exists precisely to stop a derived value being rendered as a
// stated one. `nicheDerivation` answers WHICH TIER computed it, which is what
// tells a developer why the answer is what it is. Collapsing them into one field
// loses whichever question the survivor did not answer.
//
// WHY THIS IS A CALLER OF THE SHARED DERIVER RATHER THAN ITS OWN INFERENCE
//
// `resolveSeedCategory` derives from FEED-shaped products only. On a
// crawl-only business — which is every Workspace in this project today — there
// are none, so tiers 1 and 3 of that ladder cannot fire and the niche would fall
// straight through to whatever a model says.
//
// This module closes that gap IN THE CALLER: it maps the crawl's own
// `extractedProducts` into the shape `deriveProductCategory` already takes and
// calls THAT SHARED FUNCTION. It does not reimplement the n-gram inference, the
// MIN_PRODUCTS_FOR_CATEGORY floor or the CATEGORY_MIN_SHARE bar — the reference's
// history of "four disagreeing keyword scorers" is what happens otherwise.
//
// NOTE: value imports are RELATIVE, not "@/" — jiti does not resolve the alias
// for values, and a "@/" here breaks every test in this directory.
// ─────────────────────────────────────────────────────────────────────────────

import {
  deriveProductCategory,
  isPlaceholderCategory,
  type DerivedProductInput,
} from "../keywords/product-category";
import type { NicheDerivation, NicheSource } from "../domain/vocabulary";
import { cleanOptional } from "./crawl-state";

/** A product as the crawl reports it. Names, descriptions and prices only. */
export interface CrawlProduct {
  name?: string | null;
  description?: string | null;
  price?: number | null;
}

export interface NicheResolution {
  niche: string;
  source: NicheSource;
  /** Which tier computed it. Null when a human supplied the value directly. */
  derivation: NicheDerivation | null;
  /** One line naming the evidence — the basis line CLAUDE.md requires. */
  basis: string;
}

/**
 * Crawled products in the shape the shared deriver takes.
 *
 * `productType` is deliberately ABSENT rather than guessed: it is a product-feed
 * field and a crawl has no access to it, so leaving it undefined is what makes
 * the product-type tier correctly DECLINE and hand over to name inference.
 * `selected` is false because there is no per-campaign selection at store level.
 */
export function toDerivedInputs(products: CrawlProduct[]): DerivedProductInput[] {
  return products
    .map((p) => ({ name: cleanOptional(p.name), price: p.price ?? null }))
    .filter((p): p is { name: string; price: number | null } => p.name !== null)
    .map((p) => ({ name: p.name, price: p.price, selected: false }));
}

/**
 * The niche, by the ladder — a human's word first, then the catalogue, then a
 * model's reading of it.
 *
 *   1. `merchantNiche`  — typed or confirmed by a human. Nothing outranks it.
 *   2. `product_type`   — a merchant's own declared field, when products carry it.
 *   3. `product_name`   — inferred from shared wording across product names.
 *   4. `ai_catalogue`   — a model's reading of the same products it was shown.
 *
 * Tier 4 is LAST because it is a reading of the catalogue rather than a field
 * anyone filled in, and it exists because tiers 2 and 3 legitimately come up
 * empty on real sites: a crawl has no declared product type at all, and product
 * names often carry no phrase clearing CATEGORY_MIN_SHARE (the reference
 * measured "art" in 26% of a live 113-product catalogue, well under the 60% bar).
 *
 * Returns null when every tier declines. That is the honest answer for a
 * genuinely mixed catalogue, and a crawl must NOT be activated without a niche —
 * see `activationReadiness`.
 */
export function resolveNiche(input: {
  /** A value a human typed or confirmed. Wins outright. */
  merchantNiche?: string | null;
  /** True when `merchantNiche` came from confirming a derived suggestion. */
  merchantConfirmed?: boolean;
  /** Products as the crawl reported them. */
  crawlProducts?: CrawlProduct[] | null;
  /** Feed-shaped products, when a Workspace has them. Empty today. */
  feedProducts?: DerivedProductInput[] | null;
  /** A model's reading of the catalogue. */
  aiCategory?: string | null;
}): NicheResolution | null {
  // ── 1. A human's own words ────────────────────────────────────────────────
  // The placeholder guard applies here too: the string "products" reads as unset
  // everywhere, and accepting it back from a form would re-stick a field that
  // otherwise heals itself.
  const merchant = cleanOptional(input.merchantNiche);
  if (merchant && !isPlaceholderCategory(merchant)) {
    return {
      niche: merchant,
      source: input.merchantConfirmed ? "user_confirmed" : "merchant",
      derivation: null,
      basis: input.merchantConfirmed ? "You confirmed this." : "You entered this.",
    };
  }

  // ── 2 & 3. The catalogue, through the SHARED deriver ─────────────────────
  // Feed-shaped products first, so a business that does have a declared type gets
  // tier 2; then the crawl's own product names for tier 3. TWO CALLS rather than
  // one merged list, so a handful of feed rows cannot dilute the share gate the
  // crawled names have to clear.
  const feed = input.feedProducts ?? [];
  const derivedFromFeed = feed.length > 0 ? deriveProductCategory(feed) : null;
  if (derivedFromFeed) {
    return {
      niche: derivedFromFeed.value,
      source: "derived",
      derivation:
        derivedFromFeed.source === "productType" ? "product_type" : "product_name",
      basis: derivedFromFeed.basis,
    };
  }

  const crawled = toDerivedInputs(input.crawlProducts ?? []);
  const derivedFromCrawl = crawled.length > 0 ? deriveProductCategory(crawled) : null;
  if (derivedFromCrawl) {
    return {
      niche: derivedFromCrawl.value,
      source: "derived",
      // A crawl carries no declared product type, so this can only ever be name
      // inference — asserted in the tests rather than assumed.
      derivation:
        derivedFromCrawl.source === "productType" ? "product_type" : "product_name",
      basis: derivedFromCrawl.basis,
    };
  }

  // ── 4. A model's reading of the catalogue ────────────────────────────────
  const ai = cleanOptional(input.aiCategory);
  if (ai && !isPlaceholderCategory(ai)) {
    const count = input.crawlProducts?.length ?? 0;
    return {
      niche: ai,
      source: "derived",
      derivation: "ai_catalogue",
      basis: `Read from your own pages${count > 0 ? ` (${count} products or services)` : ""}.`,
    };
  }

  return null;
}

/**
 * Applies a human's edit or confirmation to an already-resolved niche.
 *
 * A confirmation that does not change the text still changes the SOURCE, from
 * "derived" to "user_confirmed" — that distinction is the whole point of asking,
 * and it is what lets the UI stop captioning the value as a guess.
 */
export function confirmNiche(
  current: NicheResolution | null,
  typed: string | null | undefined,
): NicheResolution | null {
  const value = cleanOptional(typed) ?? current?.niche ?? null;
  if (!value || isPlaceholderCategory(value)) return null;

  const unchanged = current != null && value.toLowerCase() === current.niche.toLowerCase();

  return {
    niche: value,
    source: "user_confirmed",
    // Keep the tier that produced the suggestion when the user accepted it
    // as-is; an EDITED value was not derived by anything, so it carries no tier.
    derivation: unchanged ? (current?.derivation ?? null) : null,
    basis: unchanged
      ? `You confirmed this${current?.derivation ? " suggestion" : ""}.`
      : "You entered this.",
  };
}

/**
 * Whether the UI should caption this value as DERIVED rather than as stated.
 *
 * A `user_confirmed` niche is the user's own answer even when it started as a
 * suggestion, so it is NOT captioned as derived.
 */
export function isDerivedNiche(source: NicheSource | null | undefined): boolean {
  return source === "derived";
}

// ── The generated niche (the opt-in model tier) ──────────────────────────────

/**
 * Word cap on a model-generated niche.
 *
 * DELIBERATELY LOOSER THAN `MAX_AI_CATEGORY_WORDS` (4), and the reason is the
 * shape of a SERVICES business. "wall art" and "handmade ceramics" fit in four
 * words; an honest description of a multi-service agency does not — "shopify and
 * web development services" is five. Capping at four would force a model to drop
 * half of what the business does, and the value lands in a keyword classifier's
 * category slot where a half-truth is worse than a longer phrase.
 *
 * MEASURED, then corrected, by the reference: six was the first guess and it was
 * wrong — asked about a real multi-service agency the model returned "seo, paid
 * ads and web design services", which is accurate, and a six-word cap refused
 * it. The answer was right and the cap was wrong.
 *
 * Eight is where it stops, and the boundary is LABEL-VERSUS-PROSE rather than a
 * round number: prose about the same business carries a verb and runs to ten.
 * Eight admits an honest multi-service label and still refuses a sentence.
 */
export const MAX_GENERATED_NICHE_WORDS = 8;

/**
 * Umbrella words that name an INDUSTRY rather than what a business does.
 *
 * A niche of "services" or "marketing" is WORSE than no niche: it reaches a
 * classifier as the business's category and matches nearly anything, so keywords
 * for work this business does not do sail through. Rejected only when the WHOLE
 * answer is umbrella words — "marketing services" is refused, "shopify
 * development" and "digital marketing services" are kept, because those name the
 * actual offering.
 */
const UMBRELLA_NICHE_WORDS = new Set([
  "products", "product", "services", "service", "solutions", "solution",
  "business", "company", "agency", "store", "shop", "online", "digital",
  "marketing", "development", "design", "software", "technology", "consulting",
  "and", "for", "the",
]);

/**
 * Words that cannot END a complete phrase. A clamped or half-written answer such
 * as "shopify and web development and" is stored and reused downstream, so an
 * incomplete phrase would be carried into every future prompt.
 */
const DANGLING_NICHE_WORDS = new Set([
  "and", "or", "plus", "with", "for", "of", "in", "on", "to", "a", "an", "the", "&",
]);

/**
 * Validates a model-generated niche, or returns null.
 *
 * Null means "the model did not produce something usable" — the caller keeps the
 * field empty and the human answers, exactly as when the deterministic tiers
 * decline. NOTHING IS COERCED OR TRUNCATED INTO SHAPE: a bad answer is refused,
 * not repaired, because a repaired category label reads as a considered one.
 */
export function normalizeGeneratedNiche(raw: unknown): string | null {
  if (typeof raw !== "string") return null;

  const value = raw
    // Internal commas are dropped, not kept: `deriveProductCategory` produces
    // comma-free phrases and `normalizeAiCategory` matches it, so the stored
    // value looks the same whichever tier answered. Measured need — a live
    // answer came back as "seo, paid ads and web design services".
    .replace(/,/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    // Strip surrounding quotes and trailing sentence punctuation: the model is
    // asked for a phrase, and a full stop would be carried into a category slot.
    .replace(/^["'`]+|["'`.!?;:]+$/g, "")
    .trim()
    .toLowerCase();

  if (!value) return null;
  if (isPlaceholderCategory(value)) return null;

  const words = value.split(" ").filter(Boolean);
  if (words.length === 0 || words.length > MAX_GENERATED_NICHE_WORDS) return null;

  // A complete phrase: never opens or closes on a joining word.
  if (DANGLING_NICHE_WORDS.has(words[0])) return null;
  if (DANGLING_NICHE_WORDS.has(words[words.length - 1])) return null;

  // Every word an umbrella term = an industry name, not this business's offering.
  if (words.every((w) => UMBRELLA_NICHE_WORDS.has(w))) return null;

  return words.join(" ");
}
