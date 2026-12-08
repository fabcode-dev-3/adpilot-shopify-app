// ─────────────────────────────────────────────────────────────────────────────
// Is this business product-based or service-based? PURE — no I/O, no clock, no
// model call, no second crawl.
//
// READS ONLY WHAT THE CRAWL ALREADY STORED: the discovered URLs, the extracted
// offerings and their prices, and the confirmed niche. There is no new
// extraction step and no new provider call — this is a reading of the snapshot
// that `activateStoreCrawl` has just made live.
//
// ── WHAT THIS VALUE IS FOR, AND WHAT IT MUST NEVER DO ──
//
// `businessKind` NEVER GATES A FEATURE (spec §1, and the standing note on
// `lib/db/models/Workspace.ts`). It is a HINT for onboarding copy and ad-copy
// vocabulary. Capability comes from what is actually CONNECTED, and a
// `businessKind` branch in business logic is a bug — `availability.ts` and
// `objectives.ts` both have tests asserting they cannot even see this field.
//
// That is why a wrong answer here is cheap and why "unknown" is cheap too, and
// it is the reason this module is allowed to exist at all: a classifier whose
// output gated Shopping campaigns would be a liability, and one that picks the
// right noun for a sentence is not.
//
// ── BOTH VERDICTS NEED POSITIVE EVIDENCE ──
//
// The tempting shortcut is "no product pages ⇒ services". That is the
// "a failed read is never a finding" rule violated: a shop whose crawl was
// blocked, or whose 20-page budget landed entirely on blog posts, has no product
// pages either — and calling it a service business would be a confident answer
// derived from an absence. So each side scores on evidence OF ITSELF, the two
// scores are compared, and a weak or close result is `unknown` rather than a
// coin toss.
//
// NOTE: value imports are RELATIVE, not "@/" — jiti does not resolve the alias
// for values, and a "@/" here breaks every test in this directory.
// ─────────────────────────────────────────────────────────────────────────────

import type { BusinessKind } from "../domain/vocabulary";
import { cleanOptional } from "./crawl-state";

/**
 * A checkout path. THE strongest single signal available, because it is
 * structural rather than lexical: a site with a cart and a checkout sells
 * products, whatever its copy says.
 *
 * MATCHED AGAINST URL PATHS ONLY, NEVER AGAINST TEXT, and that restriction was
 * not hypothetical when it was written — the services site this was first read
 * against lists an offering called "checkout & Liquid" (a Shopify checkout
 * customisation service). Matching offering NAMES would have scored a web
 * agency as a shop on the strength of the word "checkout" appearing in the name
 * of a service it sells to shops.
 */
const CHECKOUT_PATH = /\/(cart|checkout|basket|my-?cart|shopping-?cart)(?:[/?#]|$)/i;

/**
 * A path that asks the visitor to ARRANGE something rather than buy it.
 *
 * Positive evidence of a service business: you book a consultation, you do not
 * book a cushion. The reference measured `/book-a-appointment` as the
 * call-to-action link on 40 of 50 offerings of a live agency site — it was a
 * problem for URL resolution there and it is a signal here.
 *
 * THE LEFT BOUNDARY IS `[/-]`, NOT `/`, and that is not cosmetic — it is the bug
 * the first version of this regex had. Anchoring only at a segment start
 * (`\/(book…)`) failed on the very link this signal exists for: in
 * `/book-a-appointment` the keyword `book` is followed by `-`, so a
 * `(?:[/?#]|$)` terminator could not match, and `/get-a-quote` has no `/`
 * before `quote` at all. Both are real CTA slugs and both scored nothing. A
 * pattern that cannot match is a rule that silently does not exist — the same
 * trap this project recorded twice before (a digit-stripped brand filter, and a
 * `100%` guarantee check whose `\b` could never fire after `%`).
 *
 * KNOWN FALSE POSITIVES, ACCEPTED: a shop selling "quote posters"
 * (`/products/quote-poster`) or a blog post at `/how-to-book-a-photographer`
 * scores this signal. It is worth ONE point on a side that needs
 * MIN_EVIDENCE_SCORE, while a real storefront scores 3–8 on the other — so the
 * margin still decides correctly. Tightening it further would cost the CTA slugs
 * it was written for, which are the common case.
 */
const BOOKING_PATH =
  /[/-](book|booking|bookings|appointment|appointments|schedule|scheduling|consult|consultation|consulting|quote|quotes|quotation|enquire|enquiry|enquiries|inquiry|inquiries)(?:[-_/?#]|$)|\/get-?started(?:[-_/?#]|$)/i;

/**
 * Words that name WORK PERFORMED rather than a thing shipped.
 *
 * Deliberately a vocabulary of DELIVERABLES and TRADES, not an industry list.
 * Every entry is a word that, appearing in the name of something a business
 * offers, means somebody does it for you.
 *
 * A single hit is NOT enough — see `SERVICE_WORD_MIN_HITS`. A shop can sell a
 * book about marketing, and one offering named "Gift Wrapping Service" does not
 * make a storefront an agency.
 */
const SERVICE_OFFERING_WORDS = new Set([
  // digital / creative
  "development", "developer", "design", "designing", "marketing", "seo",
  "advertising", "branding", "copywriting", "photography", "videography",
  "animation", "optimisation", "optimization", "migration", "integration",
  "audit", "strategy", "consulting", "consultancy", "consultation",
  "management", "maintenance", "support", "hosting", "translation",
  // trades and in-person work
  "repair", "repairs", "installation", "fitting", "plumbing", "electrical",
  "cleaning", "landscaping", "gardening", "roofing", "painting", "decorating",
  "removals", "moving", "towing", "detailing", "grooming", "catering",
  // professional and care
  "accounting", "bookkeeping", "legal", "conveyancing", "tax", "insurance",
  "recruitment", "staffing", "training", "coaching", "tutoring", "tuition",
  "lessons", "classes", "therapy", "counselling", "counseling", "dental",
  "physiotherapy", "chiropractic", "veterinary",
  // the generic ones — weak alone, and that is what the hit floor is for
  "service", "services", "solutions",
]);

/** Offering-name hits needed before the service vocabulary counts at all. */
export const SERVICE_WORD_MIN_HITS = 2;

/** Discovered product-page URLs needed before that counts as a strong signal. */
export const PRODUCT_URL_STRONG_COUNT = 3;

/** Collection/category URLs needed before that counts. */
export const COLLECTION_URL_MIN_COUNT = 2;

/**
 * Share of offerings carrying a real numeric price before it counts as a
 * product signal.
 *
 * A LISTED PRICE IS A PRODUCT SIGNAL AND ITS ABSENCE IS A SERVICE SIGNAL, and
 * that asymmetry is real rather than convenient: a shop must show a price to
 * sell, while service pricing is quoted. Two-fifths rather than a majority,
 * because a real storefront has unpriced pages in the crawl too (about, blog,
 * contact) and the extractor picks items off all of them.
 */
export const PRICED_SHARE_MIN = 0.4;

/** Offerings needed before "none of them has a price" means anything. */
export const UNPRICED_MIN_ITEMS = 3;

/**
 * The score a verdict must reach before anything is claimed.
 *
 * Below it, the crawl did not see enough to say — and `unknown` is a first-class
 * answer here, not a failure. It is what a one-page site, a crawl that hit a bot
 * wall, or a genuinely unusual business gets.
 */
export const MIN_EVIDENCE_SCORE = 3;

/**
 * The lead the winning verdict must hold.
 *
 * A smaller margin means the site carries real evidence of BOTH — a shop with a
 * consultation service, an agency with a merch page — and for a value whose only
 * job is to pick the right noun in a sentence, "mixed" is better served by
 * `unknown` than by whichever side scored one point higher.
 */
export const DECISIVE_MARGIN = 2;

/** What the crawl stored, in the shape this reading needs. Structural. */
export interface BusinessKindInput {
  /** The confirmed niche, when there is one. */
  niche?: string | null;
  /** `extractedProducts` — names and prices. */
  offerings?: ReadonlyArray<{ name?: string | null; price?: number | null }> | null;
  /** `discoveredUrls` — url plus the stored `pageType` string. */
  discoveredUrls?: ReadonlyArray<{ url?: string | null; pageType?: string | null }> | null;
  /** `pages[].url` — the pages actually crawled. */
  pageUrls?: ReadonlyArray<string | null | undefined> | null;
}

export interface BusinessKindVerdict {
  kind: BusinessKind;
  /**
   * One line naming the EVIDENCE, not the conclusion — CLAUDE.md requires a
   * derived value to say what it came from, and to say it visibly.
   */
  basis: string;
  /** The two scores, so a surprising verdict is explainable rather than opaque. */
  ecommerceScore: number;
  servicesScore: number;
  /** The individual signals that fired, for the basis line and for tests. */
  signals: string[];
}

/** Words of a name, lowercased, punctuation stripped. */
function words(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1);
}

function pathsOf(input: BusinessKindInput): string[] {
  const out: string[] = [];
  for (const link of input.discoveredUrls ?? []) {
    const url = cleanOptional(link?.url);
    if (url) out.push(url);
  }
  for (const url of input.pageUrls ?? []) {
    const clean = cleanOptional(url);
    if (clean) out.push(clean);
  }
  return out;
}

/**
 * Classify a business from what its crawl already found.
 *
 * Returns `unknown` whenever the evidence is thin or split. See the header for
 * why that is the honest answer rather than a shortfall.
 */
export function classifyBusinessKind(input: BusinessKindInput): BusinessKindVerdict {
  const signals: string[] = [];
  let ecommerce = 0;
  let services = 0;

  const paths = pathsOf(input);
  const offerings = (input.offerings ?? []).filter(
    (o): o is { name: string; price?: number | null } => cleanOptional(o?.name) !== null,
  );

  // ── structural: a checkout ────────────────────────────────────────────────
  if (paths.some((p) => CHECKOUT_PATH.test(p))) {
    ecommerce += 3;
    signals.push("a cart or checkout page");
  }

  // ── structural: product and collection paths ─────────────────────────────
  const productUrls = (input.discoveredUrls ?? []).filter(
    (l) => l?.pageType === "product",
  ).length;
  if (productUrls >= PRODUCT_URL_STRONG_COUNT) {
    ecommerce += 2;
    signals.push(`${productUrls} product pages`);
  } else if (productUrls > 0) {
    ecommerce += 1;
    signals.push(`${productUrls} product page${productUrls === 1 ? "" : "s"}`);
  }

  const collectionUrls = (input.discoveredUrls ?? []).filter(
    (l) => l?.pageType === "collection",
  ).length;
  if (collectionUrls >= COLLECTION_URL_MIN_COUNT) {
    ecommerce += 1;
    signals.push(`${collectionUrls} category pages`);
  }

  // ── prices ───────────────────────────────────────────────────────────────
  const priced = offerings.filter((o) => typeof o.price === "number" && o.price > 0).length;
  if (offerings.length > 0 && priced / offerings.length >= PRICED_SHARE_MIN) {
    ecommerce += 2;
    signals.push(`${priced} of ${offerings.length} listed with a price`);
  } else if (offerings.length >= UNPRICED_MIN_ITEMS && priced === 0) {
    // Positive evidence, not an absence of the other side's: service pricing is
    // quoted rather than listed.
    services += 1;
    signals.push(`${offerings.length} offerings, none with a listed price`);
  }

  // ── the service vocabulary, over offering names ──────────────────────────
  const nameHits = offerings.filter((o) =>
    words(o.name).some((w) => SERVICE_OFFERING_WORDS.has(w)),
  ).length;
  if (nameHits >= SERVICE_WORD_MIN_HITS) {
    services += nameHits >= 4 ? 3 : 2;
    signals.push(`${nameHits} offerings named as work performed`);
  }

  // ── the service vocabulary, over the confirmed niche ─────────────────────
  //
  // Weighted like a strong signal because of WHO wrote it: the niche is
  // confirmed by a human, so "shopify development services" is the owner's own
  // description of their business rather than a phrase scraped off a page.
  const nicheWords = words(cleanOptional(input.niche) ?? "");
  if (nicheWords.some((w) => SERVICE_OFFERING_WORDS.has(w))) {
    services += 2;
    signals.push("a niche naming work performed");
  }

  // ── booking paths ────────────────────────────────────────────────────────
  const bookingPaths = paths.filter((p) => BOOKING_PATH.test(p)).length;
  if (bookingPaths > 0) {
    services += 1;
    signals.push("a booking or quote page");
  }

  // ── the verdict ──────────────────────────────────────────────────────────
  const best = Math.max(ecommerce, services);
  const margin = Math.abs(ecommerce - services);

  if (best < MIN_EVIDENCE_SCORE) {
    return {
      kind: "unknown",
      basis:
        signals.length > 0
          ? `Not enough to tell from this website — found ${signals.join(", ")}.`
          : "Not enough on this website to tell whether it sells products or services.",
      ecommerceScore: ecommerce,
      servicesScore: services,
      signals,
    };
  }

  if (margin < DECISIVE_MARGIN) {
    return {
      kind: "unknown",
      basis: `This website reads as both — found ${signals.join(", ")}.`,
      ecommerceScore: ecommerce,
      servicesScore: services,
      signals,
    };
  }

  const kind: BusinessKind = ecommerce > services ? "ecommerce" : "services";
  return {
    kind,
    basis:
      kind === "ecommerce"
        ? `Reads as product-based — found ${signals.join(", ")}.`
        : `Reads as service-based — found ${signals.join(", ")}.`,
    ecommerceScore: ecommerce,
    servicesScore: services,
    signals,
  };
}

/**
 * Whether a newly derived verdict should REPLACE what the Workspace holds.
 *
 * `unknown` NEVER OVERWRITES A REAL ANSWER. A recrawl that saw less than the
 * last one — a bot wall, a redesign, a smaller page budget — must not demote a
 * business back to "we do not know", because the previous answer was derived
 * from a crawl that did see enough and nothing has contradicted it. This is the
 * same shape as "a failed read is never a finding", applied to a weaker read.
 *
 * A real answer DOES replace another real answer: that is a genuine
 * re-classification from fresh evidence, which is the point of re-deriving it.
 */
export function shouldReplaceBusinessKind(
  /**
   * The STORED value, typed as a plain string on purpose.
   *
   * `WorkspaceAttrs` comes from `InferSchemaType`, which widens an `enum`-backed
   * path to `string` — so this is what a caller actually holds. Narrowing the
   * parameter to `BusinessKind` would only move the cast to the call site, and a
   * cast at a call site is how a value nobody validated gets asserted into a
   * union it may not belong to. The comparison below is the check.
   */
  current: string | null | undefined,
  derived: BusinessKind,
): boolean {
  if (derived === "unknown") return false;
  return derived !== current;
}
