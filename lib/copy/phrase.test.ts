import { test } from "node:test";
import assert from "node:assert/strict";

import { clampPhrase, clampToSentence, hasDanglingTail, endsOnDanglingWord } from "./phrase";
import { charLength } from "./rsa";

// ── the defect this module exists to prevent ────────────────────────────────

test("an over-budget headline is clamped at a word boundary, never mid-word", () => {
  const result = clampPhrase("Transform Your Wall Into Sacred Art Today", 30);
  assert.equal(result.truncated, true);
  assert.ok(charLength(result.text) <= 30);
  // The reference's blind slice produced "Transform Your Wall Into Sacre".
  assert.notEqual(result.text, "Transform Your Wall Into Sacre");
  assert.ok(!result.text.endsWith("Sacre"));
});

test("a phrase that fits is returned untouched and unflagged", () => {
  const result = clampPhrase("Shop Handmade Soy Candles", 30);
  assert.equal(result.text, "Shop Handmade Soy Candles");
  assert.equal(result.truncated, false);
  assert.equal(result.repaired, false);
  assert.equal(result.incomplete, false);
  assert.equal(result.reason, undefined);
});

// ── code points, not UTF-16 units (decision D38) ────────────────────────────

test("the budget is counted in code points, so emoji are not double-counted", () => {
  // Ten astral code points. `"".length` would report 20 and over-truncate.
  const text = "😀😀😀😀😀😀😀😀😀😀";
  assert.equal(charLength(text), 10);
  const result = clampPhrase(text, 10);
  assert.equal(result.truncated, false);
  assert.equal(result.text, text);
});

test("Devanagari is measured the way Google measures it", () => {
  const text = "हस्तनिर्मित मोमबत्तियाँ खरीदें";
  const result = clampPhrase(text, 30);
  assert.equal(result.truncated, charLength(text) > 30);
  assert.ok(charLength(result.text) <= 30);
});

test("clamping never splits a surrogate pair", () => {
  const result = clampPhrase("😀😀😀😀😀", 3);
  assert.equal(charLength(result.text), 3);
  assert.ok(![...result.text].some((c) => c.charCodeAt(0) >= 0xd800 && c.charCodeAt(0) <= 0xdbff && c.length === 1));
});

// ── dangling tails ──────────────────────────────────────────────────────────

test("a trailing preposition is a dangling tail and is repaired", () => {
  assert.equal(hasDanglingTail("Transform Your Wall Into"), true);
  const result = clampPhrase("Transform Your Wall Into", 30);
  assert.equal(result.repaired, true);
  assert.equal(result.text, "Transform Your Wall");
});

test("trailing punctuation that promises another clause is dropped", () => {
  assert.equal(hasDanglingTail("Premium pigment,"), true);
  assert.equal(clampPhrase("Premium pigment on canvas,", 40).text, "Premium pigment on canvas");
});

test("a determiner followed by an attributive adjective is incomplete", () => {
  assert.equal(endsOnDanglingWord("Every line a sacred"), true);
  // …but the adjective alone, without a determiner, is a complete terse claim.
  assert.equal(endsOnDanglingWord("Simply sacred."), false);
});

test("a copula dangles only when nothing closes the thought", () => {
  assert.equal(endsOnDanglingWord("The world you're"), true);
  assert.equal(endsOnDanglingWord("walls that reflect who you actually are."), false);
});

test("a promise adjective after a coordinator is a cut-off benefit", () => {
  assert.equal(endsOnDanglingWord("7-day returns & free"), true);
  // Predicate position is a finished thought and must never be flagged.
  assert.equal(endsOnDanglingWord("Shipping is free"), false);
  assert.equal(endsOnDanglingWord("Returns are easy"), false);
});

test("a stranded imperative opening the final sentence is caught", () => {
  assert.equal(endsOnDanglingWord("Refunds in 7-10 days. Start"), true);
  // Mid-phrase, and as a complete one-word imperative, both stay.
  assert.equal(endsOnDanglingWord("Shop Ganesha Canvas Paintings"), false);
  assert.equal(endsOnDanglingWord("Free shipping. Shop."), false);
});

test("a phrase that cannot be repaired is reported incomplete rather than shipped", () => {
  const result = clampPhrase("with the", 30);
  assert.equal(result.incomplete, true);
  assert.ok(result.reason === "dangling" || result.reason === "too_short");
});

test("the minimum phrase length is a parameter, so short asset values survive", () => {
  // "Rings" is a legitimate snippet value and far under the 10-char default.
  assert.equal(clampPhrase("Rings", 25, 1).incomplete, false);
  assert.equal(clampPhrase("Rings", 25, 1).text, "Rings");
});

test("empty input is not an error and is not incomplete", () => {
  const result = clampPhrase("   ", 30);
  assert.equal(result.text, "");
  assert.equal(result.incomplete, false);
});

test("wrapping quotes a model added are stripped", () => {
  assert.equal(clampPhrase('"Shop Soy Candles"', 30).text, "Shop Soy Candles");
});

// ── sentence clamping ───────────────────────────────────────────────────────

test("an over-budget description falls back to whole sentences", () => {
  const text =
    "250+ stores rebuilt with measurable growth. Schedule a free consultation. Call +91 88375 12345";
  const clamped = clampToSentence(text, 90);
  assert.equal(clamped, "250+ stores rebuilt with measurable growth. Schedule a free consultation.");
  assert.ok(charLength(clamped) <= 90);
});

test("a dot inside an email or a number is not a sentence boundary", () => {
  const text =
    "Free consultation and WhatsApp support all week long. Email info@thefabcode.org to start now";
  const clamped = clampToSentence(text, 90);
  assert.ok(!clamped.endsWith("info@thefabcode."));
  assert.equal(clamped, "Free consultation and WhatsApp support all week long.");
});

test("a description whose first sentence does not fit yields nothing", () => {
  const text = `${"a".repeat(120)}. Second sentence.`;
  assert.equal(clampToSentence(text, 90), "");
});

test("text already inside the budget is returned whole", () => {
  assert.equal(clampToSentence("Short enough.", 90), "Short enough.");
});
