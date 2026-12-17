import { MAX_FACTS, MAX_FACT_LENGTH } from "./copy-generation";

// ─────────────────────────────────────────────────────────────────────────────
// THE FACTS AN AD MAY BE WRITTEN FROM, TAKEN FROM THE MERCHANT'S OWN SITE.
// **PURE — no network, no database, no clock.**
//
// ── THE GAP THIS CLOSES ──
//
// Step 6d's brief takes `facts.product` and `facts.policy` from the REQUEST
// BODY, and `lib/creative/grounding.ts` blocks any claim that does not trace
// back to one of them. That is the right architecture and it had a hole in
// practice: nothing supplied the facts. A merchant who typed none got a brief
// with an empty evidence pool, which means every figure and every policy claim
// the model produced was blocked — so the generator worked best for someone
// willing to retype what the crawler had already read.
//
// The crawl is already there. `StoreContext` carries the niche, the extracted
// products and the brand voice, and Step 5 built all of it. This module turns
// that into the two fact pools, so the grounding check gets STRONGER rather
// than weaker: more real evidence means fewer true claims wrongly blocked, and
// the invented ones are still blocked because they still trace to nothing.
//
// ── IT DERIVES. IT NEVER INVENTS. ──
//
// Every fact here is a sentence assembled from values the crawler actually read
// off the merchant's own pages — a product name, a price the page displayed, a
// stated policy. Nothing is inferred, nothing is rounded, no offer is composed,
// and a missing value produces NO fact rather than a vaguer one. That is the
// project's "derive from real data or return null" rule applied to the evidence
// pool itself: a fact pool is what the grounding check measures truth against,
// so a guess in here would launder itself into an approved claim.
//
// ── PRODUCT AND SERVICE ARE DIFFERENT EVIDENCE, NOT DIFFERENT WORDING ──
//
// `businessKind` is a hint that may decide COPY and never a feature (§1), and
// this is exactly the permitted use. A shop's evidence is its catalogue: names
// and prices. A service business's evidence is what it does: the offerings its
// pages name, usually with no price at all — and emitting "₹— " for one is how
// a service ends up advertised as a product with a missing number. So the two
// produce differently-shaped facts from the same crawl, and an `unknown`
// business kind gets the conservative intersection.
// ─────────────────────────────────────────────────────────────────────────────

/** What `loadStoreContext` provides, structurally. Kept pure — see the header. */
export interface StoreGroundingInput {
  niche: string;
  storeName: string | null;
  targetAudience: string | null;
  /** `ecommerce` | `services` | `unknown`, derived from the crawl at activation. */
  businessKind: string | null;
  /**
   * The store's head terms. Used to NARROW THE SUBJECT, never as facts — see
   * `buildSubject` for why a seed may not enter the evidence pool.
   */
  seeds: string[];
  /** `price` is the bare figure the page displayed. The crawl stores no currency. */
  products: { name: string; price?: number | null }[];
  /**
   * Sentences read off a policy, shipping or returns page.
   *
   * **EMPTY TODAY, AND THE PARAMETER IS NOT SPECULATIVE.** The crawl extracts
   * products and branding and does not yet extract policies, so nothing supplies
   * this. That is exactly the state D60 describes — "no policy evidence means
   * every policy claim is blocked" — and it is the correct behaviour rather
   * than a gap to paper over: an ad may not promise free shipping this app has
   * never seen promised. The parameter exists so the day a policy extractor
   * lands, the pool it fills is the one the checker already reads.
   */
  policies: string[];
}

export interface StoreGrounding {
  /** `facts.product` for the brief. Every entry traces to a crawled page. */
  productFacts: string[];
  /** `facts.policy`. A POLICY claim needs a POLICY fact — D60's asymmetry. */
  policyFacts: string[];
  /** What the ad is about, when the merchant did not say. */
  subject: string | null;
  /** Shown beside the generated copy. States what it was written from. */
  basis: string;
  /** True when there is too little to write a grounded ad from. */
  thin: boolean;
  /**
   * WHAT THIS BUSINESS IS, AS A WRITING INSTRUCTION — one sentence for the copy
   * prompt, worded by the business type.
   *
   * §1's permitted use, and the only form in which the hint leaves this module:
   * WORDS. The brief carries the sentence and never the type, so the generator
   * cannot branch on it (asserted in `lib/store/boundary.test.ts`). The
   * deterministic backstop, `offering-fit.ts`, reads the FACTS, not this.
   */
  offering: string;
}

/**
 * How many facts are enough to be worth generating from.
 *
 * One product name and nothing else is a brief that will produce generic copy
 * and block every specific claim in it — worth saying so before a merchant
 * spends an allowance finding out.
 */
export const MIN_USEFUL_FACTS = 2;

export function buildStoreGrounding(input: StoreGroundingInput): StoreGrounding {
  // THE HINT IS READ ONCE, HERE. Everything below picks WORDS from these two
  // locals; neither can end the function (asserted in the store boundary test).
  const kind = input.businessKind;
  const services = kind === "services";

  const productFacts: string[] = [];

  // THE NICHE IS A FACT, and it is the one every catalogue has. It is what the
  // crawl concluded the business sells, so a claim tracing to it is a claim
  // about the merchant's own stated trade.
  if (input.niche.trim().length > 0) {
    productFacts.push(
      services
        ? `${input.storeName ?? "This business"} provides ${input.niche.trim()}.`
        : `${input.storeName ?? "This shop"} sells ${input.niche.trim()}.`,
    );
  }

  for (const product of input.products) {
    const name = product.name.trim();
    if (name.length === 0) continue;

    const price = typeof product.price === "number" && Number.isFinite(product.price)
      ? product.price
      : null;

    if (services) {
      // A SERVICE'S PRICE IS DELIBERATELY DROPPED. A crawled figure beside a
      // service is as often a starting-from, a per-hour or an unrelated number
      // in the same block, and a headline built on it becomes a quoted price
      // the merchant never offered. The offering itself is the evidence.
      productFacts.push(`${name} is one of the services this business offers.`);
    } else if (price !== null) {
      // NO CURRENCY SYMBOL IS INVENTED. The crawl stores a bare number and the
      // page's currency was never read, so the fact says what is actually
      // known — the figure, and that it is in the site's own currency. Writing
      // "₹1200" here would put a currency on a merchant's ad that nobody read.
      productFacts.push(
        `${name} is listed at ${price} in the site's own currency.`,
      );
    } else {
      productFacts.push(`${name} is one of the products sold.`);
    }
  }

  if (input.targetAudience && input.targetAudience.trim().length > 0) {
    productFacts.push(`The site says it is for ${input.targetAudience.trim()}.`);
  }

  return {
    productFacts: tidy(productFacts),
    policyFacts: tidy(input.policies),
    subject: buildSubject(input),
    basis: describeBasis(input, services),
    thin: tidy(productFacts).length < MIN_USEFUL_FACTS,
    offering: OFFERING_SENTENCE[kind === "services" || kind === "ecommerce" ? kind : "unknown"](
      input.storeName?.trim() || "This business",
      input.niche.trim(),
    ),
  };
}

/**
 * The offering rule, per business type — a TABLE OF SENTENCES, not a branch.
 * Every entry returns words; none returns a verdict, a flag or a refusal, and
 * the lookup is an expression, so the hint cannot end `buildStoreGrounding`.
 *
 * `unknown` is not treated as either kind: nothing was measured, so it says
 * only that the facts decide, which is true of every entry anyway.
 */
const OFFERING_SENTENCE: Readonly<
  Record<"services" | "ecommerce" | "unknown", (name: string, niche: string) => string>
> = {
  services: (name, niche) =>
    `${name} is a SERVICE business${niche ? `: it provides ${niche}` : ""}. Write about ` +
    "that service — what it does for the reader and who it is for. It does not sell " +
    "physical products: never describe a product, a collection, a catalogue, a range, " +
    "artwork, prints, gifts or merchandise, and never tell the reader to shop, buy or " +
    "order — unless a fact above says this business sells it. If the button reads " +
    "Shop Now, still write about the service.",
  ecommerce: (name, niche) =>
    `${name} is a SHOP${niche ? `: it sells ${niche}` : ""}. You may invite the reader ` +
    "to shop or buy, but name only the products, categories and details the facts " +
    "above state — never a product, range or collection they do not name.",
  unknown: (name) =>
    `What ${name} offers is only what the facts above say. If they do not say it sells ` +
    "products, do not write as if it does — no shopping, buying, collections or catalogues.",
};

/**
 * What the ad is about — the niche, narrowed by the store's own head terms.
 *
 * ── SEEDS STEER THE SUBJECT. THEY ARE NEVER FACTS. ──
 *
 * A seed is a short head term the AI produced from the crawl so keyword
 * research has something to expand. It is therefore SECOND-HAND evidence: a
 * derivation of a derivation. Putting one in the fact pool would let the
 * grounding check approve a claim that traces back to a term this app wrote
 * rather than to anything on the merchant's site — laundering a guess into
 * approved copy, which is the one thing that pool exists to prevent.
 *
 * As a SUBJECT they are safe and useful: the subject only tells the writer what
 * to write about, and every claim it then makes is still measured against the
 * real facts.
 */
function buildSubject(input: StoreGroundingInput): string | null {
  const niche = input.niche.trim();
  if (niche.length === 0) return null;

  const seeds = input.seeds
    .map((seed) => seed.trim())
    .filter((seed) => seed.length > 0)
    .slice(0, 3);

  return seeds.length > 0 ? `${niche} — in particular ${seeds.join(", ")}` : niche;
}

/**
 * Trimmed, de-duplicated, capped and length-limited.
 *
 * The caps are `copy-generation.ts`'s own — imported rather than re-declared,
 * so the pool this builds can never be one the brief then refuses.
 */
function tidy(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value.trim().replace(/\s+/g, " ").slice(0, MAX_FACT_LENGTH);
    if (trimmed.length === 0) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= MAX_FACTS) break;
  }
  return out;
}

/**
 * What the copy was written from — stated, never implied.
 *
 * ✨ derived is only honest when something really was derived, so this names
 * the crawl and says outright that no delivery was measured. A merchant reading
 * "based on your site" must not be able to read "based on what works".
 */
function describeBasis(input: StoreGroundingInput, services: boolean): string {
  const parts: string[] = [];
  if (input.niche.trim().length > 0) parts.push(`your site's niche ("${input.niche.trim()}")`);
  if (input.products.length > 0) {
    parts.push(
      services
        ? `${input.products.length} offering${input.products.length === 1 ? "" : "s"} AutoAds AI read from your pages`
        : `${input.products.length} product${input.products.length === 1 ? "" : "s"} AutoAds AI read from your pages`,
    );
  }
  if (input.policies.length > 0) parts.push("your published policies");

  if (parts.length === 0) {
    return (
      "AutoAds AI found almost nothing on your site to write from, so anything specific " +
      "will be blocked as unsupported. Re-crawl the site, or type the facts yourself."
    );
  }

  return (
    `Written from ${joinList(parts)}. Nothing was measured from ad delivery — no campaign ` +
    "from this business has run yet."
  );
}

function joinList(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * The store's grounding from a loaded `StoreContext`, for callers that want the
 * shop's facts without assembling the input themselves.
 *
 * ── WHY THE BUSINESS KIND IS NOT READ HERE ──
 *
 * `StoreContext` does not carry it, and this deliberately does not go and fetch
 * it. The hint's whole job in `buildStoreGrounding` is to decide WORDS — "sells"
 * against "provides", and whether a crawled figure may be quoted — and the one
 * caller of this helper is card copy, whose prompt forbids quoting a figure at
 * all. So the wording choice it would make is one that cannot apply, and reading
 * the field to pass it through would put §1's most sensitive identifier into a
 * route that has no use for it.
 */
export function storeGroundingFromContext(context: {
  niche: string;
  storeName: string | null;
  targetAudience: string | null;
  seeds: string[];
  snapshot: { extractedProducts?: { name: string; price?: number | null }[] } | null;
}): StoreGrounding {
  return buildStoreGrounding({
    niche: context.niche,
    storeName: context.storeName,
    targetAudience: context.targetAudience,
    businessKind: null,
    seeds: context.seeds,
    products: (context.snapshot?.extractedProducts ?? []).map((entry) => ({
      name: entry.name,
      price: entry.price ?? null,
    })),
    // Empty by construction: the crawl extracts no policies, so no policy claim
    // can trace to anything (D60).
    policies: [],
  });
}
