import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  CTA_OPTIONS,
  CTA_VALUES,
  CREATIVE_STYLES,
  CREATIVE_STYLE_VALUES,
  CREATIVE_CONCEPTS,
  CREATIVE_CONCEPT_VALUES,
  CONCEPT_DIRECTIVES,
  CAROUSEL_MIN_PRODUCTS,
  CAROUSEL_MAX_PRODUCTS,
  renderConceptBlock,
  COPY_DIRECTIVES,
} from "./concepts";

// ─────────────────────────────────────────────────────────────────────────────
// THE ONE CREATIVE VOCABULARY (D10).
//
// THESE VALUES ARE PERSISTED — a stored concept on a generated asset, a stored
// CTA on a launched Meta ad — so a renamed value silently orphans every stored
// row. D10 requires the port to keep them BYTE-FOR-BYTE, and the values are
// therefore written out literally below rather than derived from the arrays.
//
// WHY THE LITERALS ARE HERE AND NOT READ FROM THE REFERENCE PROJECT: comparing
// against `../google-adsPilot/lib/creative/concepts.ts` at test time would
// couple this project's suite to read-only material outside it, and would fail
// wherever that directory is absent. The values are asserted here the same way
// `lib/queue/retention.test.ts` asserts the spec's retention windows — written
// out so a changed value is visible in the diff.
//
// (The port WAS diffed against the reference once, at Step 6c, and was
// identical from `CTA_OPTIONS` onward. That is a one-time verification; this
// test is what keeps it true.)
// ─────────────────────────────────────────────────────────────────────────────

test("THE CTA VALUES ARE THE GRAPH API TYPES, UNCHANGED", () => {
  assert.deepEqual(CTA_OPTIONS.map((o) => o.value), [
    "SHOP_NOW",
    "LEARN_MORE",
    "CONTACT_US",
    "BOOK_NOW",
    "GET_QUOTE",
    "DOWNLOAD",
    "SIGN_UP",
  ]);
});

test("the CTA labels are the human ones a picker shows", () => {
  assert.deepEqual(CTA_OPTIONS.map((o) => o.label), [
    "Shop Now",
    "Learn More",
    "Contact Us",
    "Book Now",
    "Get Quote",
    "Download",
    "Sign Up",
  ]);
});

test("CTA_VALUES mirrors CTA_OPTIONS and is non-empty (a zod enum needs that)", () => {
  assert.deepEqual([...CTA_VALUES], CTA_OPTIONS.map((o) => o.value));
  assert.ok(CTA_VALUES.length > 0);
});

test("every CTA value is a Graph-shaped constant, not a label in disguise", () => {
  for (const value of CTA_VALUES) {
    assert.match(value, /^[A-Z][A-Z_]*$/, `"${value}" is not an API constant`);
  }
});

test("THE CREATIVE STYLE VALUES ARE UNCHANGED", () => {
  assert.deepEqual(CREATIVE_STYLES.map((s) => s.value), [
    "benefit",
    "urgency",
    "social_proof",
    "premium",
    "playful",
  ]);
  assert.deepEqual([...CREATIVE_STYLE_VALUES], CREATIVE_STYLES.map((s) => s.value));
});

test("THE CREATIVE CONCEPT VALUES ARE UNCHANGED — ten of them", () => {
  assert.deepEqual(CREATIVE_CONCEPTS.map((c) => c.value), [
    "room_transformation",
    "emotional_story",
    "product_showcase",
    "quality_detail",
    "gift",
    "price_offer",
    "ugc_style",
    "discovery_carousel",
    "comparison",
    "brand_story",
  ]);
  assert.deepEqual([...CREATIVE_CONCEPT_VALUES], CREATIVE_CONCEPTS.map((c) => c.value));
});

test("EVERY CONCEPT HAS PROMPT TEXT — a concept with none is a silent gap", () => {
  // The `Record<CreativeConceptValue, string>` makes a missing key a compile
  // error; this asserts none of them is present-but-empty.
  for (const concept of CREATIVE_CONCEPT_VALUES) {
    const directive = CONCEPT_DIRECTIVES[concept];
    assert.ok(directive, `${concept} has no directive`);
    assert.ok(directive.length > 50, `${concept}'s directive is too short to be real`);
    assert.match(directive, /^CONCEPT: /, `${concept}'s directive must name itself`);
  }
});

test("no directive exists for a concept that is not in the vocabulary", () => {
  assert.deepEqual(Object.keys(CONCEPT_DIRECTIVES).sort(), [...CREATIVE_CONCEPT_VALUES].sort());
});

test("the carousel bounds are 2..10 and ordered", () => {
  assert.equal(CAROUSEL_MIN_PRODUCTS, 2);
  assert.equal(CAROUSEL_MAX_PRODUCTS, 10);
  assert.ok(CAROUSEL_MIN_PRODUCTS < CAROUSEL_MAX_PRODUCTS);
});

test("renderConceptBlock returns the directive for a chosen concept", () => {
  const block = renderConceptBlock("gift");
  assert.match(block, /^\s*CONCEPT: GIFT/);
});

test("NO CONCEPT IS INVENTED WHEN NONE IS CHOSEN", () => {
  // "Optional everywhere it is read": a caller that picks no concept gets
  // exactly today's copy, unchanged — not a default angle nobody asked for.
  assert.equal(renderConceptBlock(undefined), "");
  assert.equal(renderConceptBlock(null), "");
});

test("THE VOCABULARY IS PURE — importable from a client component", () => {
  // A module that instantiates an SDK or reads the environment at module scope
  // is unimportable from pure code and from a client bundle. This one is read
  // by both a picker and the Meta ad creative, so it must stay free of both.
  const source = readFileSync(join(import.meta.dirname, "concepts.ts"), "utf8");
  assert.doesNotMatch(source, /^import /m, "concepts.ts must import nothing");
  assert.doesNotMatch(source, /process\.env/, "concepts.ts must read no environment");
});

test("the copy directives exist and say what they are for", () => {
  assert.ok(COPY_DIRECTIVES.length > 100);
  assert.match(COPY_DIRECTIVES, /WRITE ADVERTISING/);
});
