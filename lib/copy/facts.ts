import type { BusinessKind } from "../domain/vocabulary";
import type { CreativeFacts } from "../creative/grounding";

// ─────────────────────────────────────────────────────────────────────────────
// THE EVIDENCE AD COPY MAY DRAW ON. **PURE.**
//
// `checkGrounding` (6d) asks one question of every claim: did a human state
// this? It cannot answer without a fact sheet, and this module is where a
// Workspace's own crawled site becomes one. Two pools, and they never cross —
// the asymmetry `grounding.ts` already establishes and asserts by test:
//
//   `product` — what the business makes, sells or does.
//   `policy`  — what the business PROMISES: returns, shipping, guarantees,
//               payment. A product description mentioning "returns" does not
//               licence a returns claim.
//
// ── PRICING IS AN E-COMMERCE FACT AND NOWHERE ELSE ──
//
// This is the rule the whole module is shaped around. A crawled catalogue price
// is a fact about a PRODUCT a shopper can put in a basket. A services business
// has no such thing: what a crawl finds on a lead-gen site is a starting-from
// figure, a package tier, a rate card that assumes scope, or a competitor's
// number quoted in a blog post — and an ad that prints any of those as "the
// price" is making a commitment nobody made.
//
// So `pricingAllowed` is `businessKind === "ecommerce"`, prices are excluded
// from the fact sheet entirely for anything else, and the drafter is told in so
// many words not to state one. That is NOT `businessKind` gating a feature —
// the forbidden branch CLAUDE.md names — it is `businessKind` choosing
// VOCABULARY, which is the one thing that file says it is for.
//
// A services campaign is not left with less to say. It is left with the things
// that are actually true of it: the deliverables the landing page names, the
// problems it says it solves, the clients it serves, the verified policy
// signals, and whatever customer-value context the pipeline itself carries.
//
// ── A PRICE ALSO NEEDS A CURRENCY ──
//
// `ExtractedProduct.price` is a bare number; the crawl does not record what it
// is denominated in. The currency comes from the connected Google Ads account,
// and when it is unknown the price is omitted rather than guessed — an ad that
// re-denominates ₹1,879 as $1,879 is a lie about price that every claim-word
// rule in the codebase would pass.
// ─────────────────────────────────────────────────────────────────────────────

/** Products the crawl found. The same shape `CrawlSnapshot.extractedProducts` has. */
export interface FactProduct {
  name?: string | null;
  description?: string | null;
  price?: number | null;
  url?: string | null;
}

/** A page the crawl read. */
export interface FactPage {
  url?: string | null;
  title?: string | null;
  markdown?: string | null;
}

export interface CopyFactsInput {
  businessKind: BusinessKind;
  /** The catalogue grounding block `seed-context.ts` already computes. */
  promptBlock?: string | null;
  niche?: string | null;
  products?: readonly FactProduct[] | null;
  pages?: readonly FactPage[] | null;
  /** The campaign's own landing page, when one is set and readable. */
  landingPageText?: string | null;
  /**
   * The connected account's currency. Absent means UNKNOWN, and an unknown
   * currency suppresses every price — see the header.
   */
  currencyCode?: string | null;
}

export interface CopyFacts extends CreativeFacts {
  /** Whether a price may appear in this campaign's copy at all. */
  pricingAllowed: boolean;
  /**
   * Verified promises found in the merchant's own pages, as short phrases.
   *
   * Shown to the drafter so it PREFERS a real guarantee over an invented one —
   * the failure this exists to prevent is a model writing "30-day returns" for
   * a store that publishes no returns policy while a real one sat unused.
   */
  trustSignals: string[];
}

/** How many fact lines each pool carries. Beyond this adds tokens, not evidence. */
export const MAX_PRODUCT_FACTS = 40;
export const MAX_POLICY_FACTS = 30;
export const MAX_TRUST_SIGNALS = 8;
/** Characters kept per fact line. Long enough to carry a claim, short enough to scan. */
export const MAX_FACT_CHARS = 400;

/**
 * Words that mark a sentence as a PROMISE rather than a description.
 *
 * Deliberately narrow and `\b`-anchored. A wide list turns every page into
 * policy evidence, which would licence exactly the invented guarantees the
 * pool exists to refuse.
 */
const POLICY_SIGNAL =
  /\b(return|returns|refund|refunds|exchange|exchanges|warrant(?:y|ies)|guarantee|guaranteed|shipping|delivery|dispatch|free\s+shipping|cash\s+on\s+delivery|cod|money[- ]back|replacement)\b/i;

/** URL or title shapes that mark a whole page as policy material. */
const POLICY_PAGE =
  /(return|refund|shipping|delivery|warrant|guarantee|exchange|terms|policy|policies|faq)/i;

function clean(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\s+/g, " ").trim();
}

function cap(text: string): string {
  return text.length <= MAX_FACT_CHARS ? text : `${text.slice(0, MAX_FACT_CHARS).trimEnd()}…`;
}

/**
 * Markdown noise removed, then split into sentences.
 *
 * Link syntax, images, headings and table pipes are stripped because a fact
 * pool is searched by substring: `[Free shipping](/shipping)` would not match
 * the claim "free shipping" written plainly in an ad.
 */
export function sentencesOf(markdown: string | null | undefined): string[] {
  const text = clean(
    (markdown ?? "")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[#>*_`|]+/g, " "),
  );
  if (!text) return [];
  return text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 12);
}

/**
 * Builds both fact pools from what this Workspace already crawled.
 *
 * NOTHING IS FETCHED and nothing is invented. An empty input yields empty
 * pools, which is the correct and interesting outcome rather than an error:
 * with no facts, every checkable claim is blocked and the only copy that
 * survives is copy that asserts nothing — which is the right answer for a
 * Workspace whose site has not been read.
 */
export function buildCopyFacts(input: CopyFactsInput): CopyFacts {
  const pricingAllowed = input.businessKind === "ecommerce";
  const currency = clean(input.currencyCode).toUpperCase();

  const product: string[] = [];
  const seenProduct = new Set<string>();
  const push = (pool: string[], seen: Set<string>, value: string, limit: number) => {
    const text = cap(clean(value));
    if (text.length < 3 || pool.length >= limit) return;
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    pool.push(text);
  };

  // The catalogue block seed generation already computed — the same description
  // of this business every other model call in the app is grounded against, so
  // ad copy cannot be written from a different idea of what the business sells.
  const block = clean(input.promptBlock);
  if (block) {
    for (const line of block.split(/\n+/)) push(product, seenProduct, line, MAX_PRODUCT_FACTS);
  }
  const niche = clean(input.niche);
  if (niche) push(product, seenProduct, niche, MAX_PRODUCT_FACTS);

  for (const item of input.products ?? []) {
    const name = clean(item.name);
    const description = clean(item.description);
    if (name) push(product, seenProduct, name, MAX_PRODUCT_FACTS);
    if (description) push(product, seenProduct, description, MAX_PRODUCT_FACTS);

    // THE PRICING RULE. A price enters the fact sheet only for an e-commerce
    // workspace AND only with the currency it is denominated in.
    if (pricingAllowed && currency && typeof item.price === "number" && Number.isFinite(item.price)) {
      push(
        product,
        seenProduct,
        `${name || "This product"} is listed at ${currency} ${item.price}`,
        MAX_PRODUCT_FACTS,
      );
    }
  }

  // The page every ad in this campaign opens. A claim printed on it is not an
  // invented one — this is what lets a true figure the merchant publishes
  // survive the grounding check instead of being refused as unsupported.
  for (const sentence of sentencesOf(input.landingPageText)) {
    push(product, seenProduct, sentence, MAX_PRODUCT_FACTS);
  }

  const policy: string[] = [];
  const seenPolicy = new Set<string>();
  const trustSignals: string[] = [];
  const seenTrust = new Set<string>();

  for (const page of input.pages ?? []) {
    const isPolicyPage = POLICY_PAGE.test(`${clean(page.url)} ${clean(page.title)}`);
    for (const sentence of sentencesOf(page.markdown)) {
      const promises = POLICY_SIGNAL.test(sentence);
      // A sentence on a policy page, or a promise sentence anywhere. Ordinary
      // marketing prose on an ordinary page is NOT policy evidence.
      if (!isPolicyPage && !promises) continue;
      push(policy, seenPolicy, sentence, MAX_POLICY_FACTS);
      if (promises && trustSignals.length < MAX_TRUST_SIGNALS) {
        const short = sentence.length <= 120 ? sentence : `${sentence.slice(0, 117).trimEnd()}…`;
        const key = short.toLowerCase();
        if (!seenTrust.has(key)) {
          seenTrust.add(key);
          trustSignals.push(short);
        }
      }
    }
  }

  return { product, policy, pricingAllowed, trustSignals };
}

/**
 * A price, rate or fee written into copy for a campaign that may not state one.
 *
 * ── WHY THIS IS NOT LEFT TO THE FACT SHEET ──
 *
 * `checkGrounding` already blocks a price no fact supports, and for a services
 * workspace the fact sheet holds no prices, so almost every invented figure is
 * caught there. ALMOST. A services landing page that says "packages from $999"
 * puts that sentence into the product pool as legitimate page evidence, and the
 * grounding check would then support the ad printing "$999" — a figure that on
 * a lead-gen campaign means "before scope", quoted to a searcher as the price.
 *
 * So the rule is enforced on its own terms rather than as a side effect of what
 * happened to be crawled: on a non-e-commerce campaign, a currency figure in ad
 * text is refused whatever the evidence says. The copy keeps the claim it can
 * actually stand behind, which is the deliverable rather than the number.
 */
/**
 * The WHOLE figure is captured, not just its first digit.
 *
 * `\$\s?\d` detects "$999" correctly and reports the phrase as "$9", which is
 * what the merchant is then shown and what the repair pass is told not to
 * imply — a correct refusal explained with a number that appears nowhere in the
 * copy. Detection and explanation come from the same match, so the match has to
 * cover the figure.
 */
const PRICE_TOKEN =
  /(?:₹|rs\.?|\$|€|£|inr|usd|eur|gbp)\s?\d[\d,]*(?:\.\d+)?[kml]?|\b\d[\d,]*(?:\.\d+)?\s?\/\s?(?:hr|hour|month|mo|yr|year|project|week|day)\b/i;

export interface PricingViolation {
  field: string;
  phrase: string;
  message: string;
}

/**
 * Every price claim in a set of fields that this campaign may not make.
 *
 * Returns an empty list when pricing IS allowed — an e-commerce campaign quoting
 * a catalogue price is the normal, correct case and this function has no opinion
 * about it beyond what `checkGrounding` already enforces.
 */
export function pricingViolations(
  fields: Readonly<Record<string, string>>,
  pricingAllowed: boolean,
): PricingViolation[] {
  if (pricingAllowed) return [];
  const out: PricingViolation[] = [];
  for (const [field, text] of Object.entries(fields)) {
    const match = PRICE_TOKEN.exec(typeof text === "string" ? text : "");
    if (!match) continue;
    out.push({
      field,
      phrase: match[0].trim(),
      message:
        "This is a services campaign, so a price, rate or fee here would be a commitment " +
        "made before anyone has scoped the work. Say what the customer gets instead.",
    });
  }
  return out;
}

/**
 * A promise that something WILL NOT happen — "without the downtime", "zero data
 * loss", "no disruption".
 *
 * ── WHY THIS NEEDED ITS OWN RULE ──
 *
 * The prohibited-claims list catches the WORD "guarantee". It does not catch a
 * guarantee phrased as an absence, and that is how one reached a live set here:
 * "We move products and rankings without the downtime", on evidence that
 * supports only "without losing rankings". Promising the absence of downtime is
 * a commitment about an outcome nobody underwrote — the same class of claim as
 * "guaranteed", wearing different words.
 */
const ABSENCE_PROMISE =
  /\b(?:without|with no|no|zero)\s+(?:the\s+|any\s+)?(downtime|data\s+loss|disruption|hassle|delays?|hidden\s+fees?|lock[-\s]?in|errors?|bugs?)\b/i;

/**
 * A promise about HOW the customer is served — who they reach and how directly.
 *
 * "Talk Directly To Senior Devs" is not a superlative, carries no number and
 * names no material, so every existing rule passes it. It is still a specific
 * service commitment: it tells a buyer what the engagement looks like, and a
 * business that routes enquiries through an account manager has just
 * mis-sold itself.
 */
const ACCESS_PROMISE =
  /\b(?:talk|speak|work|deal)\s+directly\s+(?:to|with)\b|\bdirect\s+access\s+to\b|\bdedicated\s+(?:account\s+)?(?:manager|developer|dev|team|engineer)\b/i;

/** Normalised containment, matching how the grounding checker reads evidence. */
function statedInEvidence(phrase: string, facts: CreativeFacts): boolean {
  const needle = phrase.replace(/\s+/g, " ").trim().toLowerCase();
  if (!needle) return false;
  return [...facts.product, ...facts.policy].some((fact) =>
    fact.replace(/\s+/g, " ").toLowerCase().includes(needle),
  );
}

export interface PromiseViolation {
  field: string;
  phrase: string;
  message: string;
}

/**
 * Promises the evidence does not support.
 *
 * Both rules are EVIDENCE-CHECKED, not banned outright: a business whose own
 * site says "zero downtime migrations" may say it in an ad, and one whose site
 * offers a dedicated developer may promise one. What is refused is the claim
 * this app cannot trace — which is the same standard every other claim is held
 * to, applied to two shapes the word lists were blind to.
 */
export function unsupportedPromises(
  fields: Readonly<Record<string, string>>,
  facts: CreativeFacts,
): PromiseViolation[] {
  const out: PromiseViolation[] = [];

  for (const [field, raw] of Object.entries(fields)) {
    const text = typeof raw === "string" ? raw : "";
    if (!text.trim()) continue;

    const absence = ABSENCE_PROMISE.exec(text);
    if (absence && !statedInEvidence(absence[0], facts)) {
      out.push({
        field,
        phrase: absence[0].trim(),
        message:
          "This promises that something will NOT happen, which is a guarantee however it is " +
          "worded, and your site does not state it. Say what you do rather than what will not go wrong.",
      });
    }

    const access = ACCESS_PROMISE.exec(text);
    if (access && !statedInEvidence(access[0], facts)) {
      out.push({
        field,
        phrase: access[0].trim(),
        message:
          "This promises how the customer will be served, and nothing on your site states it. " +
          "Describe the work rather than the access arrangement.",
      });
    }
  }

  return out;
}

/**
 * The fact sheet as a prompt block, plus the rule that governs prices.
 *
 * ONE renderer, so the sheet the drafter reads and the sheet the checker
 * searches are built from the same array — a prompt that showed facts the
 * checker does not hold would produce copy this app then blocks, which reads to
 * a merchant as the generator arguing with itself.
 */
export function renderFactsBlock(facts: CopyFacts): string {
  const parts: string[] = [];

  parts.push(
    facts.product.length > 0
      ? `WHAT THIS BUSINESS ACTUALLY OFFERS (read from its own website — every material claim you make must already be here):\n${facts.product
          .map((f) => `- ${f}`)
          .join("\n")}`
      : "WHAT THIS BUSINESS ACTUALLY OFFERS: nothing has been read from this site yet. Make NO factual claim about what it sells, how it is made, or where it comes from.",
  );

  parts.push(
    facts.policy.length > 0
      ? `WHAT THIS BUSINESS PUBLICLY PROMISES (its own published terms — the ONLY licence for a returns, shipping, delivery, guarantee or payment claim):\n${facts.policy
          .map((f) => `- ${f}`)
          .join("\n")}`
      : "WHAT THIS BUSINESS PUBLICLY PROMISES: nothing published was found. Do NOT state a return window, a guarantee, free shipping, a delivery time, a payment method or a discount code — none of them can be supported.",
  );

  if (facts.trustSignals.length > 0) {
    parts.push(
      `VERIFIED TRUST SIGNALS (real, and the strongest material available — PREFER these over any generic reassurance):\n${facts.trustSignals
        .map((f) => `- ${f}`)
        .join("\n")}`,
    );
  }

  parts.push(
    facts.pricingAllowed
      ? "PRICES: you may quote a price ONLY exactly as it appears above, in the currency stated there. Never convert it, never round it, never invent one."
      : "PRICES: this is a services / lead-generation campaign. Do NOT state a price, a rate, a fee, a discount, a package cost or a starting-from figure of any kind — no figure quoted here would be a commitment this business has made. Sell the outcome, the deliverable and the expertise instead.",
  );

  return parts.join("\n\n");
}
