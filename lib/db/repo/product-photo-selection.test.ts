import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { ShopifyProduct, MetaAdPlan, MetaAdImage, CreativeAsset } from "../models";
import { connectMongo } from "../mongo";
import { upsertProductPage, findShopifyProductForWorkspace, listShopifyProducts } from "./shopify-products";
import { setMetaAdSettings } from "./meta-ad-plans";
import { findCreativeAssetsByIds } from "./creative";
import { approveAdImage, attachAdImageRatio, createAdImage, listAdImages } from "./meta-ad-images";
import { createUploadedCreativeAsset, markAssetReady } from "./creative";
import { selectProductPhoto, releaseProductPhoto, type ProductPhotoPorts } from "../../meta-ads/product-photo-selection";
import { loadAdImagesView } from "../../meta-ads/ad-image-view";
import { resolveCarouselCardsForLaunch } from "../../meta-ads/carousel-launch";
import { AD_IMAGE_SENDABLE_TYPES } from "../../meta-ads/ad-images";
import type { NormalizedProduct } from "../../shopify/products";

// ─────────────────────────────────────────────────────────────────────────────
// "USE THIS PRODUCT PHOTO" — AGAINST A REAL MONGOD.
//
// Only the network fetch and the S3 write are ports. Everything the launch
// reads — the ad image row, the asset row, its status, its stored key — is
// written by the real repositories and read back by the SAME resolver the
// launch-readiness check runs.
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;

const WS_A = "11111111-2222-4333-8444-555555555555";
const WS_B = "22222222-3333-4444-8555-666666666666";
const PIPE = "pipeline-one";
const NOW = new Date("2026-09-24T10:00:00Z");

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await Promise.all([
    ShopifyProduct.syncIndexes(),
    MetaAdPlan.syncIndexes(),
    MetaAdImage.syncIndexes(),
    CreativeAsset.syncIndexes(),
  ]);
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([
    ShopifyProduct.deleteMany({}),
    MetaAdPlan.deleteMany({}),
    MetaAdImage.deleteMany({}),
    CreativeAsset.deleteMany({}),
  ]);
});

function product(id: string, title: string): NormalizedProduct {
  return {
    shopifyProductId: `gid://shopify/Product/${id}`,
    title,
    description: "Printed on archival paper.",
    handle: `product-${id}`,
    productUrl: `https://shop.example.com/products/product-${id}`,
    priceMinMicros: 24_000_000,
    priceMaxMicros: 24_000_000,
    currencyCode: "GBP",
    images: [
      { url: `https://cdn.example.com/${id}-1.jpg`, altText: null },
      { url: `https://cdn.example.com/${id}-2.jpg`, altText: null },
    ],
    status: "ACTIVE",
    totalInventory: 5,
    availableForAds: true,
  };
}

/** A real PNG header: 1200 × 1500, so the measurement is proved, not assumed. */
function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0, 0, 0, 13], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // "IHDR"
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

interface Recorded {
  fetched: string[];
  stored: string[];
}

function ports(options: { importFails?: string } = {}): { ports: ProductPhotoPorts; log: Recorded } {
  const log: Recorded = { fetched: [], stored: [] };
  return {
    log,
    ports: {
      importImage: async (url) => {
        log.fetched.push(url);
        if (options.importFails) {
          return { ok: false, code: "fetch_failed", message: options.importFails } as never;
        }
        const bytes = png(1200, 1500);
        return { ok: true, bytes, contentType: "image/png", byteSize: bytes.length };
      },
      store: async ({ workspaceId, assetId }) => {
        const key = `adpilot-shopify/workspaces/${workspaceId}/creative/${assetId}.png`;
        log.stored.push(key);
        return { key, byteSize: 33 };
      },
    },
  };
}

/** Two synced products, and a carousel ad over both. */
async function seed(workspaceId = WS_A) {
  await upsertProductPage(workspaceId, [product("1", "Cosmic Ganesha Abstract Art"), product("2", "Lotus Print")], "b1", NOW);
  const rows = await listShopifyProducts(workspaceId);
  const ganesha = rows.find((row) => row.title.startsWith("Cosmic"))!;
  const lotus = rows.find((row) => row.title === "Lotus Print")!;
  await setMetaAdSettings(workspaceId, PIPE, {
    format: "carousel",
    cards: [
      { shopifyProductRef: ganesha._id, headline: "Cosmic Ganesha", description: "", imageUrl: null },
      { shopifyProductRef: lotus._id, headline: "Lotus", description: "", imageUrl: null },
    ],
  });
  return { ganesha, lotus };
}

async function select(workspaceId: string, productRow: { _id: string; images: { url: string }[] }, url: string, p = ports()) {
  return selectProductPhoto(
    { workspaceId, metaPipelineId: PIPE, product: productRow, imageUrl: url, userId: "user-1" },
    p.ports,
  );
}

async function launchCheck(workspaceId: string, cards: { shopifyProductRef: string; headline: string }[]) {
  return resolveCarouselCardsForLaunch({
    workspaceId,
    metaPipelineId: PIPE,
    adAccountId: "act_1",
    cards: cards.map((card) => ({ ...card, description: "", imageUrl: null })),
    dryRun: true,
  });
}

// ── 1. select → a persisted, sendable asset ─────────────────────────────────

test("SELECTING A PRODUCT PHOTO STORES A SENDABLE ASSET for exactly that card", async () => {
  const { ganesha } = await seed();
  const url = ganesha.images[1].url;
  const harness = ports();
  const result = await select(WS_A, ganesha, url, harness);
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) return;

  // The bytes were fetched from the product's own photo and stored.
  assert.deepEqual(harness.log.fetched, [url]);
  assert.equal(harness.log.stored.length, 1);

  const [asset] = await findCreativeAssetsByIds(WS_A, PIPE, [result.assetId]);
  assert.equal(asset.status, "ready");
  assert.ok(asset.s3Key, "stored bytes, not a URL");
  assert.equal(asset.contentType, "image/png");
  assert.equal(asset.sourceImageUrl, url, "provenance: the exact store photo");
  assert.equal(asset.sourceProductId, ganesha._id);
  // MEASURED from the file's own header.
  assert.equal(asset.width, 1200);
  assert.equal(asset.height, 1500);

  const images = await listAdImages(WS_A, PIPE);
  assert.equal(images.length, 1);
  assert.equal(images[0].source, "product_photo");
  assert.equal(images[0].shopifyProductRef, ganesha._id, "the card's own scope");
  assert.ok(images[0].approvedAt, "choosing IS the decision — no separate Approve");
});

// ── 2. refresh → still selected ─────────────────────────────────────────────

test("AFTER A REFRESH the product photo is still selected, and the card reads ready", async () => {
  const { ganesha } = await seed();
  const url = ganesha.images[0].url;
  await select(WS_A, ganesha, url);

  // A fresh page load: the same loader the Ad images screen uses.
  const view = await loadAdImagesView(WS_A, PIPE, (id) => `/content/${id}`);
  const scope = view.scopes.find((entry) => entry.productRef === ganesha._id)!;
  const chosen = scope.images.find((image) => image.approved);
  assert.equal(chosen?.source, "product_photo");
  assert.equal(chosen?.sourceImageUrl, url, "the screen can mark the photo in use");
  assert.equal(view.resolution[ganesha._id].kind, "approved");
  assert.equal(view.readiness.ready, 1, "this card counts; the other is not chosen yet");
  assert.deepEqual(view.readiness.missing, ["Lotus Print"]);

  // Choosing the same photo again reuses the stored copy — no second import.
  const again = ports();
  const second = await select(WS_A, ganesha, url, again);
  assert.equal(second.ok && second.reused, true);
  assert.deepEqual(again.log.fetched, []);
  assert.equal((await listAdImages(WS_A, PIPE)).length, 1);
});

// ── 3. the launch check sees it as sendable ─────────────────────────────────

test("THE LAUNCH CHECK SEES A SELECTED PRODUCT PHOTO AS SENDABLE", async () => {
  const { ganesha, lotus } = await seed();
  await select(WS_A, ganesha, ganesha.images[0].url);
  await select(WS_A, lotus, lotus.images[0].url);

  const resolution = await launchCheck(WS_A, [
    { shopifyProductRef: ganesha._id, headline: "Cosmic Ganesha" },
    { shopifyProductRef: lotus._id, headline: "Lotus" },
  ]);
  assert.equal(resolution.ok, true, JSON.stringify(resolution));
  if (resolution.ok) {
    assert.equal(resolution.cards.length, 2);
    for (const card of resolution.cards) assert.ok(card.imageHash, "every card resolves to an image");
  }
});

// ── 4. a missing product photo stays blocking ───────────────────────────────

test("A PRODUCT PHOTO SHOWN BUT NOT CHOSEN STILL BLOCKS, naming the card and why", async () => {
  const { ganesha, lotus } = await seed();
  await select(WS_A, lotus, lotus.images[0].url);

  const resolution = await launchCheck(WS_A, [
    { shopifyProductRef: ganesha._id, headline: "Cosmic Ganesha" },
    { shopifyProductRef: lotus._id, headline: "Lotus" },
  ]);
  assert.equal(resolution.ok, false);
  if (!resolution.ok) {
    assert.equal(resolution.problems.length, 1, "only the unchosen card");
    assert.match(resolution.problems[0], /Cosmic Ganesha Abstract Art/);
    assert.match(resolution.problems[0], /product's own photo/);
  }
});

test("A PHOTO THAT CANNOT BE COPIED keeps the blocker, with the importer's reason", async () => {
  const { ganesha } = await seed();
  const result = await select(WS_A, ganesha, ganesha.images[0].url, ports({ importFails: "That image could not be downloaded." }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.message, /could not be downloaded/);
  // Nothing was made the card's image.
  assert.deepEqual(await listAdImages(WS_A, PIPE), []);
  const resolution = await launchCheck(WS_A, [{ shopifyProductRef: ganesha._id, headline: "Cosmic Ganesha" }]);
  assert.equal(resolution.ok, false);
});

test("a URL that is not one of the product's own photos is refused — nothing is fetched", async () => {
  const { ganesha } = await seed();
  const harness = ports();
  const result = await select(WS_A, ganesha, "https://evil.example.com/x.jpg", harness);
  assert.equal(result.ok, false);
  assert.deepEqual(harness.log.fetched, []);
});

test("releasing the choice makes the card block again (its stored copy is kept for re-use)", async () => {
  const { ganesha } = await seed();
  await select(WS_A, ganesha, ganesha.images[0].url);
  await releaseProductPhoto({ workspaceId: WS_A, metaPipelineId: PIPE, productRef: ganesha._id });
  const resolution = await launchCheck(WS_A, [{ shopifyProductRef: ganesha._id, headline: "Cosmic Ganesha" }]);
  assert.equal(resolution.ok, false);
  assert.equal((await listAdImages(WS_A, PIPE)).length, 1, "kept, just not in use");
});

// ── isolation ───────────────────────────────────────────────────────────────

test("CARD AND WORKSPACE ISOLATION: one card's choice touches no other card or tenant", async () => {
  const a = await seed(WS_A);
  const b = await seed(WS_B);
  await select(WS_A, a.ganesha, a.ganesha.images[0].url);

  const imagesA = await listAdImages(WS_A, PIPE);
  assert.ok(imagesA.every((image) => image.shopifyProductRef === a.ganesha._id), "only the chosen card");
  assert.deepEqual(await listAdImages(WS_B, PIPE), [], "the other workspace is untouched");
  const resolutionB = await launchCheck(WS_B, [{ shopifyProductRef: b.ganesha._id, headline: "Cosmic Ganesha" }]);
  assert.equal(resolutionB.ok, false, "workspace B cannot use workspace A's copy");
  // And B's product row is B's own.
  assert.equal((await findShopifyProductForWorkspace(WS_B, a.ganesha._id)), null);
});

// ── 5. AI and custom upload are unchanged ───────────────────────────────────

test("AN UPLOAD OR GENERATED IMAGE STILL WINS when approved after, by the same rule", async () => {
  const { ganesha } = await seed();
  await select(WS_A, ganesha, ganesha.images[0].url);

  // A custom upload, created the way the upload route creates it.
  const uploaded = await createAdImage(WS_A, { metaPipelineId: PIPE, shopifyProductRef: ganesha._id, source: "upload", requestedByUserId: "user-1" });
  const asset = await createUploadedCreativeAsset(WS_A, {
    metaPipelineId: PIPE, placement: "feed_square", aspectRatio: "1:1", briefFingerprint: "fp", requestedByUserId: "user-1",
  });
  await markAssetReady(WS_A, asset._id, { s3Key: "k", contentType: "image/webp", byteSize: 10, width: null, height: null });
  await attachAdImageRatio(WS_A, uploaded._id, "feed_square", asset._id);
  await approveAdImage(WS_A, PIPE, uploaded._id);

  const images = await listAdImages(WS_A, PIPE);
  assert.equal(images.find((image) => image.source === "upload")?.approvedAt !== null, true);
  assert.equal(images.find((image) => image.source === "product_photo")?.approvedAt, null, "one approved image per card");

  // A WebP upload — which the upload route has always accepted — is sendable.
  const resolution = await launchCheck(WS_A, [{ shopifyProductRef: ganesha._id, headline: "Cosmic Ganesha" }]);
  assert.equal(resolution.ok, true, JSON.stringify(resolution));
});

const ROOT = join(import.meta.dirname, "..", "..", "..");
const src = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

test("the upload route and the launch share ONE type list, unchanged for uploads", () => {
  assert.deepEqual([...AD_IMAGE_SENDABLE_TYPES], ["image/jpeg", "image/png", "image/webp"]);
  const upload = src("app/api/meta-pipelines/[metaPipelineId]/ad-images/upload/route.ts"); // Phase 8: re-pointed (S3)
  assert.match(upload, /const ALLOWED_TYPES = AD_IMAGE_SENDABLE_TYPES;/);
  assert.match(upload, /source: "upload"/);
  // The generate route is untouched by this path.
  const generate = src("app/api/meta-pipelines/[metaPipelineId]/ad-images/generate/route.ts"); // Phase 8: re-pointed (S3)
  assert.doesNotMatch(generate, /product_photo|selectProductPhoto/);
});

test("THE ROUTE copies the photo in BEFORE saving the choice, and returns the reason on failure", () => {
  const route = src("app/api/meta-pipelines/[metaPipelineId]/ad-images/product-photo/route.ts"); // Phase 8: re-pointed (S3)
  const select = route.indexOf("selectProductPhoto({");
  const save = route.indexOf("await setMetaAdSettings(");
  assert.ok(select > 0 && save > select, "the card must not claim a photo that was not stored");
  assert.match(route, /if \(!selection\.ok\) \{\s*return NextResponse\.json\(\{ error: selection\.message \}/);
  assert.match(route, /releaseProductPhoto\(/);
});

test("THE SCREEN offers 'Use this product photo' and shows 'Selected' — no Approve step", () => {
  const ui = src("components/campaigns/adimages/AdImagesWorkspace.tsx");
  assert.match(ui, /Use this product photo/);
  assert.match(ui, /<s-badge tone="success">Selected<\/s-badge>/); // Phase 8: Badge → s-badge
  assert.match(ui, /Product photo not selected yet/);
  assert.match(ui, /image\.source === "product_photo"/);
  // A chosen product photo is not listed again among generated/uploaded images.
  assert.match(ui, /\.filter\(\(image\) => image\.source !== "product_photo"\)/);
});
