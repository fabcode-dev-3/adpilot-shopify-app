import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildSeedContext,
  groupByTheme,
  nameThemeLabels,
  normalizeAiCategory,
  normalizeSeeds,
  pickDiverseExamples,
  resolveCatalogueThemes,
  resolveSeedCategory,
  resolveSeedExamples,
  resolveThemeLabels,
  storeLabelFromUrl,
  CLUSTER_PHRASE_MAX_SHARE,
  DEFAULT_SEED_TARGET_MARKET,
  MAX_AI_CATEGORY_WORDS,
  MAX_DESCRIPTION_CHARS,
  MAX_EXAMPLE_PRODUCTS,
  MAX_PROMPT_THEMES,
} from "./seed-context";

// ─────────────────────────────────────────────────────────────────────────────
// THE STORE KNOWLEDGE BLOCK — what "this business's catalogue" MEANS to every
// later model call.
//
// So a bias here is a bias in all of them, and the reference measured exactly
// that: a flat "first N products" rule, audited live against a 113-product
// catalogue with five distinct product lines, returned an example set drawn
// entirely from ONE line. Two of the other four then got no keywords at all.
//
// The other half of this file is the refusal. A business with no category and no
// items yields `hasContext: false` and an EMPTY block, because seeds invented
// from nothing flow into real research and a real campaign and arrive at the far
// end indistinguishable from evidence.
// ─────────────────────────────────────────────────────────────────────────────

/** Five visibly distinct lines, the shape the reference audited against. */
const FIVE_LINES = [
  { name: "Ganesha Canvas Wall Art" },
  { name: "Ganesha Canvas Print Gold" },
  { name: "Krishna Canvas Wall Art" },
  { name: "Madhubani Folk Painting Fish" },
  { name: "Madhubani Folk Painting Tree" },
  { name: "Abstract Geometric Print Blue" },
  { name: "Abstract Geometric Print Rust" },
  { name: "Temple Pilgrimage Photograph Varanasi" },
  { name: "Temple Pilgrimage Photograph Rishikesh" },
  { name: "Gaming Neon Poster Arena" },
  { name: "Gaming Neon Poster Combo" },
];

// ── the store label ──────────────────────────────────────────────────────────

test("the business is named from its OWN url, never a hardcoded brand", () => {
  // The reference's deleted seed route hardcoded one store's label for every
  // merchant on the platform.
  assert.equal(storeLabelFromUrl("https://www.example.com/shop"), "example.com");
  assert.equal(storeLabelFromUrl("https://example.com"), "example.com");
  assert.equal(storeLabelFromUrl("example.com"), "example.com", "an unparseable value is kept");
  assert.equal(storeLabelFromUrl(""), "this business");
  assert.equal(storeLabelFromUrl(null), "this business");
});

// ── the category ladder ──────────────────────────────────────────────────────

test("a declared product type outranks a STORED category", () => {
  // A merchant's own field outranks a value that may itself have been derived on
  // an earlier visit.
  const resolved = resolveSeedCategory({
    productCategory: "wall art",
    products: [
      { name: "A", productType: "Canvas Prints" },
      { name: "B", productType: "Canvas Prints" },
      { name: "C", productType: "Canvas Prints" },
    ],
  });
  assert.deepEqual(resolved, { value: "canvas prints", source: "product_type" });
});

test("a STORED category outranks name inference", () => {
  const resolved = resolveSeedCategory({
    productCategory: "devotional wall art",
    products: [
      { name: "Canvas Wall Art A" },
      { name: "Canvas Wall Art B" },
      { name: "Canvas Wall Art C" },
    ],
  });
  assert.deepEqual(resolved, { value: "devotional wall art", source: "stored_category" });
});

test("the `products` placeholder is read as UNSET at this tier too", () => {
  const resolved = resolveSeedCategory({
    productCategory: "products",
    products: [
      { name: "Canvas Wall Art A" },
      { name: "Canvas Wall Art B" },
      { name: "Canvas Wall Art C" },
    ],
  });
  assert.deepEqual(resolved, { value: "canvas wall art", source: "product_name" });
});

test("no category anywhere is null, not a guess", () => {
  assert.equal(resolveSeedCategory({}), null);
  assert.equal(resolveSeedCategory({ productCategory: "   " }), null);
});

// ── theme labelling ──────────────────────────────────────────────────────────

test("MERCHANT COLLECTIONS beat tags, and tags beat names", () => {
  const collections = resolveThemeLabels([
    { name: "A", selected: false, collections: ["Religious"], tags: ["gold"] },
    { name: "B", selected: false, collections: ["Religious"], tags: ["gold"] },
  ]);
  assert.equal(collections.source, "collection");

  const tags = resolveThemeLabels([
    { name: "A", selected: false, tags: ["anime wall art"] },
    { name: "B", selected: false, tags: ["anime wall art"] },
  ]);
  assert.equal(tags.source, "tag");

  const names = resolveThemeLabels(
    FIVE_LINES.map((p) => ({ ...p, selected: false })),
  );
  assert.equal(names.source, "name");
});

test("the MOST SPECIFIC label wins — the rarest, not the most common", () => {
  // A piece sitting in "Lord Ganesh" (2), "Religious" (4) and "Darshan
  // Collection" (4) at once takes the rarest, so it gets a theme that
  // distinguishes it from its neighbours. Taking the most common would file most
  // of the catalogue under one broad label and reproduce the single-bucket
  // problem this exists to fix.
  const items = [
    { name: "A", selected: false, collections: ["Lord Ganesh", "Religious", "Darshan Collection"] },
    { name: "B", selected: false, collections: ["Lord Ganesh", "Religious", "Darshan Collection"] },
    { name: "C", selected: false, collections: ["Religious", "Darshan Collection"] },
    { name: "D", selected: false, collections: ["Religious", "Darshan Collection"] },
  ];
  const { labels } = resolveThemeLabels(items);
  assert.equal(labels[0], "Lord Ganesh");
});

test("NAME CLUSTERING IS NOT TRANSITIVE — union-find merged 101 of 113 into one", () => {
  // MEASURED. Products chain together through ordinary words ("art" → "print" →
  // "gold" → "divine") and union-find makes that chain ONE set. The eleven left
  // over were lexical one-offs, so round-robin then spent eleven of its twelve
  // slots on outliers and returned an example set with none of the real themes
  // in it — a different bias, not a fixed one.
  //
  // Assignment instead: each product takes its OWN most distinctive qualifying
  // phrase, so no product can pull two groups together.
  const labels = nameThemeLabels(FIVE_LINES.map((p) => p.name));
  const distinct = new Set(labels.filter((l): l is string => l !== null));
  assert.ok(distinct.size >= 4, `expected several themes, got ${distinct.size}`);
});

test("a phrase describing MOST of the catalogue is not a clustering signal", () => {
  // Over this share it is the kind of dominant, storewide phrase
  // `deriveProductCategory` would propose AS the category, so grouping on it
  // would put nearly everything in one bucket.
  const names = Array.from({ length: 10 }, (_, i) => `Canvas Wall Art Number ${i}`);
  const labels = nameThemeLabels(names);
  for (const label of labels) {
    assert.notEqual(label, "canvas wall art");
  }
  assert.ok(CLUSTER_PHRASE_MAX_SHARE < 0.5);
});

test("a phrase in ONE product only is a coincidence, not a theme", () => {
  const labels = nameThemeLabels(["Unique Solitary Item", "Other Different Thing"]);
  assert.deepEqual(labels, [null, null]);
});

test("groups are ordered LARGEST FIRST, with unthemed products in ONE trailing group", () => {
  // Size ordering is what stops outlier amplification: when there are more
  // themes than slots, the slots go to the themes that make up the catalogue and
  // a one-off sorts last instead of claiming a slot ahead of a big line.
  const items = [
    { name: "Ganesha Canvas Art", selected: false, collections: ["Religious"] },
    { name: "Krishna Canvas Art", selected: false, collections: ["Religious"] },
    { name: "Shiva Canvas Art", selected: false, collections: ["Religious"] },
    { name: "Abstract Blue", selected: false, collections: ["Abstract"] },
    { name: "Abstract Rust", selected: false, collections: ["Abstract"] },
    { name: "One Off Thing", selected: false },
  ];
  const { groups, labels } = groupByTheme(items);
  assert.deepEqual(labels, ["Religious", "Abstract"]);
  assert.equal(groups[0].length, 3);
  assert.equal(groups[1].length, 2);
  assert.equal(groups[2].length, 1, "the unthemed products form one trailing group");
});

// ── example selection ────────────────────────────────────────────────────────

test("EXAMPLES ARE SAMPLED ACROSS THEMES, not taken from whichever line is selected", () => {
  // THE MEASURED BUG. All ten of a 113-product catalogue's selected items sat in
  // one devotional cluster, so the entire example pool represented one line of
  // five and none of the others.
  const items = [
    // one heavily "selected" line …
    { name: "Ganesha Canvas Wall Art", selected: true, collections: ["Religious"] },
    { name: "Krishna Canvas Wall Art", selected: true, collections: ["Religious"] },
    { name: "Shiva Canvas Wall Art", selected: true, collections: ["Religious"] },
    { name: "Durga Canvas Wall Art", selected: true, collections: ["Religious"] },
    // … and three with nothing selected at all
    { name: "Madhubani Folk Fish", selected: false, collections: ["Madhubani"] },
    { name: "Madhubani Folk Tree", selected: false, collections: ["Madhubani"] },
    { name: "Abstract Geometric Blue", selected: false, collections: ["Abstract"] },
    { name: "Gaming Neon Arena", selected: false, collections: ["Gaming"] },
  ];

  const picked = pickDiverseExamples(items, 4);
  const themes = new Set(picked.map((p) => p.collections?.[0]));
  assert.equal(themes.size, 4, "every line must be represented");
  assert.ok(themes.has("Gaming"), "a line with no selected member is NOT skipped");
});

test("within a group, a selected item is offered first", () => {
  // The Religious group is the LARGEST, so round-robin visits it first; within
  // it, the selected member is the one offered. (Equal-sized groups tie-break
  // alphabetically, which is why this fixture makes one of them bigger — the
  // property under test is the WITHIN-group order, not the between-group one.)
  const items = [
    { name: "Ganesha Canvas Art", selected: false, collections: ["Religious"] },
    { name: "Krishna Canvas Art", selected: true, collections: ["Religious"] },
    { name: "Shiva Canvas Art", selected: false, collections: ["Religious"] },
    { name: "Abstract Blue", selected: false, collections: ["Abstract"] },
    { name: "Abstract Rust", selected: false, collections: ["Abstract"] },
  ];
  const picked = pickDiverseExamples(items, 2);
  assert.equal(picked[0].name, "Krishna Canvas Art");
  assert.equal(picked[1].name, "Abstract Blue", "and the next group still gets its turn");
});

test("too few products to trust a signal falls back to the FLAT rule", () => {
  // There is no diversity to sample for, and round-robin would only cost the
  // selected-preference the flat rule guarantees.
  const two = [
    { name: "Ganesha Canvas Art", selected: false },
    { name: "Krishna Canvas Art", selected: true },
  ];
  assert.deepEqual(
    pickDiverseExamples(two, 5).map((p) => p.name),
    ["Krishna Canvas Art"],
  );
});

test("no theme signal at all falls back to the flat rule, in catalogue order", () => {
  const noSignal = [
    { name: "Alpha Unique", selected: false },
    { name: "Beta Distinct", selected: false },
    { name: "Gamma Separate", selected: false },
  ];
  assert.deepEqual(
    pickDiverseExamples(noSignal, 2).map((p) => p.name),
    ["Alpha Unique", "Beta Distinct"],
  );
});

test("examples fall back to the CRAWL and say so — never claiming a synced catalogue", () => {
  // The path taken today: there is no product-feed sync, so `exampleSource`
  // must report where the items actually came from.
  const fromCrawl = resolveSeedExamples({
    products: [],
    extractedProducts: [
      { name: "  Ganesha Canvas Art  ", description: "  A devotional print.  " },
      { name: "   " },
      { name: "Krishna Canvas Art", description: null },
    ],
  });
  assert.equal(fromCrawl.source, "crawl_snapshot");
  assert.equal(fromCrawl.examples.length, 2, "a blank name is dropped");
  assert.equal(fromCrawl.examples[0].name, "Ganesha Canvas Art");
  assert.equal(fromCrawl.examples[0].description, "A devotional print.");
  assert.equal(fromCrawl.examples[1].description, null);

  const none = resolveSeedExamples({});
  assert.equal(none.source, null, "no items means NOT SOURCED, not an empty catalogue");
  assert.deepEqual(none.examples, []);
});

test("feed-shaped rows win over the crawl when they exist", () => {
  const resolved = resolveSeedExamples({
    products: [{ name: "From Feed" }],
    extractedProducts: [{ name: "From Crawl" }],
  });
  assert.equal(resolved.source, "products");
  assert.equal(resolved.examples[0].name, "From Feed");
});

// ── themes rendered into the block ───────────────────────────────────────────

test("THEMES ARE READ FROM COLLECTIONS ONLY — a noisy tag would mislead the seeds", () => {
  // Grouping on a noisy label costs nothing; telling a model the business's
  // themes are "vintage" and "acrylic-painting" would actively mislead them.
  // Name-derived labels are excluded for the same reason: they are fragments of
  // titles, not names anybody chose.
  const themes = resolveCatalogueThemes([
    { name: "A", collections: ["Religious"], tags: ["oil painting print"] },
    { name: "B", collections: ["Religious", "Abstract"], tags: ["vintage"] },
    { name: "C", collections: ["Abstract"] },
  ]);
  assert.deepEqual(themes, [
    { label: "Abstract", productCount: 2 },
    { label: "Religious", productCount: 2 },
  ]);

  assert.deepEqual(resolveCatalogueThemes([{ name: "A" }]), [], "absent means NOT SOURCED");
});

// ── the block itself ─────────────────────────────────────────────────────────

test("the block names the business, what it sells and its items", () => {
  const context = buildSeedContext({
    url: "https://www.example.com",
    productCategory: "devotional wall art",
    products: [],
    extractedProducts: [
      { name: "Ganesha Canvas Art", description: "A gold-leaf devotional print." },
      { name: "Krishna Canvas Art", description: null },
    ],
  });

  assert.equal(context.hasContext, true);
  assert.equal(context.storeLabel, "example.com");
  assert.equal(context.category, "devotional wall art");
  assert.equal(context.categorySource, "stored_category");
  assert.equal(context.exampleSource, "crawl_snapshot");
  assert.ok(context.promptBlock.includes("Business: example.com"));
  assert.ok(context.promptBlock.includes("What it sells: devotional wall art"));
  assert.ok(context.promptBlock.includes("• Ganesha Canvas Art — A gold-leaf devotional print."));
  assert.ok(context.promptBlock.includes("• Krishna Canvas Art"));
});

test("NO THEME LINE IS RENDERED when themes were not sourced", () => {
  // An empty list means NOT SOURCED, and inventing a theme line from product
  // names would put fragments of titles in front of a model as though somebody
  // had chosen them.
  const context = buildSeedContext({
    url: "https://example.com",
    productCategory: "wall art",
    extractedProducts: [{ name: "Ganesha Canvas Art" }],
  });
  assert.deepEqual(context.themes, []);
  assert.equal(context.promptBlock.includes("Themes"), false);
});

test("a themed catalogue renders its themes with counts, capped and reported", () => {
  const products = Array.from({ length: MAX_PROMPT_THEMES + 3 }, (_, i) => ({
    name: `Item ${i}`,
    collections: [`Theme ${String(i).padStart(2, "0")}`],
  }));
  const context = buildSeedContext({ url: "https://example.com", products });
  assert.equal(context.themes.length, MAX_PROMPT_THEMES + 3);
  assert.ok(context.promptBlock.includes("DISTINCT PRODUCT LINES"));
  assert.ok(context.promptBlock.includes("…and 3 smaller themes"), "the tail is reported");
});

test("A BUSINESS WITH NOTHING READ YIELDS `hasContext: false` AND AN EMPTY BLOCK", () => {
  const context = buildSeedContext({ url: "https://example.com" });
  assert.equal(context.hasContext, false);
  assert.equal(context.promptBlock, "");
  assert.equal(context.category, null);
  assert.equal(context.exampleSource, null);
});

test("items alone are enough context; a category alone is too", () => {
  const itemsOnly = buildSeedContext({
    url: "https://example.com",
    extractedProducts: [{ name: "Ganesha Canvas Art" }],
  });
  assert.equal(itemsOnly.hasContext, true);

  const categoryOnly = buildSeedContext({
    url: "https://example.com",
    productCategory: "wall art",
  });
  assert.equal(categoryOnly.hasContext, true);
});

test("the target market is NEVER inferred from the site", () => {
  // Nothing in a website reliably states its market, and guessing one from a
  // currency symbol or a TLD is exactly the kind of confident inference this
  // codebase refuses.
  const defaulted = buildSeedContext({ url: "https://example.co.in" });
  assert.equal(defaulted.targetMarket, DEFAULT_SEED_TARGET_MARKET);

  const stated = buildSeedContext({ url: "https://example.com", targetMarket: "  India  " });
  assert.equal(stated.targetMarket, "India");
});

test("descriptions are truncated with an ellipsis, and the item cap holds", () => {
  const long = "x".repeat(MAX_DESCRIPTION_CHARS + 100);
  const many = Array.from({ length: MAX_EXAMPLE_PRODUCTS + 6 }, (_, i) => ({
    name: `Alpha Item ${i}`,
    description: long,
  }));
  const context = buildSeedContext({ url: "https://example.com", extractedProducts: many });
  assert.equal(context.examples.length, MAX_EXAMPLE_PRODUCTS);
  assert.ok(context.promptBlock.includes("…"));
  assert.equal(context.promptBlock.includes(long), false);
});

// ── normalisation of the model's reply ───────────────────────────────────────

test("seeds are trimmed, deduped case-insensitively and capped", () => {
  const seeds = normalizeSeeds(
    ["  anime wall art ", "ANIME WALL ART", "abstract  wall   art", 42, "", null, "madhubani"],
    2,
  );
  assert.deepEqual(seeds, ["anime wall art", "abstract wall art"]);
  assert.deepEqual(normalizeSeeds("not an array", 5), []);
  assert.deepEqual(normalizeSeeds(null, 5), []);
});

test("a model category longer than the cap, or the placeholder, is refused", () => {
  assert.equal(normalizeAiCategory("  Canvas Wall Art "), "canvas wall art");
  assert.equal(
    normalizeAiCategory("a very long descriptive category phrase"),
    null,
    `over ${MAX_AI_CATEGORY_WORDS} words`,
  );
  // Accepting the placeholder back from a model would close the loop on the bug
  // this tier exists to stop.
  assert.equal(normalizeAiCategory("products"), null);
  assert.equal(normalizeAiCategory(""), null);
  assert.equal(normalizeAiCategory(null), null);
});
