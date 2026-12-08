import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// RELATIVE, not `@/`: jiti does not resolve the alias for a VALUE import, and
// `npm test` runs under jiti — an aliased value import fails the whole file.
import { AD_IMAGE_SLOTS, resolveScopeImage } from "../../../lib/meta-ads/ad-images";
import type { AdImageScope } from "@/lib/meta-ads/ad-images";

// ─────────────────────────────────────────────────────────────────────────────
// THE AD IMAGES SCREEN'S CONFIRMATION STATES.
//
// The bug these pin: every upload shape rendered the same dashed dropzone
// whether or not a file was in it, so a merchant who had just uploaded a 1:1
// saw exactly what they saw before uploading. The upload had worked — the
// screen simply never said so.
//
// Source scans, because what is asserted is structural (which state each
// branch renders, and which source it reads from), and a real render of this
// client component would need a DOM and a server. The convention is the one
// `ad-format-ux.test.ts` and `meta-flow-ux.test.ts` already use here, and
// comments are stripped so a scan can never match a file explaining itself.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const UI = source("components/campaigns/adimages/AdImagesWorkspace.tsx");
const VIEW = source("lib/meta-ads/ad-image-view.ts");
const MODEL = source("lib/meta-ads/ad-images.ts");

/** The `UploadSlot` component body — the three-state renderer under test. */
const SLOT = UI.slice(UI.indexOf("function UploadSlot("), UI.indexOf("function ScopeThumb("));

/** The "Upload your own creative" card, up to the step's navigation. */
// Phase 8: Card `title=` → s-section `heading=`.
const UPLOAD_CARD = UI.slice(
  UI.indexOf('heading="Upload your own creative"'),
  UI.indexOf("Back to the ad"),
);

/** The product-photo card, up to the next card. */
// Phase 8: Card `title=` → s-section `heading=`.
const PHOTO_CARD = UI.slice(
  UI.indexOf("heading={`Photo for ${active.productTitle"),
  UI.indexOf('heading="Ad images"'),
);

// ── 1. an uploaded shape confirms itself ───────────────────────────────────

test("A FILLED SHAPE SHOWS ITS OWN FILE, its dimensions, `Uploaded`, and Replace", () => {
  assert.ok(SLOT.length > 0, "UploadSlot was not found");

  // The preview is THIS ratio's stored bytes, not a sibling's and not a slot
  // placeholder.
  assert.match(SLOT, /const filled = ratio\?\.contentPath != null/);
  assert.match(SLOT, /src=\{ratio!\.contentPath!\}/);
  assert.match(SLOT, /alt=\{`Your uploaded \$\{slot\.label\} creative`\}/);

  assert.match(SLOT, /<s-badge tone="success">Uploaded<\/s-badge>/); // Phase 8: Badge → s-badge
  assert.match(SLOT, /\{uploading \? "Replacing…" : "Replace"\}/);
});

test("THE DIMENSIONS SHOWN ARE MEASURED WHEN MEASURED, and labelled as the slot when not", () => {
  // Showing the shape's target size next to someone else's file would state a
  // dimension nobody measured.
  assert.match(SLOT, /typeof ratio\?\.width === "number" && typeof ratio\?\.height === "number"/);
  assert.match(SLOT, /\$\{ratio\.width\}×\$\{ratio\.height\}/);
  assert.match(SLOT, /measured \? measured : `\$\{slot\.size\} slot`/);

  // …and the field is genuinely carried through from the asset row rather
  // than invented in the component.
  assert.match(MODEL, /width\?: number \| null/);
  assert.match(MODEL, /height\?: number \| null/);
  assert.match(VIEW, /width: asset\?\.width \?\? null/);
  assert.match(VIEW, /height: asset\?\.height \?\? null/);
});

// ── 2. an empty shape says so, and never borrows a picture ─────────────────

test("AN EMPTY SHAPE SAYS `No image uploaded` AND OFFERS UPLOAD", () => {
  assert.match(SLOT, /"No image uploaded"/);
  assert.match(SLOT, /label="Upload"/); // Phase 8: hidden input + "Upload" text → an s-drop-zone labelled Upload
  assert.match(SLOT, /\{uploading \? "Uploading…" : "No image uploaded"\}/);
  assert.match(SLOT, /JPEG, PNG or WebP/);
});

test("AN UNFILLED SHAPE IS NEVER FAKED from a sibling, the generated image or the photo", () => {
  // The ONLY image source this component reads is the ratio it was handed.
  const previews = SLOT.match(/src=\{[^}]*\}/g) ?? [];
  assert.deepEqual(
    previews,
    ["src={ratio!.contentPath!}"],
    `UploadSlot renders an image from somewhere other than its own ratio: ${previews.join(", ")}`,
  );
  // And the empty branch renders no <img> at all.
  const empty = SLOT.slice(SLOT.indexOf("No image uploaded"));
  assert.doesNotMatch(empty, /<img|<s-image|<StoredImage/); // Phase 8: pictures are s-image / StoredImage
});

test("THE THREE SHAPES ARE INDEPENDENT — one slot per placement, keyed by placement", () => {
  assert.match(UI, /\{AD_IMAGE_SLOTS\.map\(\(slot\) => \(/);
  assert.match(UI, /<s-box key=\{slot\.placement\}>/); // Phase 8: li → s-box
  // Each slot is handed only the ratio whose placement matches it.
  assert.match(
    UI,
    /uploadTarget\?\.ratios\.find\(\(entry\) => entry\.placement === slot\.placement\)/,
  );
  // All three shapes really are modelled — not a hardcoded pair.
  assert.equal(AD_IMAGE_SLOTS.length, 3);
  assert.deepEqual(
    AD_IMAGE_SLOTS.map((slot) => slot.label),
    ["1:1", "4:5", "9:16"],
  );
});

// ── 3. manual uploads and product photos are never mixed ───────────────────

test("THE UPLOAD CARD READS ONLY THE UPLOADED CREATIVE", () => {
  // A generated image or a product photo appearing under "Uploaded" would make
  // that badge a claim about a file the merchant never uploaded.
  assert.match(UI, /const uploadTarget = active\?\.images\.find\(\(image\) => image\.source === "upload"\)/);
  assert.ok(UPLOAD_CARD.length > 0, "the upload card was not found");
  assert.doesNotMatch(UPLOAD_CARD, /productImages|chosenProductImage/);
  assert.doesNotMatch(UPLOAD_CARD, /"generated"/);
});

test("THE PRODUCT PHOTO CARD NAMES THE EXACT SHOPIFY TITLE AND ITS STATE", () => {
  assert.ok(PHOTO_CARD.length > 0, "the product photo card was not found");
  // Two states, and the difference is whether the launch can send it: chosen
  // (copied in, stored) versus merely shown from the store.
  assert.match(PHOTO_CARD, /Selected — stored and ready to send/);
  assert.match(PHOTO_CARD, /Not selected yet — choose a photo so it can be sent to Meta/);
  assert.match(PHOTO_CARD, /\{active\.productTitle \?\? "This ad"\}/);
});

test("A PRODUCT PHOTO IS NOT CALLED `in use` WHEN AN APPROVED IMAGE WINS", () => {
  // `resolveScopeImage`'s precedence, restated on screen rather than left for
  // a merchant to infer from a highlighted thumbnail.
  assert.match(PHOTO_CARD, /resolved\.kind === "product_photo"/);
  assert.match(PHOTO_CARD, /Not in use —/);
  assert.match(PHOTO_CARD, /your uploaded image is approved for this card/);
  assert.match(PHOTO_CARD, /a generated image is approved for this card/);

  // And that precedence is genuinely the server's, unchanged by this screen.
  const scope: AdImageScope = {
    productRef: "p1",
    productTitle: "Oak Chair",
    productImages: ["https://cdn.example.com/a.jpg"],
    chosenProductImage: "https://cdn.example.com/a.jpg",
    images: [
      {
        id: "img-1",
        source: "upload",
        approved: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        ratios: [],
      },
    ],
  };
  assert.deepEqual(resolveScopeImage(scope), {
    kind: "approved",
    imageId: "img-1",
    source: "upload",
  });
  assert.equal(resolveScopeImage({ ...scope, images: [] }).kind, "product_photo");
});

test("EVERY CARD'S STATE LINE NAMES ITS SOURCE, so three decisions do not look alike", () => {
  assert.match(UI, /Using your uploaded image/);
  assert.match(UI, /Using generated image/);
  assert.match(UI, /Using product photo/);
  assert.match(UI, /Needs an image/);
  // The old wording said only that an image existed.
  assert.doesNotMatch(UI, /Image approved/);
});

// ── 4. nothing about storage, routes or upload behaviour moved ─────────────

test("THE UPLOAD REQUEST IS UNCHANGED — same route, same fields", () => {
  assert.match(UI, /form\.append\("file", file\)/);
  assert.match(UI, /form\.append\("placement", placement\)/);
  assert.match(UI, /form\.append\("shopifyProductRef", scope\.productRef\)/);
  assert.match(UI, /form\.append\("adImageId", adImageId\)/);
  assert.match(UI, /`\$\{base\}\/upload`, \{ method: "POST", body: form \}/);
  // Replace is the SAME call — re-uploading a placement overwrites that ratio.
  assert.equal((UI.match(/\$\{base\}\/upload/g) ?? []).length, 1);
});

test("REMOVE IS HONEST ABOUT ITS SCOPE — the route deletes the whole creative", () => {
  // There is no per-ratio delete endpoint, so a per-shape "Remove" would be a
  // button that quietly cleared the other shapes too. The label counts them.
  assert.match(UI, /Remove upload \(\{uploadedCount\} \{uploadedCount === 1 \? "shape" : "shapes"\}\)/);
  assert.match(
    UI,
    /uploadedCount =\s*uploadTarget\?\.ratios\.filter\(\(ratio\) => ratio\.contentPath !== null\)\.length \?\? 0/,
  );
  assert.doesNotMatch(SLOT, /Remove/, "a per-shape Remove would not match what the route does");
});
