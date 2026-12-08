import { test } from "node:test";
import assert from "node:assert/strict";

import {
  classifyBusinessKind,
  shouldReplaceBusinessKind,
  DECISIVE_MARGIN,
  MIN_EVIDENCE_SCORE,
  PRICED_SHARE_MIN,
  SERVICE_WORD_MIN_HITS,
  UNPRICED_MIN_ITEMS,
  type BusinessKindInput,
} from "./business-kind";
import { BUSINESS_KIND_VALUES } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// PRODUCT-BASED OR SERVICE-BASED — a HINT, and it must know when it does not
// know.
//
// `businessKind` never gates a feature (spec §1), so the cost of a wrong answer
// is a slightly-off noun in a sentence. That is what makes this classifier
// acceptable at all, and it is also why `unknown` is cheap: there is no screen
// that breaks on it, and no capability that depends on it.
//
// The property that actually matters here is the one the "a failed read is never
// a finding" rule protects: A SHOP WHOSE CRAWL SAW LITTLE MUST NOT BE CALLED A
// SERVICE BUSINESS. Roughly half of these tests are that.
// ─────────────────────────────────────────────────────────────────────────────

/** A real Shopify storefront's crawl, in the shape the snapshot stores. */
const STOREFRONT: BusinessKindInput = {
  niche: "canvas wall art prints",
  offerings: [
    { name: "Ganesha Canvas Wall Art", price: 2499 },
    { name: "Krishna Canvas Wall Art", price: 2499 },
    { name: "Madhubani Folk Painting", price: 1899 },
    { name: "Abstract Geometric Print", price: 3200 },
    { name: "About Our Studio", price: null },
  ],
  discoveredUrls: [
    { url: "https://s.com/products/ganesha-canvas", pageType: "product" },
    { url: "https://s.com/products/krishna-canvas", pageType: "product" },
    { url: "https://s.com/products/madhubani", pageType: "product" },
    { url: "https://s.com/collections/religious", pageType: "collection" },
    { url: "https://s.com/collections/abstract", pageType: "collection" },
    { url: "https://s.com/cart", pageType: "other" },
    { url: "https://s.com/about", pageType: "about" },
  ],
  pageUrls: ["https://s.com/", "https://s.com/collections/religious"],
};

/**
 * The live services site this was first read against — a Shopify agency.
 *
 * Its offering list is verbatim from the crawl, INCLUDING "checkout & Liquid",
 * which is the fixture that pins the URL-paths-only rule for the checkout
 * signal.
 */
const AGENCY: BusinessKindInput = {
  niche: null,
  offerings: [
    { name: "Shopify & Shopify Plus builds", price: null },
    { name: "Conversion rate optimisation", price: null },
    { name: "Speed & Core Web Vitals", price: null },
    { name: "Migration to Shopify", price: null },
    { name: "Custom apps, checkout & Liquid", price: null },
    { name: "Headless & Hydrogen", price: null },
  ],
  discoveredUrls: [
    { url: "https://a.com/services", pageType: "navigation" },
    { url: "https://a.com/about", pageType: "about" },
    { url: "https://a.com/contact", pageType: "contact" },
  ],
  pageUrls: ["https://a.com/", "https://a.com/services"],
};

// ── the two real sites ───────────────────────────────────────────────────────

test("a Shopify storefront reads as ecommerce", () => {
  const verdict = classifyBusinessKind(STOREFRONT);
  assert.equal(verdict.kind, "ecommerce");
  assert.ok(verdict.ecommerceScore >= MIN_EVIDENCE_SCORE);
  assert.equal(verdict.servicesScore, 0, "nothing on it looks like work performed");
  assert.match(verdict.basis, /product-based/);
  // The basis names the EVIDENCE, not just the conclusion.
  assert.match(verdict.basis, /cart or checkout/);
  assert.match(verdict.basis, /3 product pages/);
});

test("A SHOPIFY AGENCY READS AS SERVICES, and the word \"checkout\" does not fool it", () => {
  // THE fixture this module was written against. "Custom apps, checkout &
  // Liquid" is a service SOLD TO shops, and matching offering names for
  // checkout words would score a web agency as a storefront.
  const verdict = classifyBusinessKind(AGENCY);
  assert.equal(verdict.kind, "services");
  assert.equal(verdict.ecommerceScore, 0, "no checkout signal from an offering NAME");
  assert.ok(verdict.servicesScore >= MIN_EVIDENCE_SCORE);
  assert.match(verdict.basis, /service-based/);
});

test("the same agency, once its owner confirms the niche, is only more certain", () => {
  const verdict = classifyBusinessKind({
    ...AGENCY,
    niche: "shopify development and conversion optimisation",
  });
  assert.equal(verdict.kind, "services");
  assert.match(verdict.basis, /a niche naming work performed/);
});

// ── the property that matters most ───────────────────────────────────────────

test("A SHOP WHOSE CRAWL SAW ALMOST NOTHING IS `unknown`, NOT `services`", () => {
  // The whole point of scoring both sides on their OWN evidence. A crawl that
  // hit a bot wall, or spent its page budget on blog posts, has no product
  // pages — and "no product pages" must never become "this is a service
  // business", which is a confident answer derived from an absence.
  const blocked = classifyBusinessKind({
    niche: "canvas wall art prints",
    offerings: [],
    discoveredUrls: [{ url: "https://s.com/", pageType: "navigation" }],
    pageUrls: ["https://s.com/"],
  });
  assert.equal(blocked.kind, "unknown");
  assert.equal(blocked.servicesScore, 0, "an absence scored nothing for either side");
});

test("an empty crawl is `unknown`, and says so without inventing evidence", () => {
  const verdict = classifyBusinessKind({});
  assert.equal(verdict.kind, "unknown");
  assert.deepEqual(verdict.signals, []);
  assert.match(verdict.basis, /Not enough on this website/);
});

test("evidence below the floor is `unknown` even when one side leads", () => {
  // ONE product page is a signal and not a verdict. Deliberately no priced
  // offering here: a single item that happens to carry a price is a 100% priced
  // share, which is worth 2 and would take this fixture TO the floor rather
  // than below it. That is the correct behaviour and it is asserted separately
  // below — this test is about the floor itself.
  const verdict = classifyBusinessKind({
    discoveredUrls: [{ url: "https://s.com/products/a", pageType: "product" }],
  });
  assert.ok(verdict.ecommerceScore > verdict.servicesScore);
  assert.ok(
    verdict.ecommerceScore < MIN_EVIDENCE_SCORE,
    `one product page scored ${verdict.ecommerceScore}, which must be under the floor`,
  );
  assert.equal(verdict.kind, "unknown");
  assert.match(verdict.basis, /Not enough to tell/);
});

test("a product page PLUS priced offerings does clear the floor", () => {
  // The companion to the test above, so the boundary is pinned from both sides
  // rather than only from below.
  const verdict = classifyBusinessKind({
    offerings: [{ name: "A Thing", price: 10 }],
    discoveredUrls: [{ url: "https://s.com/products/a", pageType: "product" }],
  });
  assert.ok(verdict.ecommerceScore >= MIN_EVIDENCE_SCORE);
  assert.equal(verdict.kind, "ecommerce");
});

test("A MIXED BUSINESS IS `unknown` RATHER THAN WHICHEVER SIDE SCORED ONE MORE", () => {
  // A shop that also sells a consultation, or an agency with a merch page. For a
  // value whose only job is to pick the right noun, "mixed" is better served by
  // `unknown` than by a one-point lead.
  // A pottery studio that both sells its work and teaches: priced items and
  // product pages on one side, classes and a booking page on the other, and a
  // niche that commits to neither.
  const verdict = classifyBusinessKind({
    niche: "handmade ceramics",
    offerings: [
      { name: "Handmade Ceramic Mug", price: 24 },
      { name: "Ceramic Bowl", price: 30 },
      { name: "Beginner Pottery Classes", price: null },
      { name: "Private Pottery Lessons", price: null },
    ],
    discoveredUrls: [
      { url: "https://s.com/products/mug", pageType: "product" },
      { url: "https://s.com/products/bowl", pageType: "product" },
      { url: "https://s.com/book-a-class", pageType: "other" },
    ],
  });
  assert.equal(verdict.ecommerceScore, 3);
  assert.equal(verdict.servicesScore, 3);
  assert.ok(Math.abs(verdict.ecommerceScore - verdict.servicesScore) < DECISIVE_MARGIN);
  assert.equal(verdict.kind, "unknown");
  assert.match(verdict.basis, /reads as both/);
});

test("a studio that MOSTLY teaches does commit to services", () => {
  // The counterpart, so the margin rule is shown deciding rather than only
  // abstaining: add the owner's own words and the lead becomes decisive. This
  // is the same fixture as above plus a niche that names the work.
  const verdict = classifyBusinessKind({
    niche: "ceramics and pottery classes",
    offerings: [
      { name: "Handmade Ceramic Mug", price: 24 },
      { name: "Ceramic Bowl", price: 30 },
      { name: "Beginner Pottery Classes", price: null },
      { name: "Private Pottery Lessons", price: null },
    ],
    discoveredUrls: [
      { url: "https://s.com/products/mug", pageType: "product" },
      { url: "https://s.com/products/bowl", pageType: "product" },
      { url: "https://s.com/book-a-class", pageType: "other" },
    ],
  });
  assert.equal(verdict.kind, "services");
  assert.ok(verdict.servicesScore - verdict.ecommerceScore >= DECISIVE_MARGIN);
});

// ── the individual signals ───────────────────────────────────────────────────

test("a checkout path is read from URLs ONLY — never from a page title or an offering", () => {
  const fromUrl = classifyBusinessKind({
    discoveredUrls: [{ url: "https://s.com/checkout", pageType: "other" }],
  });
  assert.ok(fromUrl.signals.includes("a cart or checkout page"));

  // The same word in an offering name contributes NOTHING to the ecommerce side.
  const fromName = classifyBusinessKind({
    offerings: [
      { name: "Checkout customisation", price: null },
      { name: "Cart recovery setup", price: null },
      { name: "Basket abandonment emails", price: null },
    ],
  });
  assert.equal(fromName.ecommerceScore, 0);
});

test("a crawled PAGE url counts as well as a discovered one", () => {
  // Both are real URLs on the business's own site; only one of the two lists is
  // populated on a small crawl.
  const verdict = classifyBusinessKind({ pageUrls: ["https://s.com/cart"] });
  assert.ok(verdict.signals.includes("a cart or checkout page"));
});

test("a listed price is a product signal, and its absence is a service signal", () => {
  const priced = classifyBusinessKind({
    offerings: [
      { name: "Thing A", price: 10 },
      { name: "Thing B", price: 20 },
      { name: "Thing C", price: null },
      { name: "Thing D", price: null },
    ],
  });
  assert.equal(2 / 4 >= PRICED_SHARE_MIN, true);
  assert.ok(priced.ecommerceScore >= 2);

  const unpriced = classifyBusinessKind({
    offerings: Array.from({ length: UNPRICED_MIN_ITEMS }, (_, i) => ({
      name: `Offering ${i}`,
      price: null,
    })),
  });
  assert.ok(unpriced.servicesScore >= 1);
  assert.match(unpriced.signals.join(" "), /none with a listed price/);
});

test("too few unpriced offerings means nothing either way", () => {
  const verdict = classifyBusinessKind({
    offerings: [{ name: "Only Thing", price: null }],
  });
  assert.equal(verdict.servicesScore, 0);
  assert.equal(verdict.kind, "unknown");
});

test("ONE service word is not a verdict — a shop can sell a book about marketing", () => {
  const oneHit = classifyBusinessKind({
    offerings: [
      { name: "Digital Marketing Handbook", price: 29 },
      { name: "Ceramic Mug", price: 24 },
      { name: "Linen Throw", price: 55 },
    ],
  });
  assert.equal(
    oneHit.signals.some((s) => s.includes("work performed")),
    false,
    `one hit is below the floor of ${SERVICE_WORD_MIN_HITS}`,
  );
  assert.equal(oneHit.kind === "services", false);
});

test("a booking path is positive service evidence — INCLUDING the hyphenated CTA slugs", () => {
  // You book a consultation; you do not book a cushion.
  //
  // The first two are the ones the first version of `BOOKING_PATH` could not
  // match, and they are the exact shapes a real CTA takes. `/book-a-appointment`
  // is verbatim from the reference's live agency crawl.
  for (const path of [
    "https://a.com/book-a-appointment",
    "https://a.com/get-a-quote",
    "https://a.com/request-a-quote",
    "https://a.com/free-quote",
    "https://a.com/schedule-a-demo",
    "https://a.com/book-now",
    "https://a.com/booking",
    "https://a.com/consultation",
    "https://a.com/consulting-services",
    "https://a.com/schedule",
    "https://a.com/get-started",
    "https://a.com/enquiry?ref=nav",
  ]) {
    const verdict = classifyBusinessKind({ discoveredUrls: [{ url: path, pageType: "other" }] });
    assert.ok(
      verdict.signals.includes("a booking or quote page"),
      `${path} must read as a booking page`,
    );
  }

  // …and a path that merely CONTAINS a booking word inside a longer token does
  // not fire, so `/bookshop` and `/notebooks` are not service evidence.
  for (const path of ["https://s.com/bookshop", "https://s.com/collections/notebooks"]) {
    const verdict = classifyBusinessKind({ discoveredUrls: [{ url: path, pageType: "other" }] });
    assert.equal(
      verdict.signals.includes("a booking or quote page"),
      false,
      `${path} must NOT read as a booking page`,
    );
  }
});

test("a `/products/` path does not need the classifier's own page type to be trusted", () => {
  // The stored `pageType` is what counts for the product signal, because it is
  // the classifier's considered answer rather than a second regex here. A path
  // stored as something else contributes through no product signal at all.
  const verdict = classifyBusinessKind({
    discoveredUrls: [
      { url: "https://s.com/products/a", pageType: "other" },
      { url: "https://s.com/products/b", pageType: "other" },
      { url: "https://s.com/products/c", pageType: "other" },
    ],
  });
  assert.equal(verdict.ecommerceScore, 0, "no second URL classifier lives in this module");
});

test("malformed and blank inputs never throw", () => {
  const verdict = classifyBusinessKind({
    niche: "   ",
    offerings: [{ name: null }, { name: "  " }, { name: "Real", price: undefined }],
    discoveredUrls: [{ url: null, pageType: null }, { url: "not a url", pageType: "product" }],
    pageUrls: [null, undefined, ""],
  });
  assert.ok(BUSINESS_KIND_VALUES.includes(verdict.kind));
});

test("every verdict is one of the SCHEMA'S allowed values", () => {
  // The field is enum-validated in Mongoose. Normalising on the writer's side is
  // what keeps that validator able to fire only on a bug.
  for (const input of [STOREFRONT, AGENCY, {}]) {
    assert.ok(
      BUSINESS_KIND_VALUES.includes(classifyBusinessKind(input).kind),
      "a verdict outside the union would be refused at write time",
    );
  }
});

test("the classifier is deterministic", () => {
  // Two activations of the same crawl must not disagree.
  assert.deepEqual(classifyBusinessKind(STOREFRONT), classifyBusinessKind(STOREFRONT));
  assert.deepEqual(classifyBusinessKind(AGENCY), classifyBusinessKind(AGENCY));
});

// ── what may overwrite what ──────────────────────────────────────────────────

test("`unknown` NEVER OVERWRITES A REAL ANSWER", () => {
  // A recrawl that saw less than the last one — a bot wall, a redesign, a
  // smaller page budget — must not demote a business to "we do not know". The
  // previous answer came from a crawl that DID see enough, and nothing has
  // contradicted it. "A failed read is never a finding", applied to a weaker read.
  assert.equal(shouldReplaceBusinessKind("ecommerce", "unknown"), false);
  assert.equal(shouldReplaceBusinessKind("services", "unknown"), false);
  assert.equal(shouldReplaceBusinessKind("unknown", "unknown"), false);
  assert.equal(shouldReplaceBusinessKind(null, "unknown"), false);
});

test("a real answer replaces `unknown`, and replaces a DIFFERENT real answer", () => {
  // The second half is the point of re-deriving it at all: a business that
  // pivoted from selling products to selling services should stop being
  // described as a shop.
  assert.equal(shouldReplaceBusinessKind("unknown", "ecommerce"), true);
  assert.equal(shouldReplaceBusinessKind("unknown", "services"), true);
  assert.equal(shouldReplaceBusinessKind("ecommerce", "services"), true);
  assert.equal(shouldReplaceBusinessKind("services", "ecommerce"), true);
  assert.equal(shouldReplaceBusinessKind(null, "ecommerce"), true);
  assert.equal(shouldReplaceBusinessKind(undefined, "services"), true);
});

test("an unchanged answer is not rewritten", () => {
  // No write, so no `updatedAt` churn on a Workspace nothing about which changed.
  assert.equal(shouldReplaceBusinessKind("ecommerce", "ecommerce"), false);
  assert.equal(shouldReplaceBusinessKind("services", "services"), false);
});
