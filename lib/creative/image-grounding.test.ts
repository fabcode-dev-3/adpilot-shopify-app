import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { buildImagePrompt, IMAGE_NO_TEXT_LEAD, type CreativeBriefInput } from "./brief";
import {
  IMAGE_MODEL,
  IMAGE_EDIT_MODEL,
  KONTEXT_ASPECT_RATIOS,
  kontextAspectRatioFor,
  isConditionableImageUrl,
} from "../images/replicate";
import { aspectRatioForPlacement } from "./placements";

// ─────────────────────────────────────────────────────────────────────────────
// THE AD IMAGE IS GROUNDED IN THE CARD'S OWN PRODUCT.
//
// What was wrong: every generation went to `flux-schnell` with a text prompt
// and no product photograph, so the model DREW a product from a description of
// one. The result was a plausible picture of something the shop does not sell,
// which for an ad is a misrepresentation rather than a style miss.
//
// The reference (`adpilot/lib/images/generate.ts`) picks its model on exactly
// one rule — is there a product photo — and sends `flux-kontext-pro` with
// `input_image` when there is. These pin that rule, the grounding that goes
// with it, and the fidelity instruction the reference records as the reason its
// own artwork survives the round trip.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const PHOTO = "https://cdn.shopify.com/s/files/1/0/buddha-in-meditation.jpg";

function imageBrief(overrides: Partial<CreativeBriefInput> = {}): CreativeBriefInput {
  return {
    workspaceId: "11111111-2222-4333-8444-555555555555",
    businessName: "The FabCode",
    landingPageUrl: "https://shopifyexpert.thefabcode.com/",
    subject: "Buddha in Meditation",
    facts: {
      product: [
        "Buddha in Meditation is a product this shop sells.",
        "Buddha in Meditation: a luminous Buddha rests beneath an ancient tree.",
        "This shop sells hand-finished canvas art prints.",
      ],
      policy: [],
    },
    concept: null,
    style: null,
    callToAction: "SHOP_NOW",
    placement: "feed_square",
    variantCount: 3,
    productImageUrl: PHOTO,
    adCopy: {
      primaryText: "Hand-finished canvas art for a calmer room.",
      headline: "Buddha in Meditation",
    },
    ...overrides,
  };
}

// ── 1. the prompt carries product + niche + direction + ad copy + ratio ────

test("THE PROMPT NAMES THE EXACT PRODUCT AND ITS OWN FACTS", () => {
  const prompt = buildImagePrompt(imageBrief());
  assert.match(prompt, /SUBJECT: Buddha in Meditation/);
  for (const fact of imageBrief().facts.product) {
    assert.ok(prompt.includes(fact), `missing fact: ${fact}`);
  }
  assert.match(prompt, /WHAT IS BEING ADVERTISED:/);
});

test("THE PROMPT CARRIES THE STORE'S OWN NICHE GROUNDING", () => {
  // The route merges the product's facts with the shop's (`storeGrounding`),
  // so a niche fact reaches the picture the same way it reaches the copy.
  const prompt = buildImagePrompt(imageBrief());
  assert.ok(prompt.includes("This shop sells hand-finished canvas art prints."));
});

test("THE PROMPT CARRIES THE AD'S CURRENT PRIMARY TEXT AND HEADLINE, as MOOD only", () => {
  const prompt = buildImagePrompt(imageBrief());
  assert.match(prompt, /MOOD TO MATCH/);
  assert.ok(prompt.includes("Buddha in Meditation"));
  assert.ok(prompt.includes("Hand-finished canvas art for a calmer room."));
  // NOT presented as a caption to draw. A labelled, quoted headline is what a
  // real generation rendered into the pixels in garbled letterforms.
  assert.doesNotMatch(prompt, /THE AD'S HEADLINE:/);
  assert.match(prompt, /never inside it — do not render, spell, letter or allude to them/);
});

test("THE NO-TEXT RULE LEADS THE PROMPT — position is the fix", () => {
  // The reference's own lesson, restated: a trailing negation gets dropped, so
  // the instruction goes first and describes a clean surface rather than an
  // absence. A regression would move it back down, not delete it.
  const prompt = buildImagePrompt(imageBrief());
  assert.ok(prompt.startsWith(IMAGE_NO_TEXT_LEAD), `prompt starts: ${prompt.slice(0, 60)}`);
  assert.ok(
    prompt.indexOf(IMAGE_NO_TEXT_LEAD) < prompt.indexOf("MOOD TO MATCH"),
    "the no-text rule must precede the copy it is protecting against",
  );
  assert.match(prompt, /every surface that could carry writing is blank/);
});

test("THE PROMPT ASKS FOR THE REQUESTED META RATIO, and forbids letterboxing", () => {
  for (const [placement, ratio] of [
    ["feed_square", "1:1"],
    ["feed_portrait", "3:4"],
    ["story", "9:16"],
  ] as const) {
    const prompt = buildImagePrompt(imageBrief({ placement }));
    assert.equal(aspectRatioForPlacement(placement), ratio);
    assert.ok(prompt.includes(`${ratio} aspect ratio`), `${placement} did not ask for ${ratio}`);
    assert.match(prompt, /do not letterbox, pad or add borders/);
  }
});

// ── 2. creative direction: concept, else angle, else product-led default ───

test("A CHOSEN CONCEPT IS THE DIRECTION", () => {
  const prompt = buildImagePrompt(imageBrief({ concept: "gift", style: null }));
  assert.match(prompt, /CREATIVE ANGLE/);
  assert.doesNotMatch(prompt, /None was chosen/);
});

test("A CHOSEN COPY ANGLE IS THE DIRECTION when there is no concept", () => {
  const prompt = buildImagePrompt(imageBrief({ concept: null, style: "premium" }));
  assert.match(prompt, /TONE: /);
  assert.doesNotMatch(prompt, /None was chosen/);
});

test("WITH NEITHER, THE DEFAULT IS PRODUCT-LED — and invents no occasion", () => {
  const prompt = buildImagePrompt(imageBrief({ concept: null, style: null }));
  assert.match(prompt, /None was chosen, so lead with the product itself/);
  assert.match(prompt, /Invent no occasion, season or offer/);
});

// ── 3. the product photo conditions the render ────────────────────────────

test("WITH A PRODUCT PHOTO THE PROMPT RE-STAGES IT AND DEMANDS FIDELITY", () => {
  const prompt = buildImagePrompt(imageBrief());
  assert.match(prompt, /Re-stage the supplied product photograph/);
  // The reference's rule, stated POSITIVELY — see its creative-prompt.ts.
  assert.match(prompt, /Reproduce the supplied product EXACTLY as it is/);
  assert.match(prompt, /do not redesign, restyle,\s+recolour, simplify or substitute it/);
  assert.match(prompt, /Only the surroundings, the lighting and the camera angle may change/);
});

test("WITHOUT ONE, THE FIDELITY RULE IS OMITTED — it would be about nothing", () => {
  // The reference makes the same distinction (`withCanvasRulesTextOnly`): with
  // no supplied photograph, "reproduce the supplied product" instructs nothing.
  const prompt = buildImagePrompt(imageBrief({ productImageUrl: null }));
  assert.doesNotMatch(prompt, /Reproduce the supplied product EXACTLY/);
  assert.doesNotMatch(prompt, /Re-stage the supplied product photograph/);
  // Everything else still holds.
  assert.match(prompt, /SUBJECT: Buddha in Meditation/);
  assert.match(prompt, /NO text, words, letters/);
});

// ── 4. the provider split is the reference's ──────────────────────────────

test("THE PRODUCT PHOTO CHOOSES THE MODEL — kontext with one, schnell without", () => {
  const transport = source("lib/images/replicate.ts");
  assert.equal(IMAGE_EDIT_MODEL, "black-forest-labs/flux-kontext-pro");
  assert.equal(IMAGE_MODEL, "black-forest-labs/flux-schnell");

  assert.match(transport, /const model = conditioning \? IMAGE_EDIT_MODEL : IMAGE_MODEL/);
  // The photograph is sent as Kontext's own conditioning field.
  assert.match(transport, /input_image: conditioning/);
  // …and only on that path.
  const textOnly = transport.slice(transport.indexOf("output_format: \"jpg\""));
  assert.doesNotMatch(textOnly.slice(0, 200), /input_image/);
});

test("ONLY AN HTTPS URL MAY CONDITION A RENDER — never one of our own asset paths", () => {
  assert.equal(isConditionableImageUrl(PHOTO), true);
  for (const bad of [
    null,
    undefined,
    "",
    "   ",
    "/api/workspaces/w/creative-assets/a/content",
    "http://cdn.example.com/a.jpg",
    "not a url",
  ]) {
    assert.equal(isConditionableImageUrl(bad), false, `accepted ${String(bad)}`);
  }
});

test("EVERY AD-IMAGE RATIO IS ONE KONTEXT ACCEPTS, so nothing is silently remapped", () => {
  for (const placement of ["feed_square", "feed_portrait", "story"] as const) {
    const ratio = aspectRatioForPlacement(placement);
    assert.ok(KONTEXT_ASPECT_RATIOS.includes(ratio), `${ratio} is not supported by Kontext`);
    assert.equal(kontextAspectRatioFor(ratio), ratio);
  }
  // A ratio outside the set falls back to the nearest rather than being sent.
  assert.equal(kontextAspectRatioFor("2:3"), "3:4");
});

// ── 5. the route grounds each card in its OWN product ─────────────────────

test("THE ROUTE CONDITIONS ON THE CARD'S CHOSEN PHOTO, then the product's first", () => {
  const route = source(
    "app/api/meta-pipelines/[metaPipelineId]/ad-images/generate/route.ts", // Phase 8: re-pointed (S3)
  );
  // The card's own stored choice wins — the same precedence the screen shows.
  assert.match(route, /cards\.find\(\(card\) => card\.shopifyProductRef === productRef\)/);
  assert.match(route, /isConditionableImageUrl\(cardImageUrl\)/);
  assert.match(route, /\(product\?\.images \?\? \[\]\)\.map\(\(image\) => image\.url\)\.find\(isConditionableImageUrl\)/);

  // Carousel isolation: the product row is fetched for THIS scope's ref.
  assert.match(route, /findShopifyProductForWorkspace\(workspace\._id, productRef\)/);
  // A card whose product is gone is refused rather than pictured generically.
  assert.match(route, /no longer in your synced catalogue/);
});

test("THE ROUTE SENDS THE PHOTO AND THE AD COPY TO THE JOB, and records the real model", () => {
  const route = source(
    "app/api/meta-pipelines/[metaPipelineId]/ad-images/generate/route.ts", // Phase 8: re-pointed (S3)
  );
  assert.match(route, /productImageUrl: productPhoto/);
  assert.match(route, /adCopy: \{ primaryText: ad\.primaryText, headline: ad\.headline \}/);
  assert.match(route, /productImageUrl: slotBrief\.productImageUrl \?\? null/);
  assert.match(route, /adCopy: slotBrief\.adCopy \?\? null/);
  // The stored provenance names the model that will actually run.
  assert.match(route, /model: productPhoto \? IMAGE_EDIT_MODEL : IMAGE_MODEL/);
});

test("THE GENERATOR HANDS THE PHOTO TO THE TRANSPORT", () => {
  const generator = source("lib/creative/asset-generation.ts");
  assert.match(generator, /productImageUrl: brief\.productImageUrl \?\? null/);
  // And the worker rebuilds both fields from the payload.
  const handler = source("lib/queue/handlers/creative-generate.ts");
  assert.match(handler, /productImageUrl: payload\.productImageUrl \?\? null/);
  assert.match(handler, /adCopy: payload\.adCopy \?\? null/);
});
