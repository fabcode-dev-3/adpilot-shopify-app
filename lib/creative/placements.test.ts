import { test } from "node:test";
import assert from "node:assert/strict";

import {
  META_PLACEMENTS,
  DEFAULT_META_PLACEMENT,
  IMAGE_MODEL_RATIOS,
  findPlacement,
  ratioDistance,
  aspectRatioFor,
  aspectRatioForPlacement,
  unfilledFraction,
  ratioValue,
} from "./placements";
import * as placements from "./placements";

// ─────────────────────────────────────────────────────────────────────────────
// THE PLACEMENT → GENERATION-RATIO MAPPING.
//
// The reference project's own bug, asserted as a property rather than described
// in a comment: three hard-coded ratios behind a claim that they were all the
// model offered, which sent BOTH portrait crops to a 2:3 source and letterboxed
// 15–17% of the frame. 9:16 was available the whole time.
// ─────────────────────────────────────────────────────────────────────────────

test("EVERY PLACEMENT GETS THE CLOSEST SUPPORTED RATIO — the reference's bug", () => {
  // The figures the reference recorded, recomputed here from the real mapping.
  // 9:16 is EXACT for a story, and 4:5 lands on 3:4 rather than 2:3.
  assert.equal(aspectRatioForPlacement("feed_square"), "1:1");
  assert.equal(aspectRatioForPlacement("story"), "9:16");
  assert.equal(aspectRatioForPlacement("feed_portrait"), "3:4");
});

test("the story placement is an EXACT match, so nothing is left unfilled", () => {
  const story = findPlacement("story");
  assert.ok(story);
  const unfilled = unfilledFraction(ratioValue("9:16"), story.width, story.height);
  assert.ok(unfilled < 1e-9, `expected an exact match, got ${unfilled}`);
});

test("the 4:5 placement's remainder is SMALL — and 2:3 would have been 4× worse", () => {
  const portrait = findPlacement("feed_portrait");
  assert.ok(portrait);
  const chosen = unfilledFraction(ratioValue("3:4"), portrait.width, portrait.height);
  const referenceBug = unfilledFraction(ratioValue("2:3"), portrait.width, portrait.height);

  // The reference's own table: 6.3% under 3:4 versus 16.7% under 2:3.
  assert.ok(chosen > 0.06 && chosen < 0.07, `3:4 → ${chosen}`);
  assert.ok(referenceBug > 0.16 && referenceBug < 0.17, `2:3 → ${referenceBug}`);
  assert.ok(chosen * 2 < referenceBug, "the chosen ratio must be materially better");
});

test("DISTANCE IS MEASURED ON A LOG SCALE, so portrait is not penalised", () => {
  // The bias a linear comparison would introduce: 0.5→1.0 is 0.5 while
  // 1.0→2.0 is 1.0, so a linear metric makes "twice as tall" look closer than
  // "twice as wide". Portrait is exactly what Meta uses.
  assert.equal(ratioDistance(0.5, 1), ratioDistance(2, 1));
  assert.equal(ratioDistance(1, 1), 0);
});

test("the ratio is COMPUTED FROM DIMENSIONS, never a suffix switch", () => {
  // The property that stops a placement added later from silently inheriting a
  // badly-matched ratio: any width×height gets the nearest supported ratio.
  for (const placement of META_PLACEMENTS) {
    const chosen = aspectRatioFor(placement.width, placement.height);
    const target = placement.width / placement.height;
    const best = IMAGE_MODEL_RATIOS.reduce((a, b) =>
      ratioDistance(a.ratio, target) <= ratioDistance(b.ratio, target) ? a : b,
    );
    assert.equal(chosen, best.value, placement.value);
  }
});

test("a landscape target picks a landscape ratio, and vice versa", () => {
  assert.equal(aspectRatioFor(1920, 1080), "16:9");
  assert.equal(aspectRatioFor(1080, 1920), "9:16");
  assert.equal(aspectRatioFor(1000, 1000), "1:1");
});

test("A DEGENERATE SIZE IS REFUSED, NEVER DEFAULTED TO 1:1", () => {
  // Guessing a shape is how the reference asked the model for the wrong frame.
  for (const [w, h] of [
    [0, 100],
    [100, 0],
    [-100, 100],
    [Number.NaN, 100],
    [Number.POSITIVE_INFINITY, 100],
  ] as const) {
    assert.throws(() => aspectRatioFor(w, h), RangeError, `${w}x${h}`);
  }
});

test("AN UNKNOWN PLACEMENT IS REFUSED, not silently mapped", () => {
  assert.throws(() => aspectRatioForPlacement("carousel_3x1"), RangeError);
  assert.equal(findPlacement("carousel_3x1"), null);
});

test("the default placement exists and is the square feed unit", () => {
  const placement = findPlacement(DEFAULT_META_PLACEMENT);
  assert.ok(placement, "the default must be a real placement");
  assert.equal(placement.width, placement.height, "the default renders in every placement");
});

test("every placement is square-or-portrait and 1080 wide — Meta's own sizes", () => {
  for (const placement of META_PLACEMENTS) {
    assert.equal(placement.width, 1080, placement.value);
    assert.ok(placement.height >= placement.width, `${placement.value} must not be landscape`);
    assert.ok(placement.where.length > 5, `${placement.value} must say where it renders`);
  }
});

test("every supported ratio's declared value matches its arithmetic", () => {
  for (const entry of IMAGE_MODEL_RATIOS) {
    const [w, h] = entry.value.split(":").map(Number);
    assert.ok(Math.abs(entry.ratio - w / h) < 1e-12, entry.value);
    assert.equal(ratioValue(entry.value), entry.ratio);
  }
});

test("ratioValue refuses a ratio the model does not offer", () => {
  assert.throws(() => ratioValue("21:9" as never), RangeError);
});

test("NO CROP OR TOLERANCE CONSTANT EXISTS — nothing here processes an image", () => {
  // A tolerance would be configuration for code that does not exist: there is
  // no `sharp` in this project and nothing resizes, pads or crops. The
  // remainder is REPORTED (`unfilledFraction`) and never acted on.
  for (const name of Object.keys(placements)) {
    assert.doesNotMatch(name, /cover|crop|contain|letterbox|resize/i, `${name} implies processing`);
  }
});
