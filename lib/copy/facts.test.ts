import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildCopyFacts,
  renderFactsBlock,
  pricingViolations,
  unsupportedPromises,
  sentencesOf,
  MAX_PRODUCT_FACTS,
} from "./facts";
import { checkGrounding } from "../creative/grounding";

const PRODUCTS = [
  { name: "Ganesha Canvas Print", description: "Printed on archival canvas.", price: 1879, url: "/p/1" },
  { name: "Madhubani Wall Art", description: "Traditional folk motifs.", price: 2499, url: "/p/2" },
];

const POLICY_PAGE = {
  url: "https://example.com/pages/returns-policy",
  title: "Returns Policy",
  markdown: "We offer a 7-day return window on every order. Free replacement if damaged in transit.",
};

// ── the pricing rule ────────────────────────────────────────────────────────

test("an e-commerce workspace gets its catalogue prices as facts", () => {
  const facts = buildCopyFacts({
    businessKind: "ecommerce",
    products: PRODUCTS,
    currencyCode: "inr",
  });
  assert.equal(facts.pricingAllowed, true);
  assert.ok(facts.product.some((f) => f.includes("INR 1879")));
});

test("a services workspace gets NO price facts at all", () => {
  const facts = buildCopyFacts({
    businessKind: "services",
    products: PRODUCTS,
    currencyCode: "INR",
  });
  assert.equal(facts.pricingAllowed, false);
  assert.ok(!facts.product.some((f) => /\b1879\b/.test(f)));
  assert.ok(!facts.product.some((f) => /is listed at/.test(f)));
  // The products themselves are still described — only the money is withheld.
  assert.ok(facts.product.some((f) => f.includes("Ganesha Canvas Print")));
});

test("an unknown workspace kind is treated as not-priceable, never as e-commerce", () => {
  const facts = buildCopyFacts({ businessKind: "unknown", products: PRODUCTS, currencyCode: "INR" });
  assert.equal(facts.pricingAllowed, false);
  assert.ok(!facts.product.some((f) => /1879/.test(f)));
});

test("a price with no known currency is omitted rather than guessed", () => {
  const facts = buildCopyFacts({ businessKind: "ecommerce", products: PRODUCTS, currencyCode: null });
  assert.equal(facts.pricingAllowed, true);
  assert.ok(!facts.product.some((f) => /is listed at/.test(f)));
});

test("a services campaign refuses a price even when the landing page publishes one", () => {
  const facts = buildCopyFacts({
    businessKind: "services",
    landingPageText: "Shopify Plus builds, packages from $999. Senior developers only.",
  });
  // The sentence is legitimate page evidence and IS in the pool …
  assert.ok(facts.product.some((f) => f.includes("$999")));
  // … and the campaign still may not print the number.
  const violations = pricingViolations({ headline: "Builds From $999" }, facts.pricingAllowed);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].field, "headline");
});

test("pricing violations cover rate-card shapes, not just currency symbols", () => {
  const found = pricingViolations(
    { h1: "Senior Devs at $20/hr", h2: "From 3500/month", h3: "Talk to a Senior Developer" },
    false,
  );
  assert.deepEqual(found.map((v) => v.field).sort(), ["h1", "h2"]);
});

test("an e-commerce campaign is not policed by this rule at all", () => {
  assert.deepEqual(pricingViolations({ headline: "Prints From ₹1,879" }, true), []);
});

// ── the two pools never cross ───────────────────────────────────────────────

test("a returns promise is policy evidence, not product evidence", () => {
  const facts = buildCopyFacts({ businessKind: "ecommerce", pages: [POLICY_PAGE] });
  assert.ok(facts.policy.some((f) => f.includes("7-day return window")));
  assert.ok(!facts.product.some((f) => f.includes("7-day return window")));
});

test("ordinary marketing prose on an ordinary page is not policy evidence", () => {
  const facts = buildCopyFacts({
    businessKind: "ecommerce",
    pages: [
      {
        url: "https://example.com/about",
        title: "About us",
        markdown: "We have been printing art in Jaipur since 2014 and love what we do.",
      },
    ],
  });
  assert.equal(facts.policy.length, 0);
});

test("with no crawled policy, a returns claim is blocked by the grounding check", () => {
  const facts = buildCopyFacts({ businessKind: "ecommerce", products: PRODUCTS });
  const verdict = checkGrounding({
    fields: { headline: "Free Returns On Every Order" },
    facts,
  });
  assert.equal(verdict.grounded, false);
  assert.equal(verdict.issues[0].kind, "unsupported_policy_claim");
});

test("with a crawled policy, the same claim is supported", () => {
  const facts = buildCopyFacts({ businessKind: "ecommerce", pages: [POLICY_PAGE] });
  const verdict = checkGrounding({
    fields: { description: "Free replacement if damaged in transit." },
    facts,
  });
  assert.equal(verdict.grounded, true);
});

// ── trust signals ───────────────────────────────────────────────────────────

test("verified promises are surfaced as trust signals for the prompt", () => {
  const facts = buildCopyFacts({ businessKind: "ecommerce", pages: [POLICY_PAGE] });
  assert.ok(facts.trustSignals.length > 0);
  assert.ok(facts.trustSignals.some((s) => /return window/i.test(s)));
});

// ── shape and safety ────────────────────────────────────────────────────────

test("markdown link syntax is stripped so a substring match can find the claim", () => {
  const sentences = sentencesOf("[Free shipping](/pages/shipping) on every order in India.");
  assert.ok(sentences[0].startsWith("Free shipping on every order"));
});

test("no crawl data yields empty pools rather than an invented business", () => {
  const facts = buildCopyFacts({ businessKind: "unknown" });
  assert.deepEqual(facts.product, []);
  assert.deepEqual(facts.policy, []);
  assert.deepEqual(facts.trustSignals, []);
});

test("fact pools are capped and deduplicated", () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ name: `Product ${i}`, description: "Same text." }));
  const facts = buildCopyFacts({ businessKind: "ecommerce", products: many });
  assert.ok(facts.product.length <= MAX_PRODUCT_FACTS);
  assert.equal(new Set(facts.product).size, facts.product.length);
});

// ── the rendered block ──────────────────────────────────────────────────────

test("the services block forbids prices in so many words", () => {
  const block = renderFactsBlock(buildCopyFacts({ businessKind: "services", products: PRODUCTS }));
  assert.ok(/services \/ lead-generation campaign/i.test(block));
  assert.ok(/Do NOT state a price/i.test(block));
});

test("the e-commerce block permits a quoted price and forbids converting it", () => {
  const block = renderFactsBlock(
    buildCopyFacts({ businessKind: "ecommerce", products: PRODUCTS, currencyCode: "INR" }),
  );
  assert.ok(/Never convert it/i.test(block));
});

test("an empty policy pool says so, rather than staying silent", () => {
  const block = renderFactsBlock(buildCopyFacts({ businessKind: "ecommerce", products: PRODUCTS }));
  assert.ok(/nothing published was found/i.test(block));
});

// ── promises the word lists were blind to ───────────────────────────────────

// The LANDING PAGE, because that is what feeds the product pool — ordinary page
// prose does not (see `buildCopyFacts`). Using a non-landing page here would
// make these tests pass for the wrong reason: the claim would be unsupported
// rather than supported, and the "allowed" cases would be vacuous.
// Supports NEITHER promise, so each "refused" case below is refused for the
// right reason. The "allowed" cases bring their own evidence.
const EVIDENCE = buildCopyFacts({
  businessKind: "services",
  landingPageText: "Senior Shopify Plus Developers. 250+ builds. We move stores without losing rankings.",
});

test("a guarantee phrased as an ABSENCE is refused — it is still a guarantee", () => {
  const found = unsupportedPromises(
    { description: "We move products and rankings without the downtime." },
    EVIDENCE,
  );
  assert.equal(found.length, 1);
  assert.ok(found[0].phrase.includes("downtime"));
});

test("the absence promise the evidence DOES state is allowed", () => {
  const stated = buildCopyFacts({
    businessKind: "services",
    landingPageText: "Zero downtime migrations, every time.",
  });
  assert.deepEqual(
    unsupportedPromises({ description: "Zero downtime migrations for your store." }, stated),
    [],
  );
  // …and the same phrase is refused where the evidence does NOT state it.
  assert.equal(
    unsupportedPromises({ description: "Zero downtime migrations." }, EVIDENCE).length,
    1,
  );
});

test("a promise about how the customer is served needs evidence too", () => {
  const found = unsupportedPromises({ headline: "Talk Directly To Senior Devs" }, EVIDENCE);
  assert.equal(found.length, 1);
  assert.ok(/directly/i.test(found[0].phrase));
});

test("an access promise the site actually makes is allowed", () => {
  const stated = buildCopyFacts({
    businessKind: "services",
    landingPageText: "Every client can talk directly to the developer building their store.",
  });
  assert.deepEqual(unsupportedPromises({ headline: "Talk Directly To Your Dev" }, stated), []);
});

test("ordinary service copy is not swept up by either rule", () => {
  assert.deepEqual(
    unsupportedPromises(
      {
        h1: "Senior Shopify Plus Developers",
        h2: "Custom Themes From Your Figma",
        h3: "Built To Convert, Not Just Look",
        d1: "Senior developers building stores that convert first and look great second.",
      },
      EVIDENCE,
    ),
    [],
  );
});

test("both rules report the phrase, so the repair pass knows what to avoid", () => {
  const found = unsupportedPromises(
    { a: "Zero downtime migrations", b: "A dedicated manager for every build" },
    EVIDENCE,
  );
  assert.equal(found.length, 2);
  assert.ok(found.every((v) => v.phrase.length > 0 && v.message.length > 20));
});
