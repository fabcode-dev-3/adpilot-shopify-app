// ─────────────────────────────────────────────────────────────────────────────
// DOES THE COPY DESCRIBE THE BUSINESS THE FACTS DESCRIBE? **PURE.**
//
// ── WHY THIS EXISTS ──
//
// `grounding.ts` blocks a claim that traces to nothing — a figure, a policy, a
// superlative. It does not block a NOUN. So a Shopify development agency,
// grounded as "The FabCode provides Shopify development and conversion
// optimisation", could be handed a concept that reads like a gallery shop and
// come back with "Discover our curated collection of fine art prints" — every
// word of it passing, because nothing in it is a number or a promise.
//
// Two deterministic checks close that, and both are decided by the FACTS:
//
//   1. SELLING FRAMING — "shop our…", "buy now", "our collection", "in stock".
//      Allowed only when the facts show this business sells products
//      (`hasProductEvidence`). A services fact sheet never does.
//   2. PHYSICAL-PRODUCT CATEGORIES — prints, artwork, jewellery, furniture…
//      Allowed only when the facts themselves name that category, whatever
//      the business is. A candle shop may not suddenly sell art prints either.
//
// ── IT DOES NOT READ THE BUSINESS TYPE, AND THAT IS DELIBERATE ──
//
// §1: the business type decides ad-copy WORDS and never gates anything, and the
// project's standing rule (`lib/store/boundary.test.ts`) is that a services
// workspace and a shop get the SAME checks and the SAME refusals. So this reads
// only the fact sheet — which `store-grounding.ts` already words as "sells" or
// "provides" — and a service business is protected because its facts say
// "provides", not because a branch here asked what kind of business it is.
//
// ── A JUDGEMENT, AND IT SAYS SO ──
//
// Both lists are this project's reading of what retail copy looks like. They
// are deliberately about SELLING and about THINGS: "optimise your checkout",
// "collection pages" and "more add-to-cart clicks" are what a conversion agency
// legitimately says, and none of them is on either list.
// ─────────────────────────────────────────────────────────────────────────────

export interface OfferingIssue {
  kind: "unsupported_offering";
  /** The phrase that triggered it, as it appeared. */
  phrase: string;
  field: string;
  /** OUR sentence, for a merchant. */
  message: string;
}

/**
 * Selling framing: the ADVERTISER offering goods to the reader. Phrased so the
 * vocabulary of a business that works ON shops ("your checkout", "product
 * pages", "add-to-cart rate") does not match.
 */
const SELLING_FRAMING =
  /\b(shop (?:now|our|the|online|today|this)|buy (?:now|online|today|yours|one|it|them|direct)|order (?:now|online|today|yours)|our (?:new )?(?:collections?|catalogue|catalog|range|products|store|shop|pieces|prints|designs)|curated (?:collection|selection|range)|new arrivals|in stock|while stocks? last|limited edition|best[- ]?sellers?|add (?:it |one |them )?to your (?:cart|basket|bag))\b/i;

/**
 * Physical-product categories a business can be made to appear to sell. Each
 * entry's HEAD is what must appear in the facts for the category to be
 * supported ("art prints" is supported by a fact naming "print").
 *
 * Deliberately excludes words a service business uses about its own work or
 * its clients' stores: "art" alone ("state of the art"), "store", "theme",
 * "product page", "checkout", "collection pages".
 */
const PRODUCT_CATEGORIES: readonly { pattern: RegExp; head: string }[] = [
  { pattern: /\b(?:fine |wall )?art prints?\b/i, head: "print" },
  { pattern: /\bprints\b/i, head: "print" },
  { pattern: /\bart ?works?\b/i, head: "artwork" },
  { pattern: /\b(?:fine|wall) art\b/i, head: "art" },
  { pattern: /\bart pieces?\b/i, head: "art" },
  { pattern: /\bpaintings?\b/i, head: "painting" },
  { pattern: /\bposters?\b/i, head: "poster" },
  { pattern: /\bcanvas(?:es)?\b/i, head: "canvas" },
  { pattern: /\bsculptures?\b/i, head: "sculpture" },
  { pattern: /\bgaller(?:y|ies)\b/i, head: "galler" },
  { pattern: /\bmuseums?\b/i, head: "museum" },
  { pattern: /\bexhibitions?\b/i, head: "exhibition" },
  { pattern: /\bsouvenirs?\b/i, head: "souvenir" },
  { pattern: /\bgifts?\b/i, head: "gift" },
  { pattern: /\bjewell?e?ry\b/i, head: "jewel" },
  { pattern: /\b(?:necklaces?|earrings?|bracelets?)\b/i, head: "" },
  { pattern: /\b(?:apparel|clothing|garments?)\b/i, head: "" },
  { pattern: /\b(?:t-?shirts?|tees|hoodies?|dresses|sneakers|shoes)\b/i, head: "" },
  { pattern: /\b(?:furniture|sofas?|armchairs?)\b/i, head: "" },
  { pattern: /\b(?:homeware|home ?d[eé]cor)\b/i, head: "" },
  { pattern: /\bcandles?\b/i, head: "candle" },
  { pattern: /\bmugs?\b/i, head: "mug" },
  { pattern: /\b(?:ceramics|pottery|stoneware|tableware)\b/i, head: "" },
  { pattern: /\b(?:cosmetics|skin ?care|perfumes?|fragrances?)\b/i, head: "" },
  { pattern: /\bhandbags?\b/i, head: "handbag" },
  { pattern: /\btoys?\b/i, head: "toy" },
  { pattern: /\bmerch(?:andise)?\b/i, head: "merch" },
];

/**
 * The facts show this business SELLS products.
 *
 * Every product fact this project builds says so in words —
 * `store-grounding.ts` writes "X sells …", "… is one of the products sold",
 * "… is listed at …", and a chosen Shopify product arrives as "… is a product
 * this shop sells". A service's facts say "provides" and "services this
 * business offers", and a fact that says that is never read as evidence even
 * if a niche happens to contain the word "sell".
 */
export function hasProductEvidence(facts: readonly string[]): boolean {
  return facts.some(
    (fact) =>
      /\b(?:sells?|sold|listed at)\b/i.test(fact) &&
      !/\bprovides\b|\bservices? (?:this business|we) offers?\b/i.test(fact),
  );
}

export function checkOfferingFit(input: {
  fields: Readonly<Record<string, string>>;
  /** Every fact the copy may draw on — product, card and store pools together. */
  facts: readonly string[];
}): OfferingIssue[] {
  const issues: OfferingIssue[] = [];
  const evidence = hasProductEvidence(input.facts);
  const factText = input.facts.join(" \n ").toLowerCase();

  for (const [field, raw] of Object.entries(input.fields)) {
    const text = typeof raw === "string" ? raw : "";
    if (text.trim().length === 0) continue;

    if (!evidence) {
      const framing = SELLING_FRAMING.exec(text);
      if (framing) {
        issues.push({
          kind: "unsupported_offering",
          phrase: framing[0],
          field,
          message:
            `"${framing[0]}" asks the reader to shop or buy, and nothing AutoAds AI read says ` +
            "this business sells products. Describe the service it provides instead.",
        });
      }
    }

    // ONE ISSUE PER PHRASE. "fine art prints" matches three entries; the first
    // (the longest, by the table's order) stands for the phrase, and a
    // narrower entry inside the same span adds nothing a merchant can act on.
    const claimed: [number, number][] = [];
    for (const { pattern, head } of PRODUCT_CATEGORIES) {
      const match = pattern.exec(text);
      if (!match) continue;
      const span: [number, number] = [match.index, match.index + match[0].length];
      if (claimed.some(([start, end]) => span[0] < end && span[1] > start)) continue;
      claimed.push(span);
      const key = head || singular(match[0].toLowerCase());
      // A WORD in the facts, never a substring: "Starter theme" must not
      // support "wall art", nor "…this shop sells" support "shoes".
      if (new RegExp(`\\b${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(factText)) continue;
      issues.push({
        kind: "unsupported_offering",
        phrase: match[0],
        field,
        message:
          `This makes the business appear to sell ${match[0].toLowerCase()}, and nothing ` +
          "AutoAds AI read says it does. Write only about what the facts say it offers.",
      });
    }
  }

  return issues;
}

/** "shoes" → "shoe", "dresses" → "dress", "galleries" → "gallery". Never "sho". */
function singular(word: string): string {
  if (/ies$/.test(word)) return word.replace(/ies$/, "y");
  if (/(?:ss|x|ch|sh)es$/.test(word)) return word.replace(/es$/, "");
  return word.replace(/s$/, "");
}
