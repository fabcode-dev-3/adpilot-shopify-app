import { test } from "node:test";
import assert from "node:assert/strict";

import {
  prepareDraft,
  describeLineIssues,
  stripKeywordVerbatim,
  mergeEditedLines,
  deriveEditedIndexes,
  RSA_TARGET_HEADLINES,
  RSA_TARGET_DESCRIPTIONS,
  HEADLINE_DRAFT_COUNT,
  DESCRIPTION_DRAFT_COUNT,
} from "./draft";
import { HEADLINE_BATCH_SIZE, HEADLINE_BATCH_COUNT } from "./generate";
import { charLength } from "./rsa";

function headlines(count: number, prefix = "Headline"): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix} number ${i + 1}`);
}

function descriptions(count: number): string[] {
  return Array.from(
    { length: count },
    (_, i) => `Description ${i + 1} explains a real customer benefit clearly.`,
  );
}

test("the drafter is asked for more lines than are kept", () => {
  assert.ok(HEADLINE_DRAFT_COUNT > RSA_TARGET_HEADLINES);
  assert.ok(DESCRIPTION_DRAFT_COUNT > RSA_TARGET_DESCRIPTIONS);
});

test("the headline batches add up to the declared over-draw", () => {
  // Two constants describing one quantity. If they drift, the drafter either
  // asks for fewer candidates than the over-draw promises — starving the set
  // whose margin is the whole reason a bad line can be dropped rather than cut —
  // or for more, quietly growing every reply back toward the ceiling.
  assert.equal(HEADLINE_BATCH_SIZE * HEADLINE_BATCH_COUNT, HEADLINE_DRAFT_COUNT);
});

test("a clean overdrawn draft is cut to exactly 15 and 4", () => {
  const result = prepareDraft({
    headlines: headlines(HEADLINE_DRAFT_COUNT),
    descriptions: descriptions(DESCRIPTION_DRAFT_COUNT),
  });
  assert.equal(result.headlines.length, RSA_TARGET_HEADLINES);
  assert.equal(result.descriptions.length, RSA_TARGET_DESCRIPTIONS);
  assert.equal(result.complete, true);
  assert.equal(result.clean, true);
});

// ── the defect: an over-budget headline must be dropped, never cut ──────────

test("an over-budget headline is dropped whole rather than cut into a fragment", () => {
  const long = "Transparent Pricing, No Surprises Ever";
  const result = prepareDraft({
    headlines: [long, ...headlines(HEADLINE_DRAFT_COUNT - 1)],
    descriptions: descriptions(DESCRIPTION_DRAFT_COUNT),
  });
  assert.ok(!result.headlines.includes("Transparent Pricing, No"));
  assert.ok(!result.headlines.some((h) => long.startsWith(h) && h !== long));
  const issue = result.issues.find((i) => i.index === 0 && i.field === "headline");
  assert.equal(issue?.reason, "truncated");
  assert.equal(issue?.original, long);
});

test("an over-budget description falls back to complete sentences", () => {
  const long =
    "250+ stores rebuilt with measurable growth. Schedule a free consultation. Call +91 88375 12345";
  const result = prepareDraft({
    headlines: headlines(HEADLINE_DRAFT_COUNT),
    descriptions: [long, ...descriptions(DESCRIPTION_DRAFT_COUNT - 1)],
  });
  assert.equal(
    result.descriptions[0],
    "250+ stores rebuilt with measurable growth. Schedule a free consultation.",
  );
  assert.ok(result.descriptions.every((d) => charLength(d) <= 90));
});

test("a description whose salvaged sentence wastes half the budget is dropped", () => {
  const long = `Tiny. ${"x".repeat(120)}`;
  const result = prepareDraft({
    headlines: headlines(HEADLINE_DRAFT_COUNT),
    descriptions: [long, ...descriptions(DESCRIPTION_DRAFT_COUNT - 1)],
  });
  assert.ok(!result.descriptions.includes("Tiny."));
});

test('the "repair" strategy clamps instead of dropping, for a caller with no retry', () => {
  const result = prepareDraft(
    { headlines: ["Transparent Pricing, No Surprises Ever"], descriptions: [] },
    { overBudget: "repair" },
  );
  assert.equal(result.headlines.length, 1);
  assert.ok(charLength(result.headlines[0]) <= 30);
});

// ── the other refusals ──────────────────────────────────────────────────────

test("a duplicate is dropped and reported against its own index", () => {
  const list = headlines(HEADLINE_DRAFT_COUNT);
  list[5] = list[0];
  const result = prepareDraft({ headlines: list, descriptions: descriptions(4) });
  const issue = result.issues.find((i) => i.reason === "duplicate");
  assert.equal(issue?.index, 5);
  assert.equal(new Set(result.headlines.map((h) => h.toLowerCase())).size, result.headlines.length);
});

test("a prohibited symbol drops the line rather than being stripped out of it", () => {
  const list = headlines(HEADLINE_DRAFT_COUNT);
  list[2] = "134 Reviews, 4.8★";
  const result = prepareDraft({ headlines: list, descriptions: descriptions(4) });
  assert.ok(!result.headlines.some((h) => h.includes("★")));
  assert.ok(!result.headlines.includes("134 Reviews, 4.8"));
  assert.equal(result.issues.find((i) => i.index === 2)?.reason, "prohibited_symbol");
});

test("a blank line is reported and never padded over", () => {
  const result = prepareDraft({ headlines: ["", "Real headline here"], descriptions: [] });
  assert.equal(result.headlines.length, 1);
  assert.equal(result.complete, false);
});

test("nothing is invented to reach the target count", () => {
  const result = prepareDraft({ headlines: headlines(3), descriptions: descriptions(1) });
  assert.equal(result.headlines.length, 3);
  assert.equal(result.descriptions.length, 1);
  assert.equal(result.complete, false);
});

test("issue indexes point at the writer's original array, not the surviving set", () => {
  const result = prepareDraft({
    headlines: ["Good headline one", "", "Good headline two"],
    descriptions: [],
  });
  assert.equal(result.issues[0].index, 1);
});

// ── feedback ────────────────────────────────────────────────────────────────

test("feedback quotes the real overrun so the writer learns the budget", () => {
  const long = "Transparent Pricing, No Surprises Ever";
  const result = prepareDraft({ headlines: [long], descriptions: [] });
  const [line] = describeLineIssues(result.issues.filter((i) => i.reason === "truncated"));
  assert.ok(line.includes(String(charLength(long))));
  assert.ok(line.includes("30"));
  assert.ok(line.includes(long));
});

test("every issue reason produces a sentence", () => {
  const result = prepareDraft({
    headlines: ["Transparent Pricing, No Surprises Ever", "134 Reviews, 4.8★", "Same line", "Same line", "with the"],
    descriptions: [],
  });
  const lines = describeLineIssues(result.issues);
  assert.equal(lines.length, result.issues.length);
  assert.ok(lines.every((l) => l.length > 20));
});

// ── the keyword-verbatim guard ──────────────────────────────────────────────

test("a headline that is a keyword copied verbatim is dropped", () => {
  const out = stripKeywordVerbatim(
    ["canvas wall art", "Shop Canvas Wall Art Today"],
    ["canvas wall art"],
  );
  assert.deepEqual(out, ["Shop Canvas Wall Art Today"]);
});

test("the match is exact and case-insensitive, never a substring", () => {
  assert.deepEqual(stripKeywordVerbatim(["  Canvas Wall Art  "], ["canvas wall art"]), []);
  assert.deepEqual(
    stripKeywordVerbatim(["Premium canvas wall art prints"], ["canvas wall art"]),
    ["Premium canvas wall art prints"],
  );
});

test("no keywords means nothing is stripped", () => {
  assert.deepEqual(stripKeywordVerbatim(["anything at all"], []), ["anything at all"]);
});

// ── a human's own lines survive regeneration ────────────────────────────────

test("an edited line is restored at its own index after regeneration", () => {
  const merged = mergeEditedLines(
    ["Generated A", "Generated B", "Generated C"],
    ["Generated A", "My Own Headline", "Generated C"],
    [1],
  );
  assert.deepEqual(merged.lines, ["Generated A", "My Own Headline", "Generated C"]);
  assert.deepEqual(merged.editedIndexes, [1]);
  assert.deepEqual(merged.dropped, []);
});

test("an edit that would duplicate another line is dropped AND reported", () => {
  const merged = mergeEditedLines(["Shop Canvas Art", "Generated B"], ["x", "Shop Canvas Art"], [1]);
  assert.deepEqual(merged.lines, ["Shop Canvas Art", "Generated B"]);
  assert.deepEqual(merged.dropped, ["Shop Canvas Art"]);
  assert.deepEqual(merged.editedIndexes, []);
});

test("an edit with nowhere to go in a shorter set is reported, never appended", () => {
  const merged = mergeEditedLines(["A", "B"], ["A", "B", "My Own Line"], [2]);
  assert.equal(merged.lines.length, 2);
  assert.deepEqual(merged.dropped, ["My Own Line"]);
});

test("with no recorded edits, regeneration wins outright", () => {
  const merged = mergeEditedLines(["New A", "New B"], ["Old A", "Old B"], []);
  assert.deepEqual(merged.lines, ["New A", "New B"]);
});

// ── deriving which lines a human wrote ──────────────────────────────────────

test("a changed line is recorded as the human's", () => {
  assert.deepEqual(deriveEditedIndexes(["A", "Mine", "C"], ["A", "B", "C"]), [1]);
});

test("a line added beyond the stored set is the human's", () => {
  assert.deepEqual(deriveEditedIndexes(["A", "B"], ["A"]), [1]);
});

test("a first save with nothing stored marks the whole set as the human's", () => {
  assert.deepEqual(deriveEditedIndexes(["A", "B"], []), [0, 1]);
});

test("an already-recorded edit stays recorded when a later save changes nothing", () => {
  // The stored text at index 1 IS the human's, so it diffs clean — without
  // carrying the flag forward, their line would lose its protection.
  assert.deepEqual(deriveEditedIndexes(["A", "Mine"], ["A", "Mine"], [1]), [1]);
});

test("whitespace-only differences are not edits", () => {
  assert.deepEqual(deriveEditedIndexes(["A  B"], ["A B"]), []);
});

test("a recorded index outside the new set is dropped rather than carried", () => {
  assert.deepEqual(deriveEditedIndexes(["A"], ["A"], [5]), []);
});
