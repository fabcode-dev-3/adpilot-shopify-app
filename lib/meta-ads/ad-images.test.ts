import { test } from "node:test";
import assert from "node:assert/strict";

import {
  AD_IMAGE_SLOTS,
  adImageProblems,
  adImageReadiness,
  isAdImagePlacement,
  resolveScopeImage,
  slotFor,
  type AdImageScope,
  type AdImageView,
} from "./ad-images";
import { META_PLACEMENTS } from "../creative/placements";

// ─────────────────────────────────────────────────────────────────────────────
// THE PICTURE EACH PRODUCT SHOWS. Pure, and the judgement the screen renders
// rather than makes.
//
// The property this file exists for above every other: **a product photo alone
// is enough to run the ad**. A shop that photographs its own products must not
// have to generate anything, which is what lets the checklist read 10 of 10 with
// nothing generated — and it is the behaviour the reference has.
// ─────────────────────────────────────────────────────────────────────────────

function scope(over: Partial<AdImageScope> = {}): AdImageScope {
  return {
    productRef: "row-1",
    productTitle: "Stoneware mug",
    productImages: [],
    chosenProductImage: null,
    images: [],
    ...over,
  };
}

function image(over: Partial<AdImageView> = {}): AdImageView {
  return {
    id: "img-1",
    source: "generated",
    approved: false,
    createdAt: "2026-09-23T10:00:00.000Z",
    ratios: [],
    ...over,
  };
}

function ready(placement: string, assetId = "asset-1") {
  return {
    placement: placement as AdImageView["ratios"][number]["placement"],
    assetId,
    status: "ready",
    contentPath: `/api/workspaces/ws/creative-assets/${assetId}/content`,
    failureCode: null,
  };
}

// ── the three shapes ─────────────────────────────────────────────────────────

test("THE SLOTS ARE THE PLACEMENTS THIS PROJECT ALREADY MODELS — 1:1, 4:5, 9:16", () => {
  assert.deepEqual(
    AD_IMAGE_SLOTS.map((slot) => slot.label),
    ["1:1", "4:5", "9:16"],
  );
  assert.deepEqual(
    AD_IMAGE_SLOTS.map((slot) => slot.sublabel),
    ["Feed", "Portrait Feed", "Stories • Reels"],
  );
  assert.deepEqual(
    AD_IMAGE_SLOTS.map((slot) => slot.size),
    ["1080×1080", "1080×1350", "1080×1920"],
  );

  // DERIVED, NEVER RE-LISTED. A second copy of the dimensions would be a second
  // answer about what shape Stories is.
  assert.equal(AD_IMAGE_SLOTS.length, META_PLACEMENTS.length);
  for (const placement of META_PLACEMENTS) {
    const slot = slotFor(placement.value);
    assert.ok(slot, placement.value);
    assert.equal(slot.size, `${placement.width}×${placement.height}`);
  }
});

test("a placement this app does not model is refused, never coerced", () => {
  assert.equal(isAdImagePlacement("feed_square"), true);
  assert.equal(isAdImagePlacement("banner"), false);
  assert.equal(isAdImagePlacement(""), false);
  assert.equal(isAdImagePlacement(null), false);
  assert.equal(slotFor("banner"), null);
});

// ── precedence ───────────────────────────────────────────────────────────────

test("AN APPROVED IMAGE WINS OVER THE PRODUCT PHOTO", () => {
  // Approving is the merchant saying "use this". A photo silently overriding it
  // would make the badge on screen a lie.
  const resolved = resolveScopeImage(
    scope({
      productImages: ["https://cdn.example.com/a.jpg"],
      chosenProductImage: "https://cdn.example.com/a.jpg",
      images: [image({ approved: true, ratios: [ready("feed_square")] })],
    }),
  );
  assert.deepEqual(resolved, { kind: "approved", imageId: "img-1", source: "generated" });
});

test("AN UNAPPROVED IMAGE DOES NOT WIN — a proposal is not a decision", () => {
  const resolved = resolveScopeImage(
    scope({
      productImages: ["https://cdn.example.com/a.jpg"],
      images: [image({ approved: false, ratios: [ready("feed_square")] })],
    }),
  );
  assert.deepEqual(resolved, { kind: "product_photo", url: "https://cdn.example.com/a.jpg" });
});

test("THE PRODUCT PHOTO ALONE IS ENOUGH — nothing has to be generated", () => {
  assert.deepEqual(
    resolveScopeImage(scope({ productImages: ["https://cdn.example.com/a.jpg"] })),
    { kind: "product_photo", url: "https://cdn.example.com/a.jpg" },
  );
});

test("an explicit photo choice beats the product's first one", () => {
  const resolved = resolveScopeImage(
    scope({
      productImages: ["https://cdn.example.com/a.jpg", "https://cdn.example.com/b.jpg"],
      chosenProductImage: "https://cdn.example.com/b.jpg",
    }),
  );
  assert.deepEqual(resolved, { kind: "product_photo", url: "https://cdn.example.com/b.jpg" });
});

test("A PRODUCT WITH NO PHOTOS AND NO IMAGE RESOLVES TO NOTHING, stated as nothing", () => {
  assert.deepEqual(resolveScopeImage(scope()), { kind: "none" });
});

test("an approved image with no ratios yet still wins — it is a decision, not a file", () => {
  // Whether its shapes are usable is `adImageProblems`'s question. Reporting
  // "no image" here would contradict the Approved badge beside it.
  const resolved = resolveScopeImage(scope({ images: [image({ approved: true })] }));
  assert.equal(resolved.kind, "approved");
});

// ── readiness ────────────────────────────────────────────────────────────────

/** A product photo the merchant CHOSE, copied in and approved — sendable. */
const chosenPhoto = () =>
  image({ source: "product_photo", approved: true, ratios: [ready("feed_square")] });

test("A CAROUSEL IS READY ONLY WHEN EVERY CARD HAS A SENDABLE PICTURE", () => {
  const scopes = [
    scope({ productRef: "a", productTitle: "Mug", productImages: ["https://c/a.jpg"], images: [chosenPhoto()] }),
    // SHOWN, NOT CHOSEN: the store's photo is on screen, but nothing was copied
    // in, so the launch has nothing to send. It is NOT ready — the root cause
    // of "Ready here, refused at launch".
    scope({ productRef: "b", productTitle: "Apron", productImages: ["https://c/b.jpg"] }),
    scope({ productRef: "c", productTitle: "Bowl" }),
  ];
  const readiness = adImageReadiness(scopes);
  assert.equal(readiness.ready, 1);
  assert.equal(readiness.total, 3);
  assert.equal(readiness.complete, false, "one blank card is one blank card in a live ad");
  // NAMED, NOT COUNTED — "one card has no picture" sends a merchant hunting.
  assert.deepEqual(readiness.missing, ["Apron", "Bowl"]);
});

test("every card covered reads as complete, generated or a CHOSEN product photo", () => {
  const readiness = adImageReadiness([
    scope({ productRef: "a", productImages: ["https://c/a.jpg"], images: [chosenPhoto()] }),
    scope({
      productRef: "b",
      images: [image({ approved: true, ratios: [ready("feed_square")] })],
    }),
  ]);
  assert.equal(readiness.ready, 2);
  assert.equal(readiness.complete, true);
  assert.deepEqual(readiness.missing, []);
});

test("A SINGLE-IMAGE AD IS ONE SCOPE, and its own image must be ready", () => {
  assert.equal(adImageReadiness([scope()]).complete, false);
  // Shown but not chosen is not ready; chosen (copied in) is.
  assert.equal(adImageReadiness([scope({ productImages: ["https://c/a.jpg"] })]).complete, false);
  assert.equal(
    adImageReadiness([scope({ productImages: ["https://c/a.jpg"], images: [chosenPhoto()] })]).complete,
    true,
  );
});

test("NO SCOPES IS NOT COMPLETE — the emptiest possible all-clear", () => {
  const readiness = adImageReadiness([]);
  assert.equal(readiness.total, 0);
  assert.equal(readiness.complete, false);
});

test("an ad with no product cards falls back to nothing, never to a photo it has not got", () => {
  // A service ad has no catalogue row to borrow a picture from, so its only
  // paths are generate and upload — and until then it is honestly not ready.
  const readiness = adImageReadiness([scope({ productRef: null, productTitle: null })]);
  assert.equal(readiness.complete, false);
  assert.deepEqual(readiness.missing, ["This ad"]);
});

// ── what is wrong with an approved set ───────────────────────────────────────

test("A MISSING SHAPE IS A WARNING THAT NAMES THE PLACEMENT, never a block", () => {
  // D61: this project has never made a live Meta ad call, so "Meta needs this"
  // is a claim it has not earned. It says what will not run, and blocks nothing.
  const problems = adImageProblems(
    image({ approved: true, ratios: [ready("feed_square")] }),
  );
  assert.equal(problems.length, 2);
  assert.match(problems.join("\n"), /4:5/);
  assert.match(problems.join("\n"), /Stories • Reels/);
});

test("a complete set has nothing to say", () => {
  const problems = adImageProblems(
    image({
      approved: true,
      ratios: [ready("feed_square", "a"), ready("feed_portrait", "b"), ready("story", "c")],
    }),
  );
  assert.deepEqual(problems, []);
});

test("A FAILED SHAPE SAYS SO, and says what to do", () => {
  const problems = adImageProblems(
    image({
      ratios: [
        ready("feed_square", "a"),
        ready("feed_portrait", "b"),
        { ...ready("story", "c"), status: "failed", contentPath: null, failureCode: "generation_failed" },
      ],
    }),
  );
  assert.equal(problems.length, 1);
  assert.match(problems[0], /9:16/);
  assert.match(problems[0], /Redo it, or upload one/);
});

test("a set where nothing has been made yet says that once, not three times", () => {
  const problems = adImageProblems(image({ ratios: [] }));
  assert.deepEqual(problems, ["None of this image's shapes have been made yet."]);
});
