import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { checkOfferingFit, hasProductEvidence } from "./offering-fit";
import { buildStoreGrounding } from "./store-grounding";
import { buildCopyPrompt, briefFingerprint, type CreativeBriefInput } from "./brief";
import { generateMetaCopy, type CopyGenerationPorts } from "./copy-generation";
import { CREATIVE_CONCEPT_VALUES, CREATIVE_STYLES } from "./concepts";
import { subjectGrounding } from "../shopify/ad-subject";
import { parseJobPayload, JobPayloadError } from "../queue/payload";
import type { RecordVariantInput } from "../db/repo/creative";

// ─────────────────────────────────────────────────────────────────────────────
// A SERVICE BUSINESS MUST NOT BE MADE TO APPEAR TO SELL THINGS.
//
// The reported case: The FabCode, grounded as a Shopify development and
// conversion-optimisation agency, was given museum / art-retail copy. These
// tests use that grounding, feed the generator exactly that kind of reply under
// art- and product-leaning concepts, and assert none of it can be proposed —
// while a genuine shop keeps its product-selling language.
// ─────────────────────────────────────────────────────────────────────────────

const WORKSPACE = "11111111-2222-4333-8444-555555555555";
const PIPELINE = "b1f3c2d4-0000-4000-8000-000000000001";
const BATCH = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

/** The FabCode, grounded exactly the way the generate route grounds a crawl. */
const FABCODE = buildStoreGrounding({
  niche: "Shopify development and conversion rate optimisation",
  storeName: "The FabCode",
  targetAudience: "Shopify brands",
  businessKind: "services",
  seeds: ["shopify developer", "shopify cro"],
  products: [
    { name: "Shopify theme development", price: 2500 },
    { name: "Conversion rate optimisation" },
  ],
  policies: [],
});

/** A genuine shop, grounded the same way. */
const CLAYFIELD = buildStoreGrounding({
  niche: "hand-thrown stoneware tableware",
  storeName: "Clayfield",
  targetAudience: null,
  businessKind: "ecommerce",
  seeds: [],
  products: [{ name: "Ridged stoneware mug", price: 1200 }],
  policies: [],
});

function brief(
  grounding: typeof FABCODE,
  overrides: Partial<CreativeBriefInput> = {},
): CreativeBriefInput {
  return {
    workspaceId: WORKSPACE,
    businessName: grounding === FABCODE ? "The FabCode" : "Clayfield",
    landingPageUrl: grounding === FABCODE ? "https://thefabcode.org" : "https://clayfield.com",
    facts: { product: grounding.productFacts, policy: grounding.policyFacts },
    subject: grounding.subject,
    offering: grounding.offering,
    concept: null,
    style: null,
    callToAction: "SHOP_NOW",
    placement: "feed_square",
    variantCount: 3,
    ...overrides,
  };
}

function ports(reply: unknown): { ports: CopyGenerationPorts; recorded: RecordVariantInput[]; prompts: string[] } {
  const recorded: RecordVariantInput[] = [];
  const prompts: string[] = [];
  return {
    recorded,
    prompts,
    ports: {
      callAi: async (_options, prompt, parse) => {
        prompts.push(prompt);
        return { ok: true, value: parse(JSON.stringify(reply)) };
      },
      recordVariants: async (_ws, variants) => {
        recorded.push(...variants);
        return [];
      },
      appendAudit: async () => {},
    },
  };
}

async function run(b: CreativeBriefInput, reply: unknown) {
  const harness = ports(reply);
  const result = await generateMetaCopy(
    { brief: b, metaPipelineId: PIPELINE, batchId: BATCH, actorUserId: null },
    harness.ports,
  );
  return { result, ...harness };
}

/** What an art-leaning concept pulled a service business into. */
const MUSEUM_REPLY = {
  variants: [
    {
      primaryText: "Discover our curated collection of fine art prints, inspired by the museum.",
      headline: "Museum-quality wall art",
      description: "Shop the gallery",
    },
    {
      primaryText: "Shop now for original paintings and posters for every room.",
      headline: "Artwork for your walls",
      description: "Gifts for art lovers",
    },
    {
      primaryText: "The FabCode builds Shopify themes and optimises conversion for Shopify brands.",
      headline: "Shopify stores that convert",
      description: "Theme development and CRO",
    },
  ],
};

// ── the grounding already says what the business is ─────────────────────────

test("The FabCode is grounded as a SERVICE, and its facts show no products", () => {
  assert.match(FABCODE.offering, /The FabCode is a SERVICE business/);
  assert.match(FABCODE.offering, /never tell the reader to shop, buy or order/);
  assert.match(FABCODE.offering, /artwork, prints, gifts or merchandise/);
  assert.equal(hasProductEvidence(FABCODE.productFacts), false);
  // A genuine shop's facts DO show products.
  assert.match(CLAYFIELD.offering, /Clayfield is a SHOP/);
  assert.equal(hasProductEvidence(CLAYFIELD.productFacts), true);
});

test("an UNKNOWN business is told the facts decide — never treated as a shop", () => {
  const unknown = buildStoreGrounding({
    niche: "", storeName: "Acme", targetAudience: null, businessKind: null,
    seeds: [], products: [], policies: [],
  });
  assert.match(unknown.offering, /only what the facts above say/);
  assert.doesNotMatch(unknown.offering, /SHOP|SERVICE/);
});

// ── the prompt: offering first, concept and angle as style only ─────────────

test("the prompt states what the business offers, ABOVE the concept and angle", () => {
  const prompt = buildCopyPrompt(brief(FABCODE, { concept: "gift", style: "premium" }));
  const offering = prompt.indexOf("WHAT THIS BUSINESS OFFERS");
  const style = prompt.indexOf("THE TONE AND CONCEPT BELOW CHANGE HOW YOU SAY IT");
  const tone = prompt.indexOf("TONE:");
  assert.ok(offering > 0, "the offering block is missing");
  assert.ok(style > offering && tone > style, "concept/angle must come after, and be framed as style");
  assert.match(prompt, /The FabCode is a SERVICE business/);
  assert.match(prompt, /Never make the business appear to sell a product, category, collection/);
  assert.match(prompt, /never invent a service it does not offer/);
});

test("with no offering and no concept, the new blocks are absent (older jobs unchanged)", () => {
  const prompt = buildCopyPrompt(brief(FABCODE, { offering: undefined }));
  assert.doesNotMatch(prompt, /WHAT THIS BUSINESS OFFERS/);
  assert.doesNotMatch(prompt, /THE TONE AND CONCEPT BELOW/);
  // And an absent offering leaves the fingerprint as it was.
  assert.equal(
    briefFingerprint(brief(FABCODE, { offering: undefined }), "copy"),
    briefFingerprint(brief(FABCODE, { offering: null }), "copy"),
  );
});

// ── generation: the reported case, single image ────────────────────────────

test("THE FABCODE CANNOT BE PROPOSED MUSEUM / ART-RETAIL COPY — single image", async () => {
  const { result, recorded } = await run(brief(FABCODE), MUSEUM_REPLY);

  assert.equal(result.ok, true);
  const [museum, paintings, genuine] = recorded;
  for (const row of [museum, paintings]) {
    assert.equal(row.status, "blocked", `"${row.headline}" must not be offered`);
    assert.equal(row.issueKind, "unsupported_offering");
    assert.ok(row.issues?.some((issue) => issue.kind === "unsupported_offering"));
  }
  // The copy that actually describes the agency is still proposed.
  assert.equal(genuine.status, "proposed");
  assert.equal(genuine.issues, undefined);
});

test("NO CONCEPT OR ANGLE CAN OVERRIDE IT — every product-leaning direction is blocked the same", async () => {
  for (const concept of CREATIVE_CONCEPT_VALUES) {
    for (const style of [null, ...CREATIVE_STYLES.map((s) => s.value)]) {
      const { recorded } = await run(brief(FABCODE, { concept, style }), MUSEUM_REPLY);
      assert.equal(recorded[0].status, "blocked", `${concept}/${style} let art-retail copy through`);
      assert.equal(recorded[1].status, "blocked", `${concept}/${style} let art-retail copy through`);
    }
  }
});

test("the reasons name the phrase and never the business type", async () => {
  const { recorded } = await run(brief(FABCODE), MUSEUM_REPLY);
  const phrases = (recorded[0].issues ?? []).map((issue) => issue.phrase.toLowerCase());
  assert.ok(phrases.some((p) => p.includes("curated collection")));
  assert.ok(phrases.some((p) => p.includes("art prints")));
  assert.ok(phrases.some((p) => p.includes("museum")));
  for (const issue of recorded[0].issues ?? []) {
    assert.doesNotMatch(issue.message, /businessKind|services? business|ecommerce/i);
  }
});

// ── generation: carousel ────────────────────────────────────────────────────

test("THE SAME PROTECTION ON A CAROUSEL — shared text and every card", async () => {
  // A service business that also lists one real product in its Shopify store.
  const theme = subjectGrounding(
    { kind: "shopify_product", shopifyProductRef: "p-theme", label: null },
    {
      _id: "p-theme",
      title: "Starter Shopify theme",
      description: "A Shopify theme for new stores.",
      priceMin: null,
      priceMax: null,
      currencyCode: null,
    } as never,
  );
  // A carousel needs at least two cards, so a second real product.
  const cards = [
    { shopifyProductRef: "p-theme", title: "Starter Shopify theme", facts: theme?.productFacts ?? [] },
    { shopifyProductRef: "p-audit", title: "Shopify CRO audit", facts: ["Shopify CRO audit is a product this shop sells."] },
  ];
  const reply = {
    variants: [
      {
        primaryText: "Explore our gallery of fine art prints.",
        cards: [
          { shopifyProductRef: "p-theme", headline: "Museum poster set", description: "Wall art" },
          { shopifyProductRef: "p-audit", headline: "Shopify CRO audit", description: "" },
        ],
      },
      {
        primaryText: "A Shopify theme from The FabCode, for new Shopify stores.",
        cards: [
          { shopifyProductRef: "p-theme", headline: "Starter Shopify theme", description: "For new stores" },
          { shopifyProductRef: "p-audit", headline: "Shopify CRO audit", description: "" },
        ],
      },
    ],
  };
  const { recorded } = await run(brief(FABCODE, { cards, variantCount: 2 }), reply);

  assert.equal(recorded[0].status, "blocked");
  const fields = new Set((recorded[0].issues ?? []).filter((i) => i.kind === "unsupported_offering").map((i) => i.field));
  assert.ok(fields.has("primaryText"), "the shared text must be checked");
  assert.ok(fields.has("card:p-theme:headline"), "each card's headline must be checked");
  assert.ok(fields.has("card:p-theme:description"), "each card's description must be checked");
  // The card that describes the real product is proposed.
  assert.equal(recorded[1].status, "proposed", JSON.stringify([recorded[1].issues, recorded[1].sendabilityProblems]));
});

test("SELLING FRAMING ALONE is blocked for a business whose facts show no products", () => {
  // No product noun at all — only the framing — so this isolates that check.
  for (const text of ["Shop now for Shopify development.", "Buy now: conversion optimisation", "Our new range of Shopify services"]) {
    const issues = checkOfferingFit({ fields: { primaryText: text }, facts: FABCODE.productFacts });
    assert.equal(issues.length, 1, text);
    assert.match(issues[0].message, /asks the reader to shop or buy/);
  }
  // The same words are fine for a business whose facts show it sells.
  assert.deepEqual(
    checkOfferingFit({ fields: { primaryText: "Shop now for stoneware." }, facts: CLAYFIELD.productFacts }),
    [],
  );
});

// ── a genuine product business keeps its language ───────────────────────────

test("A GENUINE SHOP keeps product-selling language its facts support", async () => {
  const reply = {
    variants: [
      {
        primaryText: "Shop our hand-thrown stoneware mugs, made in small batches.",
        headline: "Ridged stoneware mug",
        description: "Shop now",
      },
    ],
  };
  const { recorded } = await run(brief(CLAYFIELD, { variantCount: 1 }), reply);
  assert.equal(recorded[0].status, "proposed", JSON.stringify(recorded[0].issues));
});

test("…but not a product category its facts do not name", async () => {
  const reply = {
    variants: [
      {
        primaryText: "Shop our stoneware and our new range of art prints.",
        headline: "Stoneware and prints",
        description: "Shop now",
      },
    ],
  };
  const { recorded } = await run(brief(CLAYFIELD, { variantCount: 1 }), reply);
  assert.equal(recorded[0].status, "blocked");
  assert.ok(recorded[0].issues?.every((i) => i.kind !== "unsupported_offering" || /print/i.test(i.phrase)));
});

// ── what a service business legitimately says ───────────────────────────────

test("an agency's OWN vocabulary is not mistaken for retail", () => {
  const fine = [
    "Optimise your checkout and your collection pages.",
    "More add-to-cart clicks from your product pages.",
    "State of the art Shopify themes, built for speed.",
    "We work on your store so more visitors buy.",
    "Book a call about your Shopify store.",
  ];
  for (const text of fine) {
    assert.deepEqual(
      checkOfferingFit({ fields: { primaryText: text }, facts: FABCODE.productFacts }),
      [],
      text,
    );
  }
});

test("one phrase is one issue, and a category the facts name is supported", () => {
  const issues = checkOfferingFit({
    fields: { headline: "Fine art prints" },
    facts: FABCODE.productFacts,
  });
  assert.equal(issues.length, 1, "overlapping patterns must not stack");
  assert.deepEqual(
    checkOfferingFit({ fields: { headline: "Ridged stoneware mugs" }, facts: CLAYFIELD.productFacts }),
    [],
  );
  // A WORD in the facts, not a substring: "Starter" does not contain the word "art".
  assert.equal(
    checkOfferingFit({ fields: { description: "Wall art" }, facts: ["Starter theme is a product this shop sells."] }).length,
    1,
  );
  // "shoes" must not be supported by the "shop" in "…a product this shop sells".
  assert.equal(
    checkOfferingFit({ fields: { headline: "Running shoes" }, facts: ["Mug is a product this shop sells."] }).length,
    1,
  );
});

// ── the job payload ─────────────────────────────────────────────────────────

test("the offering travels in the job payload, and a non-string is refused", () => {
  const payload = (offering: unknown) => ({
    workspaceId: "22222222-2222-4222-8222-222222222222",
    jobKey: BATCH,
    enqueuedAt: "2026-09-24T00:00:00.000Z",
    enqueuedByUserId: null,
    target: "copy",
    metaPipelineId: PIPELINE,
    assetId: null,
    batchId: BATCH,
    brief: {
      businessName: "The FabCode", landingPageUrl: null, subject: null,
      productFacts: FABCODE.productFacts, policyFacts: [], concept: null, style: null,
      callToAction: "SHOP_NOW", placement: "feed_square", variantCount: 3,
      ...(offering === undefined ? {} : { offering }),
    },
  });
  assert.equal(parseJobPayload("creative.generate", payload(FABCODE.offering)).brief.offering, FABCODE.offering);
  assert.equal(parseJobPayload("creative.generate", payload(undefined)).brief.offering, undefined);
  assert.throws(() => parseJobPayload("creative.generate", payload(42)), JobPayloadError);
});

// ── wiring ──────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");
function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

test("the route, the job and the per-card route all carry the protection", () => {
  const route = source("app/api/meta-pipelines/[metaPipelineId]/creative/generate/route.ts");
  assert.match(route, /offering: grounding\?\.offering \?\? null/);
  assert.match(route, /\{ offering: brief\.offering \}/);

  const handler = source("lib/queue/handlers/creative-generate.ts");
  assert.match(handler, /offering: payload\.offering \?\? null/);

  const card = source("app/api/meta-pipelines/[metaPipelineId]/ad/card-description/route.ts");
  const parsed = card.indexOf("parseCardCopy(result.value");
  const gate = card.indexOf("checkOfferingFit(");
  const respond = card.lastIndexOf("text: copy.description");
  assert.ok(parsed > 0 && gate > parsed && respond > gate, "the per-card gate must run before the reply");
});

test("THE POLICY REVIEW IS UNCHANGED — the gate lives in generation only", () => {
  for (const rel of [
    "lib/creative/meta-policy.ts",
    "lib/creative/meta-policy-review.ts",
    "lib/creative/grounding.ts",
    "app/api/meta-pipelines/[metaPipelineId]/ad/policy-review/route.ts",
  ]) {
    assert.doesNotMatch(source(rel), /offering-fit|checkOfferingFit/, rel);
  }
});
