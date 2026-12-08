import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildCampaignVocabulary,
  filterSelfBlocking,
  dedupeNegatives,
  googleNegativeMatchType,
  describeNegativeMatchType,
  SELF_BLOCK_THRESHOLD,
} from "./negatives";
import { containsPhrase, normalizeTerm, phrasesOf, termWords } from "./term-text";

// ── the shared text primitives ──────────────────────────────────────────────

test("containsPhrase MATCHES ON WORD BOUNDARIES — 'art' does not match 'artisan'", () => {
  // The bug all three consumers of this rule independently wrote: substring
  // matching. `"artisan".includes("art")` is true and would block a keyword that
  // has nothing to do with the negative.
  assert.equal(containsPhrase("artisan candles", "art"), false);
  assert.equal(containsPhrase("wall art prints", "art"), true);
  assert.equal(containsPhrase("home depot canvas", "home depot"), true);
  assert.equal(containsPhrase("", "art"), false);
  assert.equal(containsPhrase("art", ""), false);
});

test("normalizeTerm collapses case, punctuation AND digits to separators", () => {
  assert.equal(normalizeTerm("Crate & Barrel"), "crate barrel");
  assert.equal(normalizeTerm("Kirkland's"), "kirkland s");
  // The digit rule is why a brand term written WITH a digit can never match —
  // see the note in brand-filter.ts about the reference's silent no-op entry.
  assert.equal(normalizeTerm("society6"), "society");
  assert.equal(normalizeTerm("   "), "");
});

test("phrasesOf produces every 1..3-word phrase and no cross-string joins", () => {
  assert.deepEqual(phrasesOf(termWords("soy wax candles")), [
    "soy",
    "wax",
    "candles",
    "soy wax",
    "wax candles",
    "soy wax candles",
  ]);
});

// ── the self-blocking firewall ──────────────────────────────────────────────

const VOCABULARY = buildCampaignVocabulary({
  keywords: ["soy candles", "handmade soy candles", "scented candles"],
  productTitles: ["Lavender Soy Candle", "Vanilla Soy Candle"],
  category: "soy candles",
});

test("A NEGATIVE MATCHING AN OWN KEYWORD IS REFUSED, not warned about", () => {
  // The whole reason this module exists: a negative outranks a keyword inside
  // Google, so this would switch three paid-for keywords off silently, with the
  // keywords still showing as enabled and nothing reporting it anywhere.
  const result = filterSelfBlocking(
    [{ text: "candles", matchType: "broad" as const }],
    VOCABULARY,
  );
  assert.equal(result.keep.length, 0);
  const refusal = result.rejected[0];
  assert.equal(refusal.rejection, "matches_own_keyword");
  assert.equal(refusal.blockedCount, 3);
  // The refusal is CHECKABLE rather than something to be trusted.
  assert.equal(refusal.examples.length, 3);
  assert.match(refusal.message, /switch those keywords off/);
});

test("ONE OCCURRENCE IS THE BAR, not a share of the catalogue", () => {
  // The reference's original 10% share bar let "art print" through while it
  // appeared in 38 real product titles. A single match is enough here.
  const vocabulary = buildCampaignVocabulary({
    productTitles: ["Lavender Soy Candle", "Cotton Tote Bag", "Ceramic Mug", "Linen Napkin"],
  });
  assert.equal(SELF_BLOCK_THRESHOLD, 1);
  const result = filterSelfBlocking([{ text: "tote", matchType: "phrase" as const }], vocabulary);
  assert.equal(result.keep.length, 0);
  assert.equal(result.rejected[0].rejection, "matches_own_products");
  assert.equal(result.rejected[0].blockedCount, 1);
});

test("the STORE'S CATEGORY is refused outright", () => {
  const result = filterSelfBlocking(
    [{ text: "soy candles", matchType: "phrase" as const }],
    VOCABULARY,
  );
  assert.equal(result.rejected[0].rejection, "matches_category");
});

test("A LONGER PHRASE CONTAINING THE CATEGORY SURVIVES — the point of the design", () => {
  // "wall art stickers" is a different product from "wall art", and excluding it
  // is exactly the wrong-product-type negative this feature exists to produce.
  const result = filterSelfBlocking(
    [{ text: "soy candle making kit", matchType: "phrase" as const }],
    VOCABULARY,
  );
  assert.equal(result.keep.length, 1, JSON.stringify(result.rejected));
  assert.equal(result.keep[0].text, "soy candle making kit");
});

test("THE CONTAINMENT DIRECTION IS KEYWORD-CONTAINS-NEGATIVE, not the reverse", () => {
  // A negative blocks a keyword when the KEYWORD contains the negative phrase.
  // "free soy candles" as a negative does NOT block the keyword "soy candles",
  // because the keyword lacks "free".
  const result = filterSelfBlocking(
    [{ text: "free soy candles", matchType: "phrase" as const }],
    VOCABULARY,
  );
  assert.equal(result.keep.length, 1, JSON.stringify(result.rejected));
});

test("an already-stored negative is refused as a duplicate", () => {
  const result = filterSelfBlocking(
    [{ text: "wholesale", matchType: "broad" as const }],
    VOCABULARY,
    [{ text: "wholesale", matchType: "broad" as const }],
  );
  assert.equal(result.rejected[0].rejection, "duplicate");
});

test("THE CALLER'S OWN FIELDS TRAVEL THROUGH THE FILTER", () => {
  // The index-pairing bug this generic signature exists to remove: with a
  // refusal in the middle, re-pairing survivors against the input by index
  // attaches the wrong ad group to everything after it.
  const result = filterSelfBlocking(
    [
      { text: "candles", matchType: "broad" as const, adGroupId: "A" },
      { text: "wholesale", matchType: "broad" as const, adGroupId: "B" },
      { text: "clearance", matchType: "broad" as const, adGroupId: "C" },
    ],
    VOCABULARY,
  );
  assert.equal(result.keep.length, 2);
  assert.deepEqual(
    result.keep.map((n) => n.adGroupId),
    ["B", "C"],
  );
});

test("dedupe keeps the first occurrence and drops an empty term", () => {
  const out = dedupeNegatives([
    { text: "Wholesale", matchType: "broad" as const, reason: "first" },
    { text: "wholesale", matchType: "broad" as const, reason: "second" },
    // Same text, DIFFERENT match type — two legitimately different criteria.
    { text: "wholesale", matchType: "exact" as const },
    { text: "   ", matchType: "broad" as const },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].reason, "first");
  assert.equal(out[1].matchType, "exact");
});

test("negative match types map to Google's enum and are EXPLAINED", () => {
  assert.equal(googleNegativeMatchType("exact"), "EXACT");
  assert.equal(googleNegativeMatchType("phrase"), "PHRASE");
  assert.equal(googleNegativeMatchType("broad"), "BROAD");
  // The broad-match difference is the most common way a merchant adds a negative
  // that does not do what they expected, so it is stated at the point of choice.
  assert.match(describeNegativeMatchType("broad"), /does not expand to synonyms/);
});
