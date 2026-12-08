import { test } from "node:test";
import assert from "node:assert/strict";

import { checkAdMedia, type AdMediaInput } from "./ad-media";
import type { MetaPlacementSpec } from "./placements";

// ─────────────────────────────────────────────────────────────────────────────
// PHASE 4B: THE PLACEMENT CHECK ON A MEASURED SHAPE.
//
// Before this, only a GENERATED image had a shape — the ratio it was asked for
// — and an imported photograph had none, so the placement rules did not apply to
// it and `unknown_ratio` said so. Now the pixels are read from the file when the
// bytes are stored, and the same two rules run against a real measurement.
//
// THE PROPERTY THIS FILE EXISTS FOR: a measurement REPLACES the standing "shape
// unknown" warning, and an unreadable file still gets it. Both directions have
// their own test, because getting either wrong is silent — one hides a real
// mismatch, the other nags about every photo forever.
// ─────────────────────────────────────────────────────────────────────────────

const BASE: AdMediaInput = {
  status: "attached",
  aspectRatio: null,
  width: null,
  height: null,
  contentType: "image/jpeg",
  byteSize: 250_000,
  metaImageHash: "hash-abc",
};

/** Stories and Reels: a 9:16 surface. */
function verticalPlacements(): MetaPlacementSpec {
  return { mode: "manual", publisherPlatforms: ["instagram"], instagramPositions: ["story"] };
}

function feedOnlyPlacements(): MetaPlacementSpec {
  return { mode: "manual", publisherPlatforms: ["facebook"], facebookPositions: ["feed"] };
}

function kinds(media: AdMediaInput, placements: MetaPlacementSpec) {
  return checkAdMedia(media, placements).warnings.map((warning) => warning.kind);
}

// ── the measurement replaces the standing "unknown" ─────────────────────────

test("A MEASURED IMAGE IS NO LONGER `unknown_ratio` — that was the whole gap", () => {
  const measured = { ...BASE, width: 1080, height: 1080 };
  assert.equal(kinds(measured, feedOnlyPlacements()).includes("unknown_ratio"), false);

  // And the same row WITHOUT the measurement still says it does not know, which
  // is what every imported photo did before 4B.
  assert.ok(kinds(BASE, feedOnlyPlacements()).includes("unknown_ratio"));
});

test("THE PLACEMENT RULES NOW APPLY TO AN IMPORTED PHOTOGRAPH", () => {
  // A landscape product shot in Stories: the mismatch that was previously
  // invisible because the shape was unknown.
  const landscape = { ...BASE, width: 1600, height: 900 };
  const warned = kinds(landscape, verticalPlacements());
  assert.ok(warned.includes("vertical_mismatch"));
  assert.equal(warned.includes("unknown_ratio"), false);

  // A tall photo in a feed-only ad set, the other way round.
  const tall = { ...BASE, width: 1080, height: 1920 };
  assert.ok(kinds(tall, feedOnlyPlacements()).includes("square_in_feed"));
});

test("a measured shape that SUITS the placements warns about nothing", () => {
  assert.deepEqual(kinds({ ...BASE, width: 1080, height: 1920 }, verticalPlacements()), []);
  assert.deepEqual(kinds({ ...BASE, width: 1080, height: 1080 }, feedOnlyPlacements()), []);
  // 4:5 is portrait-ish but still above the vertical threshold, so it is a feed
  // shape rather than a Stories one.
  assert.deepEqual(kinds({ ...BASE, width: 1080, height: 1350 }, feedOnlyPlacements()), []);
});

test("THE MESSAGE STATES THE REAL PIXELS, not a ratio the image does not have", () => {
  // 3:2 is not one of the handful of ratios this app models. Rounding it to the
  // nearest would put a shape on screen the photograph does not have.
  const verdict = checkAdMedia({ ...BASE, width: 1200, height: 800 }, verticalPlacements());
  const mismatch = verdict.warnings.find((warning) => warning.kind === "vertical_mismatch");
  assert.ok(mismatch);
  assert.match(mismatch.message, /1200 × 800/);
  assert.doesNotMatch(mismatch.message, /3:2|1:1|4:5/);
});

// ── the measurement wins over the asked-for ratio ───────────────────────────

test("A MEASUREMENT BEATS THE RATIO THAT WAS ASKED FOR", () => {
  // The generator was asked for a square and returned a tall image. The file is
  // the authority on what it actually is.
  const disagreeing = { ...BASE, aspectRatio: "1:1", width: 1080, height: 1920 };
  const warned = kinds(disagreeing, feedOnlyPlacements());
  assert.ok(warned.includes("square_in_feed"), "the pixels decide, not the request");

  const verdict = checkAdMedia(disagreeing, feedOnlyPlacements());
  assert.match(
    verdict.warnings.find((warning) => warning.kind === "square_in_feed")!.message,
    /1080 × 1920/,
  );
});

test("a generated image with no measurement still uses the ratio it was asked for", () => {
  // The fallback, and the reason nothing about generated images changed.
  const generated = { ...BASE, aspectRatio: "9:16" };
  assert.ok(kinds(generated, feedOnlyPlacements()).includes("square_in_feed"));
  assert.equal(kinds(generated, feedOnlyPlacements()).includes("unknown_ratio"), false);
  assert.deepEqual(kinds({ ...generated, aspectRatio: "1:1" }, feedOnlyPlacements()), []);
});

// ── the fallback, which is the half that must not regress ───────────────────

test("AN UNREADABLE OR HALF-STORED MEASUREMENT FALLS BACK TO `unknown_ratio`", () => {
  const unusable: Partial<AdMediaInput>[] = [
    { width: null, height: null },
    { width: 1080, height: null }, // only one of the pair
    { width: null, height: 1080 },
    { width: 0, height: 0 },
    { width: -100, height: 200 },
    { width: Number.NaN, height: 100 },
    { width: Number.POSITIVE_INFINITY, height: 100 },
  ];
  for (const over of unusable) {
    const warned = kinds({ ...BASE, ...over }, verticalPlacements());
    assert.ok(warned.includes("unknown_ratio"), JSON.stringify(over));
    // And no shape-based claim is made from a broken measurement.
    assert.equal(warned.includes("vertical_mismatch"), false, JSON.stringify(over));
    assert.equal(warned.includes("square_in_feed"), false, JSON.stringify(over));
  }
});

test("an unusable measurement still falls back to the ASKED-FOR ratio when there is one", () => {
  const half = { ...BASE, aspectRatio: "9:16", width: 1080, height: null };
  const warned = kinds(half, feedOnlyPlacements());
  assert.ok(warned.includes("square_in_feed"), "the request is the fallback, not nothing");
  assert.equal(warned.includes("unknown_ratio"), false);
});

test("an unmodelled asked-for ratio with no measurement is unknown, never guessed", () => {
  assert.ok(kinds({ ...BASE, aspectRatio: "7:3" }, feedOnlyPlacements()).includes("unknown_ratio"));
});

// ── nothing about the other findings moved ──────────────────────────────────

test("AN IMAGE THAT WILL NOT BE SENT IS NOT NAGGED ABOUT ITS SHAPE, measured or not", () => {
  // Unchanged from 6g: it is not being sent, so its shape is not yet the
  // merchant's problem, and two warnings about one image is how people stop
  // reading them.
  const notUploaded = { ...BASE, metaImageHash: null, status: "ready", width: 1600, height: 900 };
  const warned = kinds(notUploaded, verticalPlacements());
  assert.ok(warned.includes("not_uploaded"));
  assert.equal(warned.includes("vertical_mismatch"), false);
  assert.equal(warned.includes("unknown_ratio"), false);
});

test("no image at all is still the no-image warning, and nothing about shapes", () => {
  const verdict = checkAdMedia(null, verticalPlacements());
  assert.deepEqual(
    verdict.warnings.map((warning) => warning.kind),
    ["no_image"],
  );
  assert.equal(verdict.willSendImage, false);
});

test("type and size findings are unaffected by a measurement", () => {
  const warned = kinds(
    { ...BASE, width: 1080, height: 1080, contentType: "image/gif", byteSize: 100 },
    feedOnlyPlacements(),
  );
  assert.ok(warned.includes("unsupported_type"));
  assert.ok(warned.includes("suspicious_size"));
});

test("EVERY FINDING IS STILL ADVISORY — a shape never blocks a launch", () => {
  // D61 unchanged: this project has never made a live Meta ad call, so "Meta
  // will refuse this" is a claim it has not earned.
  const verdict = checkAdMedia({ ...BASE, width: 1600, height: 900 }, verticalPlacements());
  assert.ok(verdict.warnings.length > 0);
  assert.equal(verdict.willSendImage, true);
  assert.equal("problems" in verdict, false);
});
