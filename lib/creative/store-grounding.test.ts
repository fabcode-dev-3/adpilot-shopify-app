import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { MIN_USEFUL_FACTS, buildStoreGrounding, type StoreGroundingInput } from "./store-grounding";
import { MAX_FACTS, MAX_FACT_LENGTH } from "./copy-generation";
import { checkGrounding } from "./grounding";

// ─────────────────────────────────────────────────────────────────────────────
// THE FACTS AN AD MAY BE WRITTEN FROM.
//
// This pool is what `grounding.ts` measures every generated claim against, so a
// guess in here would launder itself into approved copy. The tests are
// therefore mostly about what it REFUSES to say.
// ─────────────────────────────────────────────────────────────────────────────

const SHOP: StoreGroundingInput = {
  niche: "hand-thrown stoneware tableware",
  storeName: "Clayfield",
  targetAudience: "home cooks who host",
  businessKind: "ecommerce",
  seeds: ["stoneware mugs", "ceramic dinner plates"],
  products: [
    { name: "Ridged mug", price: 1200 },
    { name: "Dinner plate", price: null },
  ],
  policies: [],
};

const AGENCY: StoreGroundingInput = {
  ...SHOP,
  niche: "Shopify design and development",
  storeName: "Northbound",
  businessKind: "services",
  products: [
    { name: "Theme development", price: 45000 },
    { name: "Store migration", price: null },
  ],
};

// ── it derives, and only from what was read ─────────────────────────────────

test("a shop's facts are its niche, its products and their prices", () => {
  const grounding = buildStoreGrounding(SHOP);
  assert.ok(grounding.productFacts.some((fact) => /Clayfield sells hand-thrown/.test(fact)));
  assert.ok(grounding.productFacts.some((fact) => /Ridged mug is listed at 1200/.test(fact)));
  // A product with no price says so rather than inventing one.
  assert.ok(grounding.productFacts.some((fact) => /Dinner plate is one of the products/.test(fact)));
});

test("NO CURRENCY SYMBOL IS INVENTED", () => {
  // The crawl stores a bare number and never read the page's currency. Writing
  // "₹1200" here would put a currency on a merchant's ad that nobody read.
  const facts = buildStoreGrounding(SHOP).productFacts.join(" ");
  assert.doesNotMatch(facts, /[₹$£€]/);
  assert.match(facts, /in the site's own currency/);
});

test("A SERVICE'S PRICE IS DROPPED, and the offering is the evidence instead", () => {
  // A crawled figure beside a service is as often a starting-from or a
  // per-hour, and a headline built on it becomes a quoted price the merchant
  // never offered.
  const grounding = buildStoreGrounding(AGENCY);
  assert.doesNotMatch(grounding.productFacts.join(" "), /45000/);
  assert.ok(
    grounding.productFacts.some((fact) => /Theme development is one of the services/.test(fact)),
  );
  assert.ok(grounding.productFacts.some((fact) => /Northbound provides Shopify/.test(fact)));
});

test("an unknown business kind is treated as a shop, never as neither", () => {
  const unknown = buildStoreGrounding({ ...SHOP, businessKind: "unknown" });
  assert.ok(unknown.productFacts.some((fact) => /sells hand-thrown/.test(fact)));
});

test("a nameless business still produces facts, without inventing a name", () => {
  const grounding = buildStoreGrounding({ ...SHOP, storeName: null });
  assert.ok(grounding.productFacts.some((fact) => /^This shop sells/.test(fact)));
  assert.doesNotMatch(grounding.productFacts.join(" "), /null|undefined/);
});

test("a product with a blank name contributes NO fact rather than a vaguer one", () => {
  const grounding = buildStoreGrounding({
    ...SHOP,
    products: [{ name: "   ", price: 100 }, { name: "Ridged mug", price: null }],
  });
  assert.equal(grounding.productFacts.filter((fact) => /is one of the products/.test(fact)).length, 1);
});

// ── the policy pool is empty, and that is correct ───────────────────────────

test("THE POLICY POOL IS EMPTY TODAY, so every policy claim stays blocked (D60)", () => {
  // The crawl extracts products and branding and no policies. An ad may not
  // promise free shipping this app has never seen promised.
  assert.deepEqual(buildStoreGrounding(SHOP).policyFacts, []);

  // And the checker behaves accordingly, end to end.
  const blocked = checkGrounding({
    fields: {
      primaryText: "Free shipping on every order.",
      headline: "Mugs",
      description: "Buy now.",
    },
    facts: { product: buildStoreGrounding(SHOP).productFacts, policy: [] },
  });
  assert.ok(blocked.issues.length > 0, "a policy claim with no policy fact must be blocked");
});

test("a supplied policy DOES reach the pool, so the field is wired and not decorative", () => {
  const grounding = buildStoreGrounding({
    ...SHOP,
    policies: ["Free delivery on orders over 2000 in the site's own currency."],
  });
  assert.equal(grounding.policyFacts.length, 1);
});

// ── seeds steer the subject; they are never facts ───────────────────────────

test("A SEED IS NEVER A FACT — it is a derivation of a derivation", () => {
  // Seeds are AI-written from the crawl. Putting one in the evidence pool would
  // let the grounding check approve a claim tracing back to a term THIS APP
  // wrote rather than to anything on the merchant's site.
  const grounding = buildStoreGrounding(SHOP);
  for (const seed of SHOP.seeds) {
    assert.equal(
      grounding.productFacts.some((fact) => fact === seed),
      false,
      seed,
    );
  }
});

test("seeds narrow the SUBJECT, which only says what to write about", () => {
  const grounding = buildStoreGrounding(SHOP);
  assert.match(grounding.subject ?? "", /^hand-thrown stoneware tableware — in particular/);
  assert.match(grounding.subject ?? "", /stoneware mugs/);

  // No seeds is the niche alone, not a dangling "in particular".
  const bare = buildStoreGrounding({ ...SHOP, seeds: [] });
  assert.equal(bare.subject, "hand-thrown stoneware tableware");
});

test("a business with no niche has no subject rather than a made-up one", () => {
  assert.equal(buildStoreGrounding({ ...SHOP, niche: "  " }).subject, null);
});

// ── the pool obeys the brief's own caps ─────────────────────────────────────

test("THE CAPS ARE THE BRIEF'S OWN, so this pool can never be one it then refuses", () => {
  const many = buildStoreGrounding({
    ...SHOP,
    products: Array.from({ length: 40 }, (_, index) => ({
      name: `Product ${index}`,
      price: null,
    })),
  });
  assert.ok(many.productFacts.length <= MAX_FACTS);
  for (const fact of many.productFacts) {
    assert.ok(fact.length <= MAX_FACT_LENGTH);
  }
});

test("duplicates collapse, so one product listed twice is one fact", () => {
  const grounding = buildStoreGrounding({
    ...SHOP,
    products: [
      { name: "Ridged mug", price: 1200 },
      { name: "ridged mug", price: 1200 },
    ],
  });
  assert.equal(
    grounding.productFacts.filter((fact) => /Ridged mug is listed/i.test(fact)).length,
    1,
  );
});

// ── it says when there is too little ────────────────────────────────────────

test("A THIN CRAWL IS REPORTED BEFORE AN ALLOWANCE IS SPENT", () => {
  const thin = buildStoreGrounding({
    ...SHOP,
    niche: "",
    targetAudience: null,
    products: [],
  });
  assert.equal(thin.thin, true);
  assert.ok(thin.productFacts.length < MIN_USEFUL_FACTS);
  assert.match(thin.basis, /found almost nothing/);

  assert.equal(buildStoreGrounding(SHOP).thin, false);
});

test("THE BASIS NAMES WHAT IT CAME FROM, and denies what it did not", () => {
  // ✨ derived is only honest when something really was derived. A merchant
  // reading "based on your site" must not be able to read "based on what works".
  const basis = buildStoreGrounding(SHOP).basis;
  assert.match(basis, /hand-thrown stoneware tableware/);
  assert.match(basis, /2 products AutoAds AI read from your pages/);
  assert.match(basis, /Nothing was measured from ad delivery/);

  // A service business is described in its own words.
  assert.match(buildStoreGrounding(AGENCY).basis, /2 offerings AutoAds AI read/);
});

// ── the generator actually uses it ──────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

const GENERATE = source(
  "app/api/meta-pipelines/[metaPipelineId]/creative/generate/route.ts",
);

test("THE MERCHANT'S OWN FACTS WIN OUTRIGHT — the crawl only fills an empty pool", () => {
  // This is evidence, not an override. Someone who typed their own facts must
  // get exactly those.
  assert.match(GENERATE, /input\.productFacts\?\.length\s*\n?\s*\?\s*input\.productFacts/);
  assert.match(GENERATE, /input\.policyFacts\?\.length \? input\.policyFacts/);
});

test("the brief is still the gate, and the grounding check is untouched", () => {
  // Filling the pool must not weaken anything: `briefProblems` still runs and
  // still refuses before a job is enqueued.
  assert.match(GENERATE, /briefProblems\(brief\)/);
  const grounding = source("lib/creative/grounding.ts");
  assert.doesNotMatch(grounding, /store-grounding/);
});

test("business kind decides COPY here and gates nothing (§1)", () => {
  const grounding = source("lib/creative/store-grounding.ts");
  assert.doesNotMatch(grounding, /available:|\.filter\(.*businessKind|refuse/i);
  // The route passes it as one input among several, not as a branch.
  assert.match(GENERATE, /businessKind: workspace\.businessKind \?\? null/);
});
