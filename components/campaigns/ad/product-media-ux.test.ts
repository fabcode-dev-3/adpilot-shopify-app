import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// ─────────────────────────────────────────────────────────────────────────────
// PHASE 4A: THE SELECTED PRODUCT'S PHOTOS IN THE AD'S MEDIA SECTION.
//
// Source scans, because what is asserted is WHICH SIDE decides what: the server
// resolves the product, the client names one image, and everything after that is
// the media path Step 6d already had. None of that can be exercised by a unit
// test — it is the shape of the code, not a value it returns.
//
// COMMENTS ARE STRIPPED BEFORE SCANNING, and every scan matches a CODE SHAPE
// rather than a word — this project has six recorded occasions where a scanner
// fired on a file's own explanation of the rule it was checking.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ");
}

const PANEL = source("components/campaigns/ad/AdMediaPanel.tsx");
const PAGE = source(
  "app/app/meta-pipelines/[metaPipelineId]/ad/page.tsx",
);
const IMPORT_ROUTE = source(
  "app/api/meta-pipelines/[metaPipelineId]/creative/product-image/route.ts",
);
const ASSETS_ROUTE = source(
  "app/api/meta-pipelines/[metaPipelineId]/creative/assets/route.ts",
);

// ── the server decides which product this is about ──────────────────────────

test("THE PRODUCT COMES FROM THE AD'S STORED SUBJECT, never from the request body", () => {
  // The one thing a request may name is an image. Not a product, not a title,
  // not a price — so a forged body cannot make this ad advertise something else.
  assert.match(IMPORT_ROUTE, /findMetaAdPlan\(workspace\._id, metaPipelineId\)/);
  assert.match(IMPORT_ROUTE, /subjectFromRow\(adRow\)/);
  assert.match(
    IMPORT_ROUTE,
    /findShopifyProductForWorkspace\(\s*workspace\._id,\s*subject\.shopifyProductRef/,
  );

  const schema = IMPORT_ROUTE.slice(
    IMPORT_ROUTE.indexOf("const importSchema"),
    IMPORT_ROUTE.indexOf("export async function POST"),
  );
  assert.match(schema, /imageUrl:/);
  for (const forbidden of ["productId", "shopifyProductRef", "title", "price", "assetId", "s3Key"]) {
    assert.doesNotMatch(schema, new RegExp(`\\b${forbidden}\\b`), `the body must not carry ${forbidden}`);
  }
});

test("THE REQUESTED URL IS MATCHED AGAINST THE PRODUCT ROW before anything is fetched", () => {
  // An exact match against the stored images, not a host check and not a
  // prefix: the set of usable URLs is small, known and ours.
  const match = /product\.images\.find\(\(image\) => image\.url === parsed\.data\.imageUrl\)/;
  assert.match(IMPORT_ROUTE, match);

  const matchAt = IMPORT_ROUTE.search(match);
  const fetchAt = IMPORT_ROUTE.indexOf("importImageFromUrl(");
  assert.ok(matchAt > 0 && fetchAt > 0);
  assert.ok(matchAt < fetchAt, "the URL must be verified before the image is fetched");

  // And the value that is used is the one off the ROW, not the one off the body.
  assert.match(IMPORT_ROUTE, /importImageFromUrl\(imageUrl\)/);
  assert.doesNotMatch(IMPORT_ROUTE, /importImageFromUrl\(parsed\.data/);
});

test("a stale or foreign product reference is a STATED refusal, not an empty list", () => {
  assert.match(IMPORT_ROUTE, /if \(!product\)/);
  const refusal = IMPORT_ROUTE.slice(IMPORT_ROUTE.indexOf("if (!product)"));
  assert.match(refusal.slice(0, 600), /sync/i);
  assert.match(refusal.slice(0, 600), /status: 409/);
});

test("NO SHOPIFY CREDENTIAL IS INVOLVED — a product photo is a public storefront URL", () => {
  for (const forbidden of [
    /withShopifyAccessToken/,
    /decryptCredential/,
    /accessTokenEnc/,
    /fetchProductPage/,
    /shopAdminUrl/,
    /SHOPIFY_API_SECRET/,
  ]) {
    assert.doesNotMatch(IMPORT_ROUTE, forbidden, String(forbidden));
  }
});

test("THE IMPORT ROUTE DOES NOT TOUCH META — it only makes an asset", () => {
  // Uploading to a merchant's ad account stays an explicit, separate action on
  // the route that already does it (D59).
  for (const forbidden of [/uploadMetaAdImage/, /markAssetAttached/, /selectCreativeAsset/, /graph\.facebook\.com/]) {
    assert.doesNotMatch(IMPORT_ROUTE, forbidden, String(forbidden));
  }
});

test("THE ROW EXISTS BEFORE THE BYTES DO, and is only marked ready after they are stored", () => {
  const created = IMPORT_ROUTE.indexOf("createImportedCreativeAsset(");
  const stored = IMPORT_ROUTE.indexOf("putCreativeAsset(");
  const ready = IMPORT_ROUTE.indexOf("markAssetReady(");
  assert.ok(created > 0 && stored > created, "the row must be created before the bytes are stored");
  assert.ok(ready > stored, "a row must not claim bytes that are not stored yet");
  // A failure on either side leaves a classified `failed` row, not silence.
  assert.match(IMPORT_ROUTE, /markAssetFailed\(/);
});

test("THE SHAPE IS MEASURED FROM THE BYTES THAT WERE IMPORTED, before they are recorded", () => {
  // Phase 4B: the pixels come from the file this app just downloaded, not from
  // anything the client or the store said about it.
  assert.match(IMPORT_ROUTE, /readImageDimensions\(imported\.bytes\)/);
  assert.match(IMPORT_ROUTE, /width: dimensions\?\.width \?\? null/);
  assert.match(IMPORT_ROUTE, /height: dimensions\?\.height \?\? null/);

  const measured = IMPORT_ROUTE.indexOf("readImageDimensions(");
  const recorded = IMPORT_ROUTE.indexOf("markAssetReady(");
  assert.ok(measured > 0 && recorded > measured, "the shape must be read before it is stored");

  // An unreadable header must not fail an import that otherwise succeeded.
  assert.doesNotMatch(IMPORT_ROUTE, /if \(!dimensions\)/);
});

test("NO WRITE IN THIS ROUTE CAN THROW BARE — a 500 with an empty body is its own defect", () => {
  // The reported bug surfaced as a blank 500: the merchant pressed the button,
  // nothing happened, and neither the screen nor the response said why.
  const created = IMPORT_ROUTE.indexOf("createImportedCreativeAsset(");
  const guard = IMPORT_ROUTE.lastIndexOf("try {", created);
  assert.ok(guard > 0 && guard < created, "the row write must be inside a try");

  // Every failure answers with a STATED sentence and a status, never nothing.
  const refusals = IMPORT_ROUTE.match(/status: (500|502)/g) ?? [];
  assert.ok(refusals.length >= 3, "each write failure needs its own stated answer");
  assert.match(IMPORT_ROUTE, /could not be prepared/);
  assert.match(IMPORT_ROUTE, /could not be recorded/);

  // A null from `markAssetReady` is handled too — the client needs an id back,
  // and `asset: null` with a 200 sent it looking for one that is not there.
  assert.match(IMPORT_ROUTE, /if \(!ready\)/);
  assert.doesNotMatch(IMPORT_ROUTE, /ready \? serializeDoc\(ready\) : null/);

  // Bookkeeping must not replace the reason: a failing `markAssetFailed` is
  // swallowed so the merchant still gets the message that explains the failure.
  const failures = IMPORT_ROUTE.match(/markAssetFailed\([^;]*/g) ?? [];
  assert.ok(failures.length >= 2);
  for (const call of failures) {
    assert.match(call, /catch\(\(\) => undefined\)/, call.slice(0, 60));
  }

  // A creative route may not log at all, so the sentence IS the diagnosis.
  assert.doesNotMatch(IMPORT_ROUTE, /console\./);
});

test("the key is built from the asset id — no path from the request reaches storage", () => {
  assert.match(IMPORT_ROUTE, /assetId: asset\._id/);
  assert.doesNotMatch(IMPORT_ROUTE, /s3Key:\s*parsed/);
  assert.doesNotMatch(IMPORT_ROUTE, /creativeAssetKey\(/);
});

// ── removing is its own verb, and it removes nothing but the selection ──────

test("REMOVE IS A DELETE ON THE EXISTING ASSETS ROUTE, and it deletes no data", () => {
  assert.match(ASSETS_ROUTE, /export async function DELETE\(/);
  assert.match(ASSETS_ROUTE, /clearSelectedCreativeAsset\(workspace\._id, metaPipelineId\)/);

  const del = ASSETS_ROUTE.slice(
    ASSETS_ROUTE.indexOf("export async function DELETE("),
    ASSETS_ROUTE.indexOf("export async function POST("),
  );
  // It must not destroy the asset, its bytes, or claim to remove Meta's copy.
  for (const forbidden of [/deleteCreativeData/, /deleteWorkspaceObjects/, /uploadMetaAdImage/, /markAssetFailed/]) {
    assert.doesNotMatch(del, forbidden, String(forbidden));
  }
  // Phase 8: authorization is `requireWorkspace(request)` (S3).
  assert.match(del, /requireWorkspace\(request\)/);
});

// ── the panel is handed the product; it never asks for one ──────────────────

test("THE PANEL RECEIVES PRODUCT IMAGES AS PROPS — it does not fetch a catalogue", () => {
  assert.match(PANEL, /productImages: AdProductImage\[\]/);
  assert.match(PANEL, /productTitle: string \| null/);
  // No product lookup of any kind from the client.
  assert.doesNotMatch(PANEL, /shopify\/products/);
  assert.doesNotMatch(PANEL, /from "@\/lib\/shopify/);
  assert.doesNotMatch(PANEL, /findShopifyProduct/);
});

test("THE PICKER IS NOT MOUNTED THIS PHASE, and nothing behind it was removed", () => {
  // The image section is out of the ad screen while the picker is reworked, so
  // the page wires no panel and passes no product images to one. This asserts
  // the MOUNT is gone — not the feature: `AdMediaPanel` and every route behind
  // it are still here and still tested by the rest of this file, which is what
  // makes bringing it back a re-mount rather than a rebuild.
  assert.doesNotMatch(PAGE, /<AdMediaPanel/);
  assert.doesNotMatch(PAGE, /from "@\/components\/campaigns\/ad\/AdMediaPanel"/);
  assert.doesNotMatch(PAGE, /productImages=\{/);

  // THE VERDICT DID NOT CHANGE WITH THE CONTROL. The page still reads the
  // selected asset and still hands it to `validateAd`, so an ad with no image
  // carries the same warning it always did and an attached one is still sent.
  assert.match(PAGE, /findSelectedCreativeAsset/);
  assert.match(PAGE, /metaImageHash: asset\.metaImageHash \?\? null/);
});

test("THE CLIENT NAMES AN IMAGE AND NOTHING ELSE", () => {
  const body = PANEL.slice(PANEL.indexOf("async function applyProductImage"));
  assert.match(body.slice(0, 900), /JSON\.stringify\(\{ imageUrl \}\)/);
  // It cannot send a product id, a title or a price even by accident.
  for (const forbidden of ["productId", "productTitle", "priceMinMicros", "sourceProductId"]) {
    assert.doesNotMatch(
      body.slice(0, 900),
      new RegExp(`${forbidden}`),
      `the request must not carry ${forbidden}`,
    );
  }
});

test("USING A PRODUCT PHOTO GOES THROUGH THE EXISTING ATTACH CALL — one path to the ad", () => {
  // There is exactly one place that turns an asset into the ad's image, and
  // both the generated and the imported flow call it.
  const attach = PANEL.slice(PANEL.indexOf("async function attach("), PANEL.indexOf("async function choose("));
  assert.match(attach, /\$\{base\}\/assets`, \{\s*method: "POST"/);
  assert.match(attach, /JSON\.stringify\(\{ assetId \}\)/);

  const use = PANEL.slice(PANEL.indexOf("async function applyProductImage"), PANEL.indexOf("async function removeImage"));
  assert.match(use, /product-image`/);
  assert.match(use, /await attach\(assetId\)/);
  // The import comes first; nothing is attached that was not imported.
  assert.ok(use.indexOf("product-image`") < use.indexOf("await attach("));
});

test("NOTHING IS APPLIED AUTOMATICALLY — no effect, and the list is not loaded on mount", () => {
  // D59, and §3.6.5's "a page load never spends": every request this panel
  // makes is inside a click handler.
  assert.doesNotMatch(PANEL, /useEffect/);
  assert.match(PANEL, /onClick=\{\(\) => applyProductImage\(previewing\.url\)\}/);
});

test("A THUMBNAIL OPENS A PREVIEW; IT DOES NOT COMMIT THE PHOTO TO THE AD", () => {
  // The contact sheet is for looking, the dialog is for deciding. A merchant
  // must not be able to put a photo in an ad from a 96-pixel square.
  const sheet = PANEL.slice(PANEL.indexOf("productImages.map("), PANEL.indexOf("Tap a photo"));
  assert.match(sheet, /setPreviewing\(\{\s*kind: "product"/);
  assert.doesNotMatch(sheet, /applyProductImage/);
  // Phase 8: Polaris sizing (a fixed 80px s-clickable) and accessibilityLabel replace
  // Tailwind's size-20 and aria-label.
  assert.match(sheet, /inlineSize="80px"/, "the thumbnails must be small");
  assert.match(sheet, /accessibilityLabel=/, "a picture-only control needs a name");

  // And the commit lives in the dialog, once.
  assert.match(PANEL, /Use this image/);
  assert.equal(PANEL.match(/applyProductImage\(previewing\.url\)/g)?.length, 1);
});

test("THE ENLARGED PREVIEW USES THE SHARED MODAL, and contains the image", () => {
  // Phase 8: the shared modal is an s-modal driven by the shared `useAdminModal` (open and
  // onClose are its arguments; Close is `--hide`), and containing is `objectFit="contain"`.
  const modal = PANEL.slice(PANEL.indexOf("<s-modal"), PANEL.indexOf("</s-modal>"));
  assert.match(PANEL, /useAdminModal\(modalRef, previewing !== null, \(\) => setPreviewing\(null\),/);
  assert.match(modal, /commandFor=\{modalId\} command="--hide"/);
  assert.match(modal, /objectFit="contain"/, "a product photo can be any shape");
  assert.doesNotMatch(modal, /objectFit="cover"/);
  assert.match(PANEL, /from "@\/components\/polaris\/useAdminModal"/);
  // Choosing closes it, so the merchant sees what they just did.
  assert.match(PANEL, /setPreviewing\(null\);\s*\n\s*setNotice/);
});

test("a launched ad offers neither Use nor Remove", () => {
  // The dialog's commit is behind the same guard the tiles used to carry.
  const modal = PANEL.slice(PANEL.indexOf("<s-modal"), PANEL.indexOf("</s-modal>")); // Phase 8: s-modal
  assert.match(modal, /locked \? null :/);
  assert.ok(
    modal.indexOf("locked ? null") < modal.indexOf("applyProductImage("),
    "Use this image must be behind the launched guard",
  );

  // Remove lives on the preview now. The guard has to come BEFORE the control,
  // which is the part a reordering could silently break.
  // Phase 8: the caption is the inline s-stack after the preview's badge (no <figcaption>);
  // it ends where the preview branch ends.
  const captionStart = PANEL.indexOf('<s-badge tone="info">Single-image ad');
  const caption = PANEL.slice(captionStart, PANEL.indexOf(") : (", captionStart));
  assert.match(caption, /onClick=\{removeImage\}/);
  assert.ok(
    caption.indexOf("locked ? null : (") >= 0 &&
      caption.indexOf("locked ? null : (") < caption.indexOf("onClick={removeImage}"),
    "Remove must be behind the launched guard",
  );
});

test("A PRODUCT WITH NO USABLE PHOTO SAYS SO, and keeps every other option", () => {
  const empty = PANEL.slice(PANEL.indexOf("productImages.length === 0"));
  assert.match(empty.slice(0, 700), /no usable photo/i);
  assert.match(empty.slice(0, 700), /sync again|sync/i);
  // The generate button is outside the product section entirely, so an empty
  // product cannot take it away. The end boundary is the ASSET LIST, which
  // follows the product block — a boundary that moved would make this slice
  // empty and the assertion vacuous.
  const productStart = PANEL.indexOf("{productTitle ? (");
  const productEnd = PANEL.indexOf('{busy === "list" && assets === null');
  assert.ok(productStart > 0 && productEnd > productStart, "the product section was not found");
  const productSection = PANEL.slice(productStart, productEnd);
  assert.doesNotMatch(productSection, /Make an image with AI/);
  assert.match(PANEL, /Make an image with AI/);
});

test("THE CHOSEN IMAGE IS SHOWN ONCE — the list never repeats the preview", () => {
  // THE REPORTED DUPLICATE. The selected image is the large preview at the top
  // of the panel; it was ALSO rendered as a full-size card in the list below,
  // which reads as the same picture twice.
  assert.match(PANEL, /const otherAssets = \(assets \?\? \[\]\)\.filter\(\(asset\) => asset\.id !== selectedId\)/);
  // And the list renders from that filtered set, not from every asset.
  const list = PANEL.slice(PANEL.indexOf("Other images for this ad"));
  assert.match(list, /otherAssets\.map\(/);
  assert.doesNotMatch(list, /assets\.map\(/);
});

test("`Uploaded` IS NOT `In this ad` — they are different, longer-lived facts", () => {
  // "In this ad" now belongs to the preview alone, so the strip must not claim
  // it: an uploaded image that is no longer this ad's would be asserting
  // something false the moment Remove is used.
  const list = PANEL.slice(PANEL.indexOf("Other images for this ad"));
  assert.match(list, /const uploaded = asset\.status === "attached";/);
  assert.doesNotMatch(list, /In this ad/);
});

test("the chosen product photo is marked by its SOURCE URL, not guessed at", () => {
  assert.match(PANEL, /selectedSourceImageUrl === image\.url && selectedId !== null/);
});

// ── the chosen image is the subject of the section ──────────────────────────

test("THE SELECTED IMAGE IS PREVIEWED ON LOAD, not hidden behind `Show images`", () => {
  // The server resolves a path so the picture is there on arrival; the list's
  // own entry wins once it has been fetched, which is the fresher answer after
  // a choose or a remove.
  assert.match(PANEL, /selectedImagePath: string \| null/);
  assert.match(PANEL, /const previewPath =/);
  assert.match(PANEL, /assets\?\.find\(\(asset\) => asset\.id === selectedId\)\?\.contentPath/);
  assert.match(PANEL, /\?\?\s+selectedImagePath/);
  assert.match(PANEL, /src=\{previewPath\}/);
});

test("the preview is CONTAINED and bounded — an ad image can be any shape", () => {
  // Phase 8: the preview block ends at its empty-state branch (no <figure>), and Polaris
  // props replace the Tailwind classes: objectFit, a px block-size cap, a 100% inline cap.
  const figureStart = PANEL.indexOf("{previewPath ? (");
  const figure = PANEL.slice(figureStart, PANEL.indexOf(") : (", figureStart));
  // `object-contain` shows the real shape; a fixed cap stops a tall image
  // taking over the screen.
  assert.match(figure, /objectFit="contain"/);
  assert.match(figure, /maxBlockSize="\d+px"/);
  assert.match(figure, /maxInlineSize="100%"/);
  assert.doesNotMatch(figure, /objectFit="cover"/);
});

test("THE PREVIEW IS SERVED THROUGH THIS APP, never a bucket URL", () => {
  // D56: the pixels come from an authenticated route that re-checks access on
  // every request, and the page is the only thing that builds that path.
  assert.doesNotMatch(PANEL, /amazonaws|s3\./i);
  assert.doesNotMatch(PANEL, /creative-assets\//);
  // The path is built by whatever mounts the panel, which is nothing this
  // phase — so what is asserted here is that the PANEL still never builds one
  // itself, which is the half that protects the bucket.
  assert.match(PANEL, /selectedImagePath: string \| null/);
});

test("a row with no stored bytes gets NO preview — a broken picture is worse", () => {
  // The caller decides which rows have bytes (`ready` / `attached`) and passes
  // a path or null. With no caller this phase, the property that still holds
  // here is the panel's: given null it renders its empty state rather than an
  // <img> with no source.
  assert.match(PANEL, /\?\?\s*\n?\s*selectedImagePath;/);
  assert.match(PANEL, /\{previewPath \? \(/);
});

test("THE METADATA IS COMPACT: a badge and a line, not a paragraph", () => {
  // Phase 8: Badge tone "brand" → s-badge tone "info".
  assert.match(PANEL, /<s-badge tone="info">Single-image ad<\/s-badge>/);
  assert.match(PANEL, /Best fit: \{suggestedAspectRatio\}/);
  // The old wording is gone from both states.
  assert.doesNotMatch(PANEL, /Best shape here/);
  assert.doesNotMatch(PANEL, /One image attached/);
});

test("THE EMPTY STATE SAYS `No image selected` and keeps every action", () => {
  // Boundaries are CODE, never comment text: comments are stripped before
  // scanning, so an `indexOf` on one returns -1 and every assertion built on it
  // passes vacuously.
  const emptyStart = PANEL.indexOf('<s-badge tone="neutral">Single-image ad'); // Phase 8: outline → neutral
  const emptyEnd = PANEL.indexOf("Make an image with AI");
  assert.ok(emptyStart > 0 && emptyEnd > emptyStart, "the empty state was not found");

  const empty = PANEL.slice(emptyStart, emptyEnd);
  assert.match(empty, /No image selected/);
  // It points at whichever route out actually exists for this ad.
  assert.match(empty, /productTitle/);
  assert.match(empty, /product photos below/);
  assert.match(empty, /Best fit: \{suggestedAspectRatio\}/);

  // And the actions follow it rather than sitting below the product list.
  assert.ok(
    emptyEnd < PANEL.indexOf("{productTitle ? ("),
    "the actions must sit with the visual area, above the product photos",
  );
});

test("THE FORMAT LIMITATION IS A MUTED FOOTNOTE, below the visual area", () => {
  // Still said in full, still blaming this app — just no longer the first
  // thing read on a screen about one picture.
  const note = PANEL.slice(PANEL.indexOf("{formatNote}") - 200, PANEL.indexOf("{formatNote}") + 20);
  // Phase 8: "muted" is Polaris subdued text, not Tailwind's faint 11.5px.
  assert.match(note, /<s-text color="subdued">\{formatNote\}/);
  assert.ok(
    PANEL.indexOf("{formatNote}") > PANEL.indexOf("{previewPath ? ("),
    "the note must come after the visual area",
  );
});
