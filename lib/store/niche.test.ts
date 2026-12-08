import { test } from "node:test";
import assert from "node:assert/strict";

import {
  confirmNiche,
  isDerivedNiche,
  normalizeGeneratedNiche,
  resolveNiche,
  toDerivedInputs,
  MAX_GENERATED_NICHE_WORDS,
} from "./niche";
import {
  deriveProductCategory,
  isPlaceholderCategory,
  nameWords,
  phrasesOf,
  CATEGORY_MIN_SHARE,
  MIN_PRODUCTS_FOR_CATEGORY,
} from "../keywords/product-category";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT THIS BUSINESS SELLS — and, separately, WHO SAID SO.
//
// The second half is the display-critical one and it is why two fields exist
// rather than one. A derived niche rendered as merchant-stated launders a guess
// into evidence, which is the exact failure this project's "two voices, never
// mixed" rule exists to prevent; a niche with no recorded source is the state
// that allows it.
//
// The value is also STORED AND REUSED as this Workspace's product category
// everywhere later, so a wrong-but-confident answer is not a cosmetic problem:
// it reaches a keyword classifier as the business's category and matches nearly
// anything.
// ─────────────────────────────────────────────────────────────────────────────

const CERAMICS = [
  { name: "Handmade Ceramic Mug — Speckled" },
  { name: "Handmade Ceramic Bowl — Large" },
  { name: "Handmade Ceramic Plate Set" },
  { name: "Handmade Ceramic Vase" },
];

// ── the ladder ───────────────────────────────────────────────────────────────

test("tier 1: a human's own words outrank every derivation", () => {
  const resolved = resolveNiche({
    merchantNiche: "bespoke joinery",
    crawlProducts: CERAMICS,
  });
  assert.equal(resolved?.niche, "bespoke joinery");
  assert.equal(resolved?.source, "merchant");
  assert.equal(resolved?.derivation, null, "a human's answer was not derived by a tier");
  assert.equal(resolved?.basis, "You entered this.");
});

test("a CONFIRMED value reports `user_confirmed`, not `merchant`", () => {
  const resolved = resolveNiche({ merchantNiche: "bespoke joinery", merchantConfirmed: true });
  assert.equal(resolved?.source, "user_confirmed");
  assert.equal(resolved?.basis, "You confirmed this.");
});

test("the `products` placeholder is read as UNSET, so a stuck row heals itself", () => {
  // It is a PROMPT fallback and nothing else. The reference once persisted it,
  // and because a stored value beats a derived one it then blocked every future
  // derivation. Accepting it back from a form would re-stick the field.
  const resolved = resolveNiche({ merchantNiche: "products", crawlProducts: CERAMICS });
  assert.equal(resolved?.source, "derived", "the catalogue answered instead");
  assert.ok(resolved?.niche.includes("ceramic"));
});

test("tier 3: the crawl's own product names, through the SHARED deriver", () => {
  const resolved = resolveNiche({ crawlProducts: CERAMICS });
  assert.equal(resolved?.source, "derived");
  // A crawl carries NO declared product type, so this can only ever be name
  // inference — asserted rather than assumed.
  assert.equal(resolved?.derivation, "product_name");
  assert.equal(resolved?.niche, "handmade ceramic");
  assert.ok(resolved?.basis.includes("4 product names"), "the basis names its evidence");
});

test("tier 2 outranks tier 3, and a declared type reports its own tier", () => {
  const resolved = resolveNiche({
    feedProducts: [
      { name: "A", productType: "Wall Art" },
      { name: "B", productType: "Wall Art" },
      { name: "C", productType: "Wall Art" },
    ],
    crawlProducts: CERAMICS,
  });
  assert.equal(resolved?.derivation, "product_type");
  assert.equal(resolved?.niche, "wall art");
});

test("TWO DERIVER CALLS, not one merged list", () => {
  // A handful of feed rows must not dilute the share gate the crawled names have
  // to clear. Here the feed rows do not agree on a type, so tier 2 declines and
  // the crawl's own names answer at full strength.
  const resolved = resolveNiche({
    feedProducts: [
      { name: "X", productType: "Wall Art" },
      { name: "Y", productType: "Cushions" },
      { name: "Z", productType: "Rugs" },
    ],
    crawlProducts: CERAMICS,
  });
  assert.equal(resolved?.niche, "handmade ceramic");
  assert.equal(resolved?.derivation, "product_name");
});

test("tier 4: a model's reading of the catalogue is LAST and still reports `derived`", () => {
  const mixed = [{ name: "Teak Table" }, { name: "Brass Lamp" }, { name: "Linen Throw" }];
  const resolved = resolveNiche({ crawlProducts: mixed, aiCategory: "home furnishings" });
  assert.equal(resolved?.niche, "home furnishings");
  assert.equal(resolved?.source, "derived");
  assert.equal(resolved?.derivation, "ai_catalogue");
  assert.ok(resolved?.basis.includes("3 products or services"));
});

test("EVERY TIER DECLINING RETURNS NULL — the honest answer for a mixed catalogue", () => {
  // Guessing here would put a wrong category in front of every later feature,
  // and a crawl must not be activated without a niche.
  assert.equal(resolveNiche({}), null);
  assert.equal(
    resolveNiche({ crawlProducts: [{ name: "Teak Table" }, { name: "Brass Lamp" }] }),
    null,
    "two products is below the floor",
  );
  assert.equal(resolveNiche({ aiCategory: "products" }), null, "the placeholder is refused");
  assert.equal(resolveNiche({ aiCategory: "  " }), null);
});

// ── confirmation ─────────────────────────────────────────────────────────────

test("CONFIRMING WITHOUT EDITING changes the SOURCE but keeps the tier", () => {
  // That distinction is the whole point of asking, and it is what lets the UI
  // stop captioning the value as a guess.
  const suggestion = resolveNiche({ crawlProducts: CERAMICS });
  assert.equal(suggestion?.source, "derived");

  const confirmed = confirmNiche(suggestion, null);
  assert.equal(confirmed?.niche, "handmade ceramic");
  assert.equal(confirmed?.source, "user_confirmed");
  assert.equal(confirmed?.derivation, "product_name", "the tier that suggested it survives");
  assert.equal(confirmed?.basis, "You confirmed this suggestion.");
});

test("confirming the same text in a different case is still unchanged", () => {
  const suggestion = resolveNiche({ crawlProducts: CERAMICS });
  const confirmed = confirmNiche(suggestion, "Handmade Ceramic");
  assert.equal(confirmed?.derivation, "product_name");
});

test("an EDITED value carries NO tier — nothing derived it", () => {
  const suggestion = resolveNiche({ crawlProducts: CERAMICS });
  const edited = confirmNiche(suggestion, "handmade stoneware tableware");
  assert.equal(edited?.niche, "handmade stoneware tableware");
  assert.equal(edited?.source, "user_confirmed");
  assert.equal(edited?.derivation, null);
  assert.equal(edited?.basis, "You entered this.");
});

test("confirming nothing, with no suggestion, is a refusal", () => {
  assert.equal(confirmNiche(null, null), null);
  assert.equal(confirmNiche(null, "   "), null);
  assert.equal(confirmNiche(null, "products"), null);
});

test("only `derived` is captioned as derived — a confirmed value is the user's own", () => {
  assert.equal(isDerivedNiche("derived"), true);
  assert.equal(isDerivedNiche("user_confirmed"), false);
  assert.equal(isDerivedNiche("merchant"), false);
  assert.equal(isDerivedNiche(null), false);
});

// ── the crawl-product adapter ────────────────────────────────────────────────

test("toDerivedInputs leaves productType ABSENT rather than guessing it", () => {
  // Leaving it undefined is what makes the declared-type tier correctly DECLINE
  // and hand over to name inference. A guessed value would report the wrong tier.
  const inputs = toDerivedInputs([
    { name: "  Teak Table  ", price: 999 },
    { name: null },
    { name: "  " },
    { name: "Oak Stool" },
  ]);
  assert.equal(inputs.length, 2);
  assert.equal(inputs[0].name, "Teak Table");
  assert.equal(inputs[0].price, 999);
  assert.equal(inputs[0].productType, undefined);
  assert.equal(inputs[0].selected, false);
  assert.equal(inputs[1].price, null, "a missing price is null, never 0");
});

// ── the shared deriver's own gates ───────────────────────────────────────────

test("the share gate refuses a genuinely mixed catalogue", () => {
  // MEASURED by the reference: "art" appeared in 26% of a live 113-product
  // catalogue, well under the 60% bar. Proposing it would have described a
  // quarter of the business as all of it.
  const mixed = [
    { name: "Ceramic Mug" },
    { name: "Ceramic Bowl" },
    { name: "Teak Table" },
    { name: "Brass Lamp" },
    { name: "Linen Throw" },
  ];
  assert.equal(deriveProductCategory(mixed), null);
  assert.ok(CATEGORY_MIN_SHARE > 0.5, "a bare majority is not a category");
});

test("too few products to judge yields null, not a category from one name", () => {
  const two = [{ name: "Handmade Ceramic Mug" }, { name: "Handmade Ceramic Bowl" }];
  assert.ok(two.length < MIN_PRODUCTS_FOR_CATEGORY);
  assert.equal(deriveProductCategory(two), null);
});

test("the LONGEST qualifying phrase wins — the more specific true statement", () => {
  const art = [
    { name: "Canvas Wall Art — Sunset" },
    { name: "Canvas Wall Art — Forest" },
    { name: "Canvas Wall Art — Ocean" },
    { name: "Canvas Wall Art — Desert" },
  ];
  assert.equal(deriveProductCategory(art)?.value, "canvas wall art");
});

test("a phrase of nothing but FILLER is never a category", () => {
  // `phrasesOf` skips an n-gram whose every word is filler, so a catalogue whose
  // names carry nothing else proposes NOTHING rather than "for your".
  const filler = [{ name: "For Your" }, { name: "For Your" }, { name: "For Your" }];
  assert.equal(deriveProductCategory(filler), null);

  // The rule is per-PHRASE and not per-name: one real word is enough to make a
  // phrase meaningful, which is why "for your home" IS proposed. Asserted so the
  // boundary is recorded rather than assumed in either direction.
  const withOneRealWord = [
    { name: "For Your Home" },
    { name: "For Your Home" },
    { name: "For Your Home" },
  ];
  assert.equal(deriveProductCategory(withOneRealWord)?.value, "for your home");
});

test("the tokenizer and the n-gram extractor are the SHARED ones", () => {
  // Every name-phrase consumer must tokenize identically, rather than growing a
  // second implementation of "what counts as a word in a product name".
  assert.deepEqual(nameWords("Teak Dining Table — 6 Seater!"), [
    "teak",
    "dining",
    "table",
    "seater",
  ]);
  const phrases = phrasesOf(["canvas", "wall", "art"]);
  assert.ok(phrases.has("canvas"));
  assert.ok(phrases.has("canvas wall"));
  assert.ok(phrases.has("canvas wall art"));
  assert.equal(phrases.has("canvas wall art extra"), false, "capped at three words");
});

test("isPlaceholderCategory matches only the placeholder", () => {
  assert.equal(isPlaceholderCategory("products"), true);
  assert.equal(isPlaceholderCategory("  PRODUCTS "), true);
  assert.equal(isPlaceholderCategory("ceramic products"), false);
  assert.equal(isPlaceholderCategory(null), false);
});

// ── the generated niche ──────────────────────────────────────────────────────

test("an honest MULTI-SERVICE label is accepted — the cap is 8, not 4", () => {
  // MEASURED, then corrected. Six was the first guess and it was wrong: asked
  // about a real multi-service agency the model returned "seo, paid ads and web
  // design services", which is accurate, and a six-word cap refused it. The
  // answer was right and the cap was wrong.
  assert.equal(
    normalizeGeneratedNiche("seo, paid ads and web design services"),
    "seo paid ads and web design services",
  );
  assert.equal(
    normalizeGeneratedNiche("shopify and web development services"),
    "shopify and web development services",
  );
});

test("commas are DROPPED so the value looks the same whichever tier answered", () => {
  // `deriveProductCategory` produces comma-free phrases; a stored value that
  // sometimes carries commas and sometimes does not is two shapes in one field.
  assert.equal(normalizeGeneratedNiche("mugs, bowls, plates"), "mugs bowls plates");
});

test("A BARE UMBRELLA WORD IS REFUSED — it is worse than no niche at all", () => {
  // It reaches a classifier as the business's category and matches nearly
  // anything, so keywords for work this business does not do sail through.
  for (const umbrella of [
    "services",
    "marketing",
    "development",
    "agency",
    "products",
    "digital marketing",
    "marketing services",
    "design solutions",
  ]) {
    assert.equal(normalizeGeneratedNiche(umbrella), null, `"${umbrella}" must be refused`);
  }
});

test("an umbrella word QUALIFIED by a real offering is kept", () => {
  // Rejected only when the WHOLE answer is umbrella words.
  assert.equal(normalizeGeneratedNiche("shopify development"), "shopify development");
  assert.equal(normalizeGeneratedNiche("seo services"), "seo services");
  assert.equal(
    normalizeGeneratedNiche("handmade ceramic tableware"),
    "handmade ceramic tableware",
  );
});

test("AN INCOMPLETE PHRASE IS REFUSED, NOT REPAIRED", () => {
  // A clamped answer like "shopify and web development and" is stored and reused
  // downstream, so an incomplete phrase would be carried into every future
  // prompt. Repairing it would produce a label nobody wrote.
  assert.equal(normalizeGeneratedNiche("shopify and web development and"), null);
  assert.equal(normalizeGeneratedNiche("and shopify development"), null);
  assert.equal(normalizeGeneratedNiche("ceramic mugs for"), null);
});

test("quotes and sentence punctuation are stripped; a sentence is refused by the cap", () => {
  assert.equal(normalizeGeneratedNiche('"handmade ceramics".'), "handmade ceramics");
  assert.equal(normalizeGeneratedNiche("`Canvas Wall Art`"), "canvas wall art");
  const sentence = "we provide seo and web design services to ecommerce businesses";
  assert.ok(sentence.split(" ").length > MAX_GENERATED_NICHE_WORDS);
  assert.equal(normalizeGeneratedNiche(sentence), null);
});

test("a non-string, a blank and the placeholder are all null", () => {
  assert.equal(normalizeGeneratedNiche(null), null);
  assert.equal(normalizeGeneratedNiche(42), null);
  assert.equal(normalizeGeneratedNiche({ niche: "x" }), null);
  assert.equal(normalizeGeneratedNiche("   "), null);
  assert.equal(normalizeGeneratedNiche("products"), null);
});
