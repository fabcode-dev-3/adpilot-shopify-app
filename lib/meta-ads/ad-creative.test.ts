import { test } from "node:test";
import assert from "node:assert/strict";

import {
  charLength,
  collapseWhitespace,
  validateCreative,
  isSendableCreative,
  describeCreativeProblem,
  buildObjectStorySpec,
  MISSING_IMAGE_WARNING,
  RECOMMENDED_PRIMARY_TEXT_CHARS,
  RECOMMENDED_HEADLINE_CHARS,
  RECOMMENDED_DESCRIPTION_CHARS,
  MAX_PRIMARY_TEXT_CHARS,
  MAX_HEADLINE_CHARS,
  type CreativeInput,
} from "./ad-creative";

// ─────────────────────────────────────────────────────────────────────────────
// META AD CREATIVE TEXT.
//
// The property this file exists to protect is the DISTINCTION between a
// problem and a warning. Meta's published lengths are rendering guidance, not
// API validation — so refusing at 40 characters would refuse copy Meta would
// have accepted, and silently truncating would let a merchant discover the clip
// in a live ad. Warnings say what a feed will hide; problems block a launch.
// ─────────────────────────────────────────────────────────────────────────────

const OK: CreativeInput = {
  primaryText: "Handmade wall art, framed and ready to hang.",
  headline: "Framed wall art",
  description: "Free delivery",
  callToAction: "SHOP_NOW",
  linkUrl: "https://example.com/wall-art",
  // Step 6d: an attached image. Its ABSENCE is a warning (see the tests at the
  // end of this file), so the baseline fixture carries one and every
  // "no warnings" assertion below stays about the copy itself.
  imageHash: "abc123hash",
};

test("code POINTS, not UTF-16 units — the rsa.ts reasoning, applied here", () => {
  // An emoji is one character to a person and to Meta; `"".length` says 2.
  assert.equal(charLength("🙂"), 1);
  assert.equal("🙂".length, 2);
  // Devanagari: five code points, and counting UTF-16 units mis-measures it.
  assert.equal(charLength("नमस्ते"), 6);
});

test("whitespace is collapsed before anything is measured", () => {
  assert.equal(collapseWhitespace("  a\n\n b\t c  "), "a b c");
  // So a merchant's stray newlines never count against a length.
  assert.equal(charLength(collapseWhitespace("hello\n\n\nworld")), 11);
});

test("a good creative has no problems and no warnings", () => {
  const check = validateCreative(OK);
  assert.deepEqual(check.problems, []);
  assert.deepEqual(check.warnings, []);
  assert.equal(isSendableCreative(OK), true);
});

test("A BLANK FIELD IS A PROBLEM — a blank headline is a broken ad", () => {
  for (const field of ["primaryText", "headline", "description"] as const) {
    const check = validateCreative({ ...OK, [field]: "   \n  " });
    assert.deepEqual(check.problems, [{ kind: "empty", field }]);
    assert.equal(isSendableCreative({ ...OK, [field]: "" }), false);
  }
});

test("EVERY PROBLEM IS REPORTED AT ONCE, not just the first", () => {
  // A merchant fixing copy should see everything in one pass.
  const check = validateCreative({
    ...OK,
    primaryText: "",
    headline: "",
    description: "",
    linkUrl: "",
    callToAction: "NOT_A_CTA" as never,
  });
  assert.equal(check.problems.length, 5);
  assert.deepEqual(
    check.problems.map((p) => p.kind).sort(),
    ["bad_cta", "empty", "empty", "empty", "missing_link"],
  );
});

test("EXCEEDING META'S PUBLISHED LENGTH IS A WARNING, NEVER A REFUSAL", () => {
  const long = "x".repeat(RECOMMENDED_HEADLINE_CHARS + 5);
  const check = validateCreative({ ...OK, headline: long });
  assert.deepEqual(check.problems, [], "a long headline must not block a launch");
  assert.equal(check.warnings.length, 1);
  assert.equal(check.warnings[0].field, "headline");
  assert.equal(check.warnings[0].recommended, RECOMMENDED_HEADLINE_CHARS);
  assert.equal(isSendableCreative({ ...OK, headline: long }), true);
});

test("the warning says it is about RENDERING and that the ad still launches", () => {
  const check = validateCreative({
    ...OK,
    primaryText: "y".repeat(RECOMMENDED_PRIMARY_TEXT_CHARS + 1),
  });
  const message = check.warnings[0]?.message ?? "";
  assert.match(message, /truncating it in the feed/);
  assert.match(message, /will still launch/);
});

test("exactly AT the recommended length warns about nothing", () => {
  for (const [field, recommended] of [
    ["primaryText", RECOMMENDED_PRIMARY_TEXT_CHARS],
    ["headline", RECOMMENDED_HEADLINE_CHARS],
    ["description", RECOMMENDED_DESCRIPTION_CHARS],
  ] as const) {
    const check = validateCreative({ ...OK, [field]: "z".repeat(recommended) });
    assert.deepEqual(check.warnings, [], `${field} at exactly ${recommended} must not warn`);
  }
});

test("the SANITY ceiling is a problem, and it is far above Meta's guidance", () => {
  // The point past which an input is a caller bug rather than long copy.
  const check = validateCreative({ ...OK, headline: "h".repeat(MAX_HEADLINE_CHARS + 1) });
  assert.equal(check.problems.length, 1);
  assert.deepEqual(check.problems[0], {
    kind: "too_long",
    field: "headline",
    length: MAX_HEADLINE_CHARS + 1,
    max: MAX_HEADLINE_CHARS,
  });
  // And it is generous enough that it never stands in for Meta's own figure.
  assert.ok(MAX_HEADLINE_CHARS > RECOMMENDED_HEADLINE_CHARS * 4);
  assert.ok(MAX_PRIMARY_TEXT_CHARS > RECOMMENDED_PRIMARY_TEXT_CHARS * 4);
});

test("a too-long field produces ONE verdict, not a problem and a warning", () => {
  // Reporting both would tell a merchant to shorten copy for rendering AND
  // that it is rejected — two answers to one question.
  const check = validateCreative({ ...OK, primaryText: "p".repeat(MAX_PRIMARY_TEXT_CHARS + 10) });
  assert.equal(check.problems.length, 1);
  assert.deepEqual(check.warnings, []);
});

test("A CTA OUTSIDE THE SHARED VOCABULARY IS REFUSED (D10)", () => {
  const check = validateCreative({ ...OK, callToAction: "MESSAGE_PAGE" as never });
  assert.deepEqual(check.problems, [{ kind: "bad_cta", value: "MESSAGE_PAGE" }]);
});

test("a missing link is its own problem — an ad with nowhere to go", () => {
  assert.deepEqual(validateCreative({ ...OK, linkUrl: "  " }).problems, [
    { kind: "missing_link" },
  ]);
});

test("every problem kind has a sentence a merchant can act on", () => {
  const described = [
    describeCreativeProblem({ kind: "empty", field: "headline" }),
    describeCreativeProblem({ kind: "too_long", field: "primaryText", length: 3_000, max: 2_000 }),
    describeCreativeProblem({ kind: "bad_cta", value: "NOPE" }),
    describeCreativeProblem({ kind: "missing_link" }),
  ];
  for (const sentence of described) {
    assert.ok(sentence.length > 10, `"${sentence}" is not a sentence`);
    assert.match(sentence, /\.$/, `"${sentence}" should read as a sentence`);
  }
  assert.match(described[0], /Headline is blank/);
  assert.match(described[1], /3000 characters/);
});

// ── the Graph shape ─────────────────────────────────────────────────────────

test("the object_story_spec is the single-image link-ad shape, whitespace collapsed", () => {
  const spec = buildObjectStorySpec({
    pageId: "1234567890",
    creative: { ...OK, primaryText: "Handmade   wall art.\n\nFramed." },
  });
  assert.deepEqual(spec, {
    page_id: "1234567890",
    link_data: {
      message: "Handmade wall art. Framed.",
      link: "https://example.com/wall-art",
      name: "Framed wall art",
      description: "Free delivery",
      call_to_action: { type: "SHOP_NOW" },
      // Step 6d. Present because the fixture has an attached image; the
      // key is OMITTED entirely when there is none (asserted below).
      image_hash: "abc123hash",
    },
  });
});

test("THE SPEC CARRIES NO PIXEL, NO PROMOTED OBJECT AND NO TRACKING", () => {
  // The objective gate refuses everything that would need one; a creative that
  // smuggled a tracking spec in would route around that gate.
  const spec = JSON.stringify(buildObjectStorySpec({ pageId: "1", creative: OK }));
  for (const forbidden of ["pixel", "promoted_object", "tracking_specs", "custom_event"]) {
    assert.doesNotMatch(spec, new RegExp(forbidden, "i"), `${forbidden} must not be sent`);
  }
});

test("the Page id is passed in, never read from a connection — this module is pure", () => {
  const a = buildObjectStorySpec({ pageId: "page-a", creative: OK });
  const b = buildObjectStorySpec({ pageId: "page-b", creative: OK });
  assert.equal(a.page_id, "page-a");
  assert.equal(b.page_id, "page-b");
});

// ── the attached image (Step 6d) ────────────────────────────────────────────

test("A MISSING IMAGE IS A WARNING, NEVER A REFUSAL", () => {
  // This project has made no live Meta ad call (V8), so "Meta requires an
  // image" is a claim it has not verified. Refusing would block a launch on our
  // guess about someone else's API; saying nothing would let a merchant find
  // out at the launch.
  for (const imageHash of [undefined, null, "", "   "]) {
    const check = validateCreative({ ...OK, imageHash });
    assert.deepEqual(check.problems, [], "a missing image must not block a launch");
    assert.equal(check.warnings.length, 1);
    assert.equal(check.warnings[0].field, "image");
    assert.equal(check.warnings[0].message, MISSING_IMAGE_WARNING);
    assert.equal(isSendableCreative({ ...OK, imageHash }), true);
  }
});

test("the missing-image warning ADMITS THE APP CANNOT CONFIRM IT", () => {
  assert.match(MISSING_IMAGE_WARNING, /cannot confirm/);
  assert.match(MISSING_IMAGE_WARNING, /will still be sent/i);
});

test("AN ATTACHED IMAGE REACHES THE STORY SPEC AS `image_hash`", () => {
  const spec = buildObjectStorySpec({ pageId: "1", creative: OK });
  const linkData = (spec as { link_data: Record<string, unknown> }).link_data;
  assert.equal(linkData.image_hash, "abc123hash");
});

test("NO IMAGE MEANS THE KEY IS OMITTED, not sent empty", () => {
  // Meta treats an empty `image_hash` as a value it must resolve, and a request
  // naming a nonexistent image fails differently — and less legibly — than one
  // naming none.
  for (const imageHash of [undefined, null, "", "  "]) {
    const spec = buildObjectStorySpec({ pageId: "1", creative: { ...OK, imageHash } });
    const linkData = (spec as { link_data: Record<string, unknown> }).link_data;
    assert.equal("image_hash" in linkData, false, `imageHash=${String(imageHash)}`);
  }
});

test("the image hash is trimmed, so a padded value cannot become a different id", () => {
  const spec = buildObjectStorySpec({
    pageId: "1",
    creative: { ...OK, imageHash: "  padded-hash  " },
  });
  const linkData = (spec as { link_data: Record<string, unknown> }).link_data;
  assert.equal(linkData.image_hash, "padded-hash");
});
