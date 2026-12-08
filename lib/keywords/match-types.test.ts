import { test } from "node:test";
import assert from "node:assert/strict";

import {
  normalizeKeywordText,
  rejectionFor,
  prepareKeywords,
  keywordsToAdd,
  googleMatchType,
  wordCount,
  MAX_KEYWORD_LENGTH,
  MAX_KEYWORD_WORDS,
  REJECTION_MESSAGES,
  type KeywordInput,
} from "./match-types";

// ── the CSV trap ────────────────────────────────────────────────────────────

test("MATCH-TYPE SYNTAX IS STRIPPED — this is the Keyword Planner CSV trap", () => {
  // A Keyword Planner CSV writes match types INTO the text. Sent as-is with
  // match_type EXACT, `[running shoes]` means the literal string
  // "[running shoes]" as an exact keyword — which matches nothing a human ever
  // types, so the campaign serves zero impressions and looks like a bidding
  // problem rather than an import bug.
  assert.equal(normalizeKeywordText("[running shoes]"), "running shoes");
  assert.equal(normalizeKeywordText('"running shoes"'), "running shoes");
  assert.equal(normalizeKeywordText("  [ Running   Shoes ]  "), "running   shoes".replace(/\s+/g, " "));
});

test("only WRAPPING punctuation is stripped; a stray bracket is a rejection", () => {
  // Silently deleting a mid-term bracket would change the merchant's keyword.
  // It is reported instead.
  const text = normalizeKeywordText("running [shoes");
  assert.equal(text, "running [shoes");
  assert.equal(rejectionFor(text), "invalid_character");
});

test("case is folded, because Google matches case-insensitively", () => {
  // "Running Shoes" and "running shoes" ARE duplicates to Google, so keeping
  // both is a rejected mutate rather than extra coverage.
  assert.equal(normalizeKeywordText("Running Shoes"), "running shoes");
  assert.equal(normalizeKeywordText("RUNNING SHOES"), "running shoes");
});

test("whitespace is collapsed and commas become spaces", () => {
  assert.equal(normalizeKeywordText("running\t\nshoes"), "running shoes");
  // A comma inside a keyword is always a CSV artefact, and Google refuses it.
  assert.equal(normalizeKeywordText("running,shoes"), "running shoes");
});

test("normalization does NOT stem, singularize or otherwise rewrite words", () => {
  // We do not "clean up" a merchant's own words.
  assert.equal(normalizeKeywordText("running shoes"), "running shoes");
  assert.equal(normalizeKeywordText("shoe"), "shoe");
  assert.equal(normalizeKeywordText("mens running shoes uk"), "mens running shoes uk");
});

// ── Google's limits ─────────────────────────────────────────────────────────

test("Google's own constraints are each enforced with a NAMED reason", () => {
  // A launch that fails with "invalid keyword" and no subject is unactionable
  // when a merchant has two hundred of them.
  assert.equal(rejectionFor(""), "empty");
  assert.equal(rejectionFor("a".repeat(MAX_KEYWORD_LENGTH + 1)), "too_long");
  assert.equal(
    rejectionFor(Array.from({ length: MAX_KEYWORD_WORDS + 1 }, () => "word").join(" ")),
    "too_many_words",
  );
  assert.equal(rejectionFor("buy now!"), "invalid_character");

  // And the boundaries themselves are ACCEPTED.
  assert.equal(rejectionFor("a".repeat(MAX_KEYWORD_LENGTH)), null);
  assert.equal(
    rejectionFor(Array.from({ length: MAX_KEYWORD_WORDS }, () => "word").join(" ")),
    null,
  );
});

test("every rejection has a merchant-readable message", () => {
  for (const reason of ["empty", "too_long", "too_many_words", "invalid_character"] as const) {
    assert.ok(REJECTION_MESSAGES[reason].length > 5, reason);
  }
});

test("wordCount handles the empty string without claiming one word", () => {
  assert.equal(wordCount(""), 0);
  assert.equal(wordCount("one"), 1);
  assert.equal(wordCount("one two"), 2);
});

// ── dedupe ──────────────────────────────────────────────────────────────────

test("DEDUPE IS ON text::matchType, NOT ON TEXT", () => {
  // The same word as EXACT and as PHRASE are two legitimate, differently-bidding
  // criteria. Collapsing them would silently drop coverage the merchant chose.
  const prepared = prepareKeywords([
    { text: "running shoes", matchType: "exact" },
    { text: "running shoes", matchType: "phrase" },
    { text: "running shoes", matchType: "broad" },
  ]);
  assert.equal(prepared.accepted.length, 3);
  assert.equal(prepared.duplicates.length, 0);
});

test("a true duplicate is collapsed and REPORTED, not silently dropped", () => {
  const prepared = prepareKeywords([
    { text: "Running Shoes", matchType: "exact" },
    { text: "running shoes", matchType: "exact" },
    { text: "  [running shoes] ", matchType: "exact" },
  ]);
  assert.equal(prepared.accepted.length, 1);
  assert.equal(prepared.duplicates.length, 2);
});

test("ORDER IS PRESERVED AND FIRST-SEEN WINS", () => {
  // The caller ranked these — by search volume, usually — and a dedupe that
  // reordered them would discard the ranking the merchant is about to see.
  const prepared = prepareKeywords([
    { text: "third", matchType: "broad" },
    { text: "first", matchType: "broad" },
    { text: "second", matchType: "broad" },
    { text: "FIRST", matchType: "broad" },
  ]);
  assert.deepEqual(
    prepared.accepted.map((k) => k.text),
    ["third", "first", "second"],
  );
  // First-seen wins: the original casing of the FIRST occurrence is recorded.
  assert.equal(prepared.accepted[1].original, "first");
});

test("NOTHING IS SILENTLY DROPPED — every input lands in exactly one list", () => {
  // A conservation property, which is stronger than checking the three lists
  // individually: it fails if a future branch forgets to record something.
  const inputs: KeywordInput[] = [
    { text: "good keyword", matchType: "exact" },
    { text: "good keyword", matchType: "exact" }, // duplicate
    { text: "", matchType: "broad" }, // rejected
    { text: "a".repeat(200), matchType: "phrase" }, // rejected
    { text: "another good one", matchType: "phrase" },
    { text: "bad!", matchType: "broad" }, // rejected
  ];

  const prepared = prepareKeywords(inputs);
  assert.equal(
    prepared.accepted.length + prepared.rejected.length + prepared.duplicates.length,
    inputs.length,
  );
  assert.equal(prepared.accepted.length, 2);
  assert.equal(prepared.rejected.length, 3);
  assert.equal(prepared.duplicates.length, 1);
});

test("a rejection carries the ORIGINAL text, so the merchant recognises it", () => {
  const prepared = prepareKeywords([{ text: "Buy Now!", matchType: "exact" }]);
  assert.equal(prepared.rejected.length, 1);
  assert.equal(prepared.rejected[0].original, "Buy Now!");
  assert.equal(prepared.rejected[0].reason, "invalid_character");
});

test("an accepted keyword keeps its original alongside the normalized text", () => {
  const prepared = prepareKeywords([{ text: "  [Running Shoes] ", matchType: "exact" }]);
  assert.equal(prepared.accepted[0].text, "running shoes");
  assert.equal(prepared.accepted[0].original, "  [Running Shoes] ");
});

test("an empty input list is an empty result, not an error", () => {
  const prepared = prepareKeywords([]);
  assert.deepEqual(prepared.accepted, []);
  assert.deepEqual(prepared.rejected, []);
  assert.deepEqual(prepared.duplicates, []);
});

// ── the retry helper ────────────────────────────────────────────────────────

test("keywordsToAdd excludes what the ad group already carries", () => {
  // Re-sending a keyword Google already has is REJECTED, which in an atomic
  // batch fails the entire retry.
  const wanted = prepareKeywords([
    { text: "running shoes", matchType: "exact" },
    { text: "trail shoes", matchType: "phrase" },
  ]).accepted;

  const toAdd = keywordsToAdd(wanted, [{ text: "Running Shoes", matchType: "exact" }]);
  assert.equal(toAdd.length, 1);
  assert.equal(toAdd[0].text, "trail shoes");
});

test("keywordsToAdd compares on the NORMALIZED text of both sides", () => {
  // The existing list comes from Google, whose text may differ in case or
  // spacing from ours.
  const wanted = prepareKeywords([{ text: "running shoes", matchType: "exact" }]).accepted;
  assert.equal(keywordsToAdd(wanted, [{ text: "  RUNNING   SHOES ", matchType: "exact" }]).length, 0);
  // A different match type is NOT already carried.
  assert.equal(keywordsToAdd(wanted, [{ text: "running shoes", matchType: "phrase" }]).length, 1);
});

// ── the transport mapping ───────────────────────────────────────────────────

test("match types map to Google's enum at the boundary only", () => {
  assert.equal(googleMatchType("exact"), "EXACT");
  assert.equal(googleMatchType("phrase"), "PHRASE");
  assert.equal(googleMatchType("broad"), "BROAD");
});
