import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  LOCAL_IMAGE_SPECS,
  LOCAL_RATIO_TOLERANCE,
  buildLocalImagePrompt,
  localImageProblem,
  sourceAllowedFor,
} from "./local-campaign";
import { CROP_MAX_EDGE, clampFrame, frameTooSmall, initialFrame, outputSize, scaledFrame } from "./local-crop";
import { storeLocalImage } from "./local-images";
import { nextStepFor } from "./next-step";

const source = (rel: string) => readFileSync(rel, "utf8");
const ROUTES = "app/api/pipelines/[pipelineId]/images"; // Phase 7: re-pointed (S3)

/** A minimal PNG: signature + an IHDR chunk carrying width and height. */
function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // "IHDR"
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

// ── the crop frame ──────────────────────────────────────────────────────────

test("the first frame is the LARGEST of the role's exact ratio, centred", () => {
  const frame = initialFrame(4000, 3000, "landscape");
  assert.equal(frame.width, 4000);
  assert.ok(Math.abs(frame.width / frame.height - 1.91) < 1e-9);
  assert.ok(Math.abs(frame.y - (3000 - frame.height) / 2) < 1e-9);

  const square = initialFrame(4000, 3000, "square");
  assert.equal(square.width, 3000);
  assert.equal(square.height, 3000);
  assert.equal(square.x, 500);
});

test("the frame never leaves the image, and resizing keeps the ratio", () => {
  assert.deepEqual(clampFrame(1000, 800, { x: -50, y: 900, width: 400, height: 400 }), {
    x: 0,
    y: 400,
    width: 400,
    height: 400,
  });
  const smaller = scaledFrame(4000, 3000, "landscape", initialFrame(4000, 3000, "landscape"), 0.5);
  assert.ok(Math.abs(smaller.width / smaller.height - 1.91) < 1e-9);
  assert.ok(smaller.x >= 0 && smaller.y >= 0);
});

test("the exported size is exact to Google's ratio, never upscaled, and capped", () => {
  for (const role of ["landscape", "square", "logo"] as const) {
    const size = outputSize(initialFrame(6000, 5000, role), role);
    assert.ok(size.width <= CROP_MAX_EDGE && size.height <= CROP_MAX_EDGE);
    assert.equal(
      localImageProblem(role, { ...size, byteSize: 1000, contentType: "image/jpeg" }),
      null,
      `${role} export must pass the server check`,
    );
    assert.ok(Math.abs(size.width / size.height - LOCAL_IMAGE_SPECS[role].ratio) / LOCAL_IMAGE_SPECS[role].ratio <= LOCAL_RATIO_TOLERANCE);
  }
  const small = outputSize({ x: 0, y: 0, width: 700, height: 700 }, "square");
  assert.deepEqual(small, { width: 700, height: 700 }, "no upscaling");
});

test("a frame too small for Google is refused in the cropper, not after the upload", () => {
  assert.equal(frameTooSmall({ x: 0, y: 0, width: 300, height: 300 }, "square"), null);
  assert.match(frameTooSmall({ x: 0, y: 0, width: 200, height: 200 }, "square") ?? "", /at least 300×300/);
  assert.ok(frameTooSmall({ x: 0, y: 0, width: 500, height: 262 }, "landscape"));
});

// ── sources and the AI prompt ───────────────────────────────────────────────

test("the logo is upload-only; landscape and square take every source", () => {
  assert.equal(sourceAllowedFor("logo", "upload"), true);
  assert.equal(sourceAllowedFor("logo", "generated"), false);
  assert.equal(sourceAllowedFor("logo", "product_photo"), false);
  for (const role of ["landscape", "square"] as const) {
    for (const from of ["upload", "generated", "product_photo"] as const) assert.equal(sourceAllowedFor(role, from), true);
  }
});

test("the AI prompt LEADS with no text, uses the merchant's niche, and invents no offer", () => {
  const prompt = buildLocalImagePrompt({ businessName: "Crumb Bakery", niche: "artisan bakery", role: "landscape" });
  assert.match(prompt.split("\n")[0], /NO text/);
  assert.match(prompt, /artisan bakery/);
  assert.match(prompt, /must NOT appear in the image/);
  assert.match(prompt, /no invented prices, offers, discounts or awards/);
});

// ── the server's refusals that happen before anything is stored ─────────────

const base = {
  workspaceId: "ws",
  pipelineId: "p",
  campaignType: "local",
  sourceImageUrl: null,
  userId: "u",
} as const;

test("storeLocalImage refuses an AI or product logo, a non-JPEG/PNG, and a wrong shape — before storage", async () => {
  const logoAi = await storeLocalImage({ ...base, role: "logo", source: "generated", bytes: png(512, 512), contentType: "image/png" });
  assert.equal(logoAi.ok, false);

  const gif = await storeLocalImage({ ...base, role: "square", source: "upload", bytes: png(512, 512), contentType: "image/gif" });
  assert.equal(gif.ok, false);

  // The REAL size comes from the bytes: a square upload that is 1200×628 is refused.
  const wrongShape = await storeLocalImage({ ...base, role: "square", source: "upload", bytes: png(1200, 628), contentType: "image/png" });
  assert.equal(wrongShape.ok, false);
  if (!wrongShape.ok) assert.match(wrongShape.message, /not 1:1/);

  const unreadable = await storeLocalImage({ ...base, role: "square", source: "upload", bytes: new Uint8Array(10), contentType: "image/png" });
  assert.equal(unreadable.ok, false);
});

test("storeLocalImage validates and checks ownership BEFORE it stores, and stores bytes BEFORE the row", () => {
  const text = source("lib/google-ads/local-images.ts");
  const fn = text.slice(text.indexOf("export async function storeLocalImage"), text.indexOf("export async function isWorkspaceProductPhoto"));
  const shape = fn.indexOf("localImageProblem(");
  const owned = fn.indexOf("isWorkspaceProductPhoto(");
  const put = fn.indexOf("putCreativeAsset(");
  const row = fn.indexOf("recordGoogleImage(");
  assert.ok(shape > 0 && owned > shape && put > owned && row > put);
  assert.match(fn, /readImageDimensions\(input\.bytes\)/, "the size is read from the bytes, never the client");
});

// ── the routes ──────────────────────────────────────────────────────────────

test("every image route authorizes FIRST, and every change refuses a launched campaign", () => {
  const files = [
    `${ROUTES}/route.ts`,
    `${ROUTES}/[imageId]/route.ts`,
    `${ROUTES}/[imageId]/content/route.ts`,
    `${ROUTES}/generate/route.ts`,
    `${ROUTES}/product-photo/route.ts`,
    `${ROUTES}/crop/route.ts`, // Phase 7: NEW server-side crop (option A) — same guard, first
  ];
  for (const file of files) {
    const text = source(file);
    for (const handler of text.split(/export async function /).slice(1)) {
      const first = handler.indexOf("authorizeLocalImages(");
      assert.ok(first > 0, `${file}: a handler must authorize`);
      const before = handler.slice(0, first + "authorizeLocalImages(".length);
      assert.ok(!/await (?!ctx\.params|authorizeLocalImages)/.test(before), `${file}: nothing awaited before authorization`);
    }
  }
  for (const file of [`${ROUTES}/route.ts`, `${ROUTES}/[imageId]/route.ts`, `${ROUTES}/generate/route.ts`, `${ROUTES}/crop/route.ts`]) {
    assert.match(source(file), /mutate: true/);
  }
  const guard = source("lib/google-ads/local-images-auth.ts");
  // Phase 7: the guard authorizes through `requireWorkspace(request)` — the verified session, then
  // `assertWorkspaceAccess` inside it (S3) — the same single helper chain.
  assert.match(guard, /requireWorkspace\(request\)/);
  // Only campaign types that take images (Local store visits, YouTube) pass.
  assert.match(guard, /imageRolesFor\(pipeline\.campaignType\)\.length === 0/);
  assert.match(guard, /launch_pending/);
});

test("the content route reads the key from this workspace's row, never from the request", () => {
  const text = source(`${ROUTES}/[imageId]/content/route.ts`);
  assert.match(text, /findGoogleImage\(auth\.workspaceId, pipelineId, imageId\)/);
  assert.match(text, /readCreativeAsset\(row\.storageKey\)/);
  assert.match(text, /nosniff/);
});

test("a Shopify photo is fetched only if it EXACTLY matches this workspace's product images", () => {
  const text = source("lib/google-ads/local-images.ts");
  const fn = text.slice(text.indexOf("export async function fetchProductPhotoForCrop"), text.indexOf("export async function generateLocalImageForCrop"));
  assert.ok(fn.indexOf("isWorkspaceProductPhoto(") < fn.indexOf("importImageFromUrl("));
  assert.match(text, /image\.url === url/);
});

test("the AI route refuses a logo and stores nothing", () => {
  const text = source(`${ROUTES}/generate/route.ts`);
  assert.match(text, /body\?\.role !== "landscape" && body\?\.role !== "square"/);
  assert.doesNotMatch(text, /recordGoogleImage|putCreativeAsset|storeLocalImage/);
});

// ── the flow ────────────────────────────────────────────────────────────────

test("after its text, a Local store visits campaign's next step is its images", () => {
  const input = {
    workspaceId: "w",
    pipelineId: "p",
    campaignType: "local",
    feedLabel: null,
    keywordsAdded: 0,
    keywordsSelected: 0,
    groupBased: false,
    groupsTotal: 0,
    groupsWithCopy: 0,
    campaignCopySendable: true,
    stage: "copy_ready",
    launched: false,
  };
  const step = nextStepFor({ ...input, imagesComplete: false });
  assert.equal(step?.id, "add_images");
  assert.equal(step?.href, "/app/pipelines/p/images");
  assert.equal(nextStepFor({ ...input, imagesComplete: true })?.id, "launch");
});

test("an image blocker in the review opens the Images step", () => {
  // The modal is .tsx (the runner cannot load it), so its mapping is scanned.
  const modal = source("components/campaigns/LaunchReviewModal.tsx");
  assert.match(modal, /case "images":[\s\S]{0,120}\/images`/);
  const readiness = source("lib/google-ads/launch-readiness.ts");
  assert.match(readiness, /area: problem\.field === "images" \? "images" : "copy"/);
});
