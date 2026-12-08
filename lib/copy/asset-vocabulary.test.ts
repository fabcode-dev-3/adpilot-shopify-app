import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildStoreVocabulary,
  isStoreGroundedValue,
  matchesNegativeKeyword,
  storeForeignNegatives,
} from "./asset-vocabulary";

const CATALOGUE = [
  { name: "Travel Poster — Kyoto", description: "Matte travel poster.", category: "Travel Posters" },
  { name: "Madhubani Art Print", description: "Traditional folk motifs on canvas.", category: "Madhubani Art" },
];

test("the business's own category names become labels; product names do not", () => {
  const vocabulary = buildStoreVocabulary(CATALOGUE);
  assert.deepEqual(vocabulary.labels, ["Travel Posters", "Madhubani Art"]);
  assert.ok(!vocabulary.labels.includes("Travel Poster — Kyoto"));
});

test("a value built from the business's own words is accepted", () => {
  const vocabulary = buildStoreVocabulary(CATALOGUE);
  assert.equal(isStoreGroundedValue("Travel Posters", vocabulary), true);
  // Rewording is fine as long as every word is the business's own.
  assert.equal(isStoreGroundedValue("Madhubani Prints", vocabulary), true);
});

test("the invented value the reference shipped is refused", () => {
  const vocabulary = buildStoreVocabulary(CATALOGUE);
  assert.equal(isStoreGroundedValue("Trip Posters", vocabulary), false);
  assert.equal(isStoreGroundedValue("Silk Tapestry", vocabulary), false);
  assert.equal(isStoreGroundedValue("Handmade Pottery", vocabulary), false);
});

test("plural forms are the same word", () => {
  const vocabulary = buildStoreVocabulary([{ name: "Canvas print", category: "Print" }]);
  assert.equal(isStoreGroundedValue("Prints", vocabulary), true);
});

test("an empty vocabulary accepts everything — absence of evidence is not invention", () => {
  const vocabulary = buildStoreVocabulary([]);
  assert.equal(isStoreGroundedValue("Anything At All", vocabulary), true);
});

test("a value with no words at all is refused", () => {
  assert.equal(isStoreGroundedValue("!!!", buildStoreVocabulary(CATALOGUE)), false);
});

test("extra labels — a confirmed niche or an ad group theme — join the vocabulary", () => {
  const vocabulary = buildStoreVocabulary([], ["Shopify Development"]);
  assert.deepEqual(vocabulary.labels, ["Shopify Development"]);
  assert.equal(isStoreGroundedValue("Shopify Development", vocabulary), true);
});

test("descriptions widen the word set but never the catalogue word set", () => {
  const vocabulary = buildStoreVocabulary([
    { name: "Print", description: "How to hang it in your home", category: null },
  ]);
  assert.equal(vocabulary.words.has("hang"), true);
  assert.equal(vocabulary.catalogueWords.has("hang"), false);
});

// ── negatives ───────────────────────────────────────────────────────────────

test("a negative keyword is matched as a phrase, not a bare substring", () => {
  assert.equal(matchesNegativeKeyword("free wallpaper download", ["wallpaper download"]), "wallpaper download");
  assert.equal(matchesNegativeKeyword("wallpaper for walls", ["wall"]), null);
});

test("no negatives means no match", () => {
  assert.equal(matchesNegativeKeyword("anything", []), null);
});

test("a negative the business's own words use is NOT withheld from the drafter", () => {
  // The live case: negatives include "free" and the strongest verified callout
  // is "Free replacement if damaged".
  const vocabulary = buildStoreVocabulary([{ name: "Free-standing print", category: "Prints" }]);
  const foreign = storeForeignNegatives(["free templates", "cheap knockoffs"], vocabulary, "Free replacement if damaged.");
  assert.ok(!foreign.includes("free templates"));
});

test("a negative genuinely foreign to the business is handed to the drafter to avoid", () => {
  const vocabulary = buildStoreVocabulary(CATALOGUE);
  const foreign = storeForeignNegatives(["wholesale dropshipping"], vocabulary, "");
  assert.deepEqual(foreign, ["wholesale dropshipping"]);
});

test("foreign negatives are deduplicated and blanks dropped", () => {
  const vocabulary = buildStoreVocabulary(CATALOGUE);
  assert.deepEqual(storeForeignNegatives(["jobs", "Jobs", "  ", ""], vocabulary, ""), ["jobs"]);
});
