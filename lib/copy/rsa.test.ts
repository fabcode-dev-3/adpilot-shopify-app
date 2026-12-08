import { test } from "node:test";
import assert from "node:assert/strict";

import {
  charLength,
  truncateChars,
  validateRsaAssets,
  prepareRsaAssets,
  isSendable,
  describeProblem,
  MAX_HEADLINE_CHARS,
  MAX_DESCRIPTION_CHARS,
  MIN_HEADLINES,
  MIN_DESCRIPTIONS,
  MAX_HEADLINES,
  MAX_DESCRIPTIONS,
} from "./rsa";

const OK_HEADLINES = ["Buy handmade candles", "Free shipping in India", "Shop soy candles"];
const OK_DESCRIPTIONS = [
  "Hand-poured soy candles made in small batches. Free delivery on orders over 999.",
  "Clean-burning, long-lasting scents. Shop the collection today.",
];

// ── code points, not UTF-16 units ───────────────────────────────────────────

test("CHARACTERS ARE COUNTED AS CODE POINTS, NOT UTF-16 UNITS", () => {
  // Google counts a character as a code point. `"".length` counts UTF-16
  // units, so an emoji counts as 2 and a Devanagari string can be miscounted —
  // which would silently OVER-TRUNCATE copy for a merchant advertising in
  // Hindi, exactly the Workspace shape this product is built for.
  const emoji = "🎉";
  assert.equal(emoji.length, 2, "UTF-16 units");
  assert.equal(charLength(emoji), 1, "code points");

  const hindi = "मोमबत्ती";
  assert.equal(charLength(hindi), [...hindi].length);
});

test("truncation never splits a surrogate pair", () => {
  // Slicing by `.length` at an odd boundary produces a lone surrogate — an
  // invalid string Google rejects, and one that renders as a replacement box.
  const text = "🎉🎉🎉🎉";
  const cut = truncateChars(text, 2);
  assert.equal(charLength(cut), 2);
  assert.equal(cut, "🎉🎉");
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut), false, "lone high surrogate");
});

test("a headline of exactly the limit is accepted; one over is not", () => {
  const exact = "a".repeat(MAX_HEADLINE_CHARS);
  const over = "a".repeat(MAX_HEADLINE_CHARS + 1);

  assert.deepEqual(
    validateRsaAssets({ headlines: [exact, "b", "c"], descriptions: OK_DESCRIPTIONS }),
    [],
  );

  const problems = validateRsaAssets({
    headlines: [over, "b", "c"],
    descriptions: OK_DESCRIPTIONS,
  });
  assert.equal(problems.length, 1);
  assert.equal(problems[0].kind, "too_long");
});

test("an emoji headline at the limit in CODE POINTS is accepted", () => {
  // 30 emoji is 60 UTF-16 units. A naive `.length` check would refuse it.
  const headline = "🎉".repeat(MAX_HEADLINE_CHARS);
  assert.deepEqual(
    validateRsaAssets({ headlines: [headline, "b", "c"], descriptions: OK_DESCRIPTIONS }),
    [],
  );
});

// ── counts ──────────────────────────────────────────────────────────────────

test("a valid set produces NO problems — the validator is not vacuous", () => {
  assert.deepEqual(validateRsaAssets({ headlines: OK_HEADLINES, descriptions: OK_DESCRIPTIONS }), []);
  assert.equal(isSendable({ headlines: OK_HEADLINES, descriptions: OK_DESCRIPTIONS }), true);
});

test("Google's minimum and maximum counts are enforced on both fields", () => {
  const tooFewHeadlines = validateRsaAssets({
    headlines: OK_HEADLINES.slice(0, MIN_HEADLINES - 1),
    descriptions: OK_DESCRIPTIONS,
  });
  assert.ok(tooFewHeadlines.some((p) => p.kind === "too_few" && p.field === "headline"));

  const tooFewDescriptions = validateRsaAssets({
    headlines: OK_HEADLINES,
    descriptions: OK_DESCRIPTIONS.slice(0, MIN_DESCRIPTIONS - 1),
  });
  assert.ok(tooFewDescriptions.some((p) => p.kind === "too_few" && p.field === "description"));

  const tooManyHeadlines = validateRsaAssets({
    headlines: Array.from({ length: MAX_HEADLINES + 1 }, (_, i) => `Headline ${i}`),
    descriptions: OK_DESCRIPTIONS,
  });
  assert.ok(tooManyHeadlines.some((p) => p.kind === "too_many" && p.field === "headline"));

  const tooManyDescriptions = validateRsaAssets({
    headlines: OK_HEADLINES,
    descriptions: Array.from({ length: MAX_DESCRIPTIONS + 1 }, (_, i) => `Description number ${i}`),
  });
  assert.ok(tooManyDescriptions.some((p) => p.kind === "too_many" && p.field === "description"));
});

// ── duplicates and banned characters ────────────────────────────────────────

test("DUPLICATES ARE CAUGHT CASE-INSENSITIVELY — Google refuses them", () => {
  // "Free Shipping" and "free shipping" are the same asset to Google, so
  // keeping both is a rejection rather than variety.
  const problems = validateRsaAssets({
    headlines: ["Free shipping", "FREE SHIPPING", "Shop now"],
    descriptions: OK_DESCRIPTIONS,
  });
  assert.equal(problems.filter((p) => p.kind === "duplicate").length, 1);
});

test("a `!` is refused in a headline, and a second one in a description", () => {
  const headline = validateRsaAssets({
    headlines: ["Buy now!", "b", "c"],
    descriptions: OK_DESCRIPTIONS,
  });
  assert.ok(headline.some((p) => p.kind === "banned_character"));

  // One is allowed in a description.
  assert.deepEqual(
    validateRsaAssets({
      headlines: OK_HEADLINES,
      descriptions: ["Shop the collection today!", OK_DESCRIPTIONS[1]],
    }),
    [],
  );

  const twoBangs = validateRsaAssets({
    headlines: OK_HEADLINES,
    descriptions: ["Shop now! Save today!", OK_DESCRIPTIONS[1]],
  });
  assert.ok(twoBangs.some((p) => p.kind === "banned_character"));
});

test("a blank or whitespace-only asset is refused", () => {
  const problems = validateRsaAssets({
    headlines: ["", "   ", "Shop now"],
    descriptions: OK_DESCRIPTIONS,
  });
  assert.equal(problems.filter((p) => p.kind === "empty").length, 2);
});

// ── ALL problems, not the first ─────────────────────────────────────────────

test("EVERY problem is reported at once, not just the first", () => {
  // A merchant fixing copy should see everything wrong rather than resubmitting
  // fifteen times, and a launch gate should be able to list them.
  const problems = validateRsaAssets({
    headlines: ["a".repeat(40), "a".repeat(40), ""],
    descriptions: [],
  });
  assert.ok(problems.length >= 4, `expected several problems, got ${problems.length}`);
  const kinds = new Set(problems.map((p) => p.kind));
  assert.ok(kinds.has("too_long"));
  assert.ok(kinds.has("empty"));
  assert.ok(kinds.has("too_few"));
});

test("every problem has a merchant-readable sentence naming the asset", () => {
  const problems = validateRsaAssets({ headlines: ["a".repeat(40), "b", "c"], descriptions: [] });
  assert.ok(problems.length > 0);
  for (const problem of problems) {
    const message = describeProblem(problem);
    assert.ok(message.length > 15, `"${message}" is not a sentence`);
    // No developer vocabulary leaks into it.
    assert.equal(/undefined|null|\[object/.test(message), false, message);
  }
  // The too-long one names the position (1-based) and both numbers.
  const tooLong = problems.find((p) => p.kind === "too_long");
  assert.ok(tooLong);
  assert.match(describeProblem(tooLong), /Headline 1/);
  assert.match(describeProblem(tooLong), /40 characters/);
  assert.match(describeProblem(tooLong), new RegExp(String(MAX_HEADLINE_CHARS)));
});

// ── prepareRsaAssets: fixes, and reports every one ──────────────────────────

test("prepareRsaAssets SHORTENS and REPORTS rather than silently truncating", () => {
  // The reference clamps silently, which is fine for assets it generates and
  // wrong for anything a merchant might see. Here every change is reported.
  const long = "a".repeat(45);
  const prepared = prepareRsaAssets({
    headlines: [long, "Shop now", "Free delivery"],
    descriptions: OK_DESCRIPTIONS,
  });

  assert.equal(charLength(prepared.headlines[0]), MAX_HEADLINE_CHARS);
  assert.equal(prepared.changes.length, 1);
  assert.equal(prepared.changes[0].field, "headline");
  assert.match(prepared.changes[0].why, /shortened/i);
  assert.equal(prepared.unresolved.length, 0);
});

test("prepareRsaAssets removes duplicates and blanks, and says which", () => {
  const prepared = prepareRsaAssets({
    headlines: ["Shop now", "SHOP NOW", "", "Free delivery", "Soy candles"],
    descriptions: OK_DESCRIPTIONS,
  });
  assert.deepEqual(prepared.headlines, ["Shop now", "Free delivery", "Soy candles"]);
  assert.equal(prepared.removed.length, 2);
  assert.ok(prepared.removed.some((r) => r.why === "duplicate"));
  assert.ok(prepared.removed.some((r) => r.why === "blank"));
});

test("prepareRsaAssets strips a `!` from a headline rather than dropping it", () => {
  // Dropping the headline would change what the ad can say; the words are
  // still the merchant's.
  const prepared = prepareRsaAssets({
    headlines: ["Buy now!", "Shop soy candles", "Free delivery"],
    descriptions: OK_DESCRIPTIONS,
  });
  assert.equal(prepared.headlines[0], "Buy now");
  assert.equal(prepared.unresolved.length, 0);
});

test("prepareRsaAssets NEVER INVENTS AN ASSET to reach the minimum", () => {
  // Fabricating a headline would be fabricating ad copy. It reports the
  // shortfall as unresolved instead.
  const prepared = prepareRsaAssets({ headlines: ["Only one"], descriptions: [] });
  assert.equal(prepared.headlines.length, 1);
  assert.ok(prepared.unresolved.some((p) => p.kind === "too_few" && p.field === "headline"));
  assert.ok(prepared.unresolved.some((p) => p.kind === "too_few" && p.field === "description"));
});

test("prepareRsaAssets drops assets over the count limit and reports them", () => {
  const prepared = prepareRsaAssets({
    headlines: Array.from({ length: MAX_HEADLINES + 3 }, (_, i) => `Headline ${i}`),
    descriptions: OK_DESCRIPTIONS,
  });
  assert.equal(prepared.headlines.length, MAX_HEADLINES);
  assert.equal(prepared.removed.filter((r) => /over Google's limit/.test(r.why)).length, 3);
  assert.equal(prepared.unresolved.length, 0);
});

test("prepareRsaAssets output is always re-validated, so `unresolved` cannot lie", () => {
  // `unresolved` comes from re-running the validator on the fixed output rather
  // than from a hand-maintained opinion about what `fix` managed.
  const prepared = prepareRsaAssets({
    headlines: ["a".repeat(200), "b".repeat(200), "c".repeat(200)],
    descriptions: ["d".repeat(200), "e".repeat(200)],
  });
  assert.deepEqual(prepared.unresolved, []);
  assert.equal(isSendable(prepared), true);
});

test("a description at exactly 90 characters is accepted", () => {
  const exact = "x".repeat(MAX_DESCRIPTION_CHARS);
  assert.deepEqual(
    validateRsaAssets({ headlines: OK_HEADLINES, descriptions: [exact, "second one here"] }),
    [],
  );
});
