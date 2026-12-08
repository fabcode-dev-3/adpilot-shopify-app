import { test } from "node:test";
import assert from "node:assert/strict";

import {
  adCopyFingerprint,
  isReviewCurrent,
  reviewFreshness,
} from "./copy-fingerprint";

// ─────────────────────────────────────────────────────────────────────────────
// "IS THIS VERDICT STILL ABOUT THIS COPY?" **PURE.**
//
// The property that matters is not the digest's value — it is that the SAME
// copy fingerprints the same and DIFFERENT copy does not, for the specific
// definitions of same and different this app has chosen: order counts, case and
// whitespace do not.
// ─────────────────────────────────────────────────────────────────────────────

const H = ["Fast Shopify Builds", "Senior Developers Only"];
const D = ["We build Shopify stores that load fast."];

test("the same copy fingerprints the same, every time", () => {
  assert.equal(adCopyFingerprint(H, D), adCopyFingerprint([...H], [...D]));
});

test("CASE AND WHITESPACE ARE NOISE — a typo fix does not invalidate a review", () => {
  assert.equal(
    adCopyFingerprint(H, D),
    adCopyFingerprint(["fast   shopify builds", "  SENIOR DEVELOPERS ONLY  "], D),
  );
});

test("ORDER IS PART OF THE IDENTITY — Google assembles the ad in the order given", () => {
  assert.notEqual(adCopyFingerprint(H, D), adCopyFingerprint([H[1], H[0]], D));
});

test("changing, adding or removing a line changes the fingerprint", () => {
  const origin = adCopyFingerprint(H, D);
  assert.notEqual(origin, adCopyFingerprint(["Fast Shopify Build", H[1]], D));
  assert.notEqual(origin, adCopyFingerprint([...H, "One More"], D));
  assert.notEqual(origin, adCopyFingerprint([H[0]], D));
  assert.notEqual(origin, adCopyFingerprint(H, ["A different description."]));
});

test("a headline and a description holding the same text are NOT the same set", () => {
  // The fields are separated, so moving a line between them is a real change.
  assert.notEqual(adCopyFingerprint(["Same"], []), adCopyFingerprint([], ["Same"]));
});

test("lines cannot be smuggled across the separator", () => {
  // Two headlines are not one headline containing the joiner.
  assert.notEqual(adCopyFingerprint(["a", "b"], []), adCopyFingerprint(["ab"], []));
});

test("empty copy is a stable value rather than a crash", () => {
  assert.equal(adCopyFingerprint([], []), adCopyFingerprint([], []));
  assert.notEqual(adCopyFingerprint([], []), adCopyFingerprint(["x"], []));
});

test("the digest is unsigned hex and carries the normalised length", () => {
  const print = adCopyFingerprint(H, D);
  assert.match(print, /^[0-9a-f]+-\d+$/);
});

// ── the three states ────────────────────────────────────────────────────────

test("NO fingerprint is `unreviewed`, which is not a finding", () => {
  assert.equal(reviewFreshness({ headlines: H, descriptions: D }), "unreviewed");
  assert.equal(
    reviewFreshness({ headlines: H, descriptions: D, reviewFingerprint: null }),
    "unreviewed",
  );
  assert.equal(
    reviewFreshness({ headlines: H, descriptions: D, reviewFingerprint: "   " }),
    "unreviewed",
  );
  assert.equal(isReviewCurrent({ headlines: H, descriptions: D }), false);
});

test("a fingerprint matching the current text is `current`", () => {
  const copy = { headlines: H, descriptions: D, reviewFingerprint: adCopyFingerprint(H, D) };
  assert.equal(reviewFreshness(copy), "current");
  assert.equal(isReviewCurrent(copy), true);
});

test("AN EDIT SELF-INVALIDATES THE REVIEW — no field has to be cleared", () => {
  const reviewed = adCopyFingerprint(H, D);
  const edited = { headlines: ["Fast Shopify Builds!", H[1]], descriptions: D, reviewFingerprint: reviewed };

  assert.equal(reviewFreshness(edited), "stale");
  assert.equal(isReviewCurrent(edited), false);
});

test("`stale` and `unreviewed` are never collapsed into one another", () => {
  // Two different sentences on screen, and potentially two different decisions
  // at launch. A boolean would make "never checked" read as "checked and fine".
  const stale = { headlines: ["changed"], descriptions: D, reviewFingerprint: adCopyFingerprint(H, D) };
  const unreviewed = { headlines: H, descriptions: D };
  assert.equal(reviewFreshness(stale), "stale");
  assert.equal(reviewFreshness(unreviewed), "unreviewed");
  assert.notEqual(reviewFreshness(stale), reviewFreshness(unreviewed));
});
