import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { MetaAdImage, MetaAdPlan, CreativeAsset, ShopifyProduct } from "../models";
import { connectMongo } from "../mongo";
import {
  createAdImage,
  attachAdImageRatio,
  approveAdImage,
  unapproveAdImage,
  deleteAdImage,
  findAdImage,
  listAdImages,
  deleteAdImagesForPipeline,
  deleteAdImagesForWorkspace,
} from "./meta-ad-images";
import { setMetaAdSettings, findMetaAdPlan, setMetaAdCreative } from "./meta-ad-plans";
import { createUploadedCreativeAsset, markAssetReady } from "./creative";
import { upsertProductPage, listShopifyProducts } from "./shopify-products";
import { adPlanFromRow } from "../../meta-ads/ad-plan";
import { adFormatFromRow } from "../../meta-ads/ad-format";
import { resolveScopeImage } from "../../meta-ads/ad-images";
import type { NormalizedProduct } from "../../shopify/products";

// ─────────────────────────────────────────────────────────────────────────────
// THE AD IMAGES STEP SURVIVES SAVE AND REFRESH. PROVED AGAINST A REAL `mongod`.
//
// Everything this phase adds is a fact about what the database actually holds:
// a schema path that is not declared is dropped SILENTLY by Mongoose strict
// mode, and "one approved image per card" is a claim about what a second
// approval did to the first. A mocked model would agree with the code.
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;

const WS_A = "ws-alpha";
const WS_B = "ws-beta";
const PIPE = "pipeline-one";
const NOW = new Date("2026-09-23T10:00:00Z");

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await Promise.all([
    MetaAdImage.syncIndexes(),
    MetaAdPlan.syncIndexes(),
    CreativeAsset.syncIndexes(),
    ShopifyProduct.syncIndexes(),
  ]);
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([
    MetaAdImage.deleteMany({}),
    MetaAdPlan.deleteMany({}),
    CreativeAsset.deleteMany({}),
    ShopifyProduct.deleteMany({}),
  ]);
});

function product(id: string, images: string[]): NormalizedProduct {
  return {
    shopifyProductId: `gid://shopify/Product/${id}`,
    title: `Product ${id}`,
    description: "A description.",
    handle: `product-${id}`,
    productUrl: `https://shop.example.com/products/product-${id}`,
    priceMinMicros: 24_000_000,
    priceMaxMicros: 24_000_000,
    currencyCode: "GBP",
    images: images.map((url) => ({ url, altText: null })),
    status: "ACTIVE",
    totalInventory: 5,
    availableForAds: true,
  };
}

async function catalogue(workspaceId: string, count: number): Promise<string[]> {
  const products = Array.from({ length: count }, (_, i) =>
    product(String(i + 1), [
      `https://cdn.example.com/${i + 1}-a.jpg`,
      `https://cdn.example.com/${i + 1}-b.jpg`,
    ]),
  );
  await upsertProductPage(workspaceId, products, "batch-1", NOW);
  const rows = await listShopifyProducts(workspaceId);
  return products.map((p) => rows.find((r) => r.shopifyProductId === p.shopifyProductId)!._id);
}

/** A ratio with its bytes stored, the way the upload route leaves one. */
async function storedRatio(
  workspaceId: string,
  adImageId: string,
  placement: string,
): Promise<string> {
  const asset = await createUploadedCreativeAsset(workspaceId, {
    metaPipelineId: PIPE,
    placement,
    aspectRatio: "1:1",
    briefFingerprint: "fp",
    requestedByUserId: null,
  });
  await markAssetReady(workspaceId, asset._id, {
    s3Key: `adpilot-shopify/workspaces/${workspaceId}/creative/${asset._id}.jpg`,
    contentType: "image/jpeg",
    byteSize: 1024,
    width: null,
    height: null,
  });
  await attachAdImageRatio(workspaceId, adImageId, placement, asset._id);
  return asset._id;
}

// ── the three shapes are one row ────────────────────────────────────────────

test("THE THREE RATIOS LAND ON ONE LOGICAL IMAGE, and survive a re-read", async () => {
  const image = await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: "row-1",
    source: "upload",
    requestedByUserId: null,
  });

  await storedRatio(WS_A, image._id, "feed_square");
  await storedRatio(WS_A, image._id, "feed_portrait");
  await storedRatio(WS_A, image._id, "story");

  const read = await findAdImage(WS_A, image._id);
  assert.ok(read);
  assert.deepEqual(
    read.ratios.map((ratio) => ratio.placement).sort(),
    ["feed_portrait", "feed_square", "story"],
  );
  // One card, not three: the merchant approves the set.
  assert.equal((await listAdImages(WS_A, PIPE)).length, 1);
});

test("RE-UPLOADING A SHAPE REPLACES IT — one entry per slot, never two", async () => {
  const image = await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: "row-1",
    source: "upload",
    requestedByUserId: null,
  });
  await storedRatio(WS_A, image._id, "feed_square");
  const second = await storedRatio(WS_A, image._id, "feed_square");

  const read = await findAdImage(WS_A, image._id);
  assert.equal(read?.ratios.length, 1, "a slot holds one asset");
  assert.equal(read?.ratios[0].assetId, second, "the newer upload wins");
});

// ── approval ────────────────────────────────────────────────────────────────

test("APPROVAL IS PER CARD, and approving one does not touch another card's", async () => {
  const a = await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: "card-a",
    source: "generated",
    requestedByUserId: null,
  });
  const b = await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: "card-b",
    source: "generated",
    requestedByUserId: null,
  });

  await approveAdImage(WS_A, PIPE, a._id);
  await approveAdImage(WS_A, PIPE, b._id);

  assert.ok((await findAdImage(WS_A, a._id))?.approvedAt, "card A keeps its approval");
  assert.ok((await findAdImage(WS_A, b._id))?.approvedAt);
});

test("A SECOND APPROVAL IN THE SAME CARD REPLACES THE FIRST", async () => {
  // Two approved images in one scope would leave the ad picking arbitrarily.
  const first = await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: "card-a",
    source: "generated",
    requestedByUserId: null,
  });
  const second = await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: "card-a",
    source: "upload",
    requestedByUserId: null,
  });

  await approveAdImage(WS_A, PIPE, first._id);
  await approveAdImage(WS_A, PIPE, second._id);

  assert.equal((await findAdImage(WS_A, first._id))?.approvedAt, null);
  assert.ok((await findAdImage(WS_A, second._id))?.approvedAt);
});

test("the ad's own slot (no product) approves independently of any card", async () => {
  const adSlot = await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: null,
    source: "upload",
    requestedByUserId: null,
  });
  const card = await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: "card-a",
    source: "upload",
    requestedByUserId: null,
  });
  await approveAdImage(WS_A, PIPE, adSlot._id);
  await approveAdImage(WS_A, PIPE, card._id);
  assert.ok((await findAdImage(WS_A, adSlot._id))?.approvedAt);
});

test("UN-APPROVING DROPS THE CARD BACK TO ITS PRODUCT PHOTO", async () => {
  const image = await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: "card-a",
    source: "generated",
    requestedByUserId: null,
  });
  await approveAdImage(WS_A, PIPE, image._id);
  await unapproveAdImage(WS_A, image._id);
  assert.equal((await findAdImage(WS_A, image._id))?.approvedAt, null);

  // And the precedence rule then reads the photo, which is the whole point.
  assert.deepEqual(
    resolveScopeImage({
      productRef: "card-a",
      productTitle: "Mug",
      productImages: ["https://cdn.example.com/1-a.jpg"],
      chosenProductImage: null,
      images: [],
    }),
    { kind: "product_photo", url: "https://cdn.example.com/1-a.jpg" },
  );
});

// ── delete ──────────────────────────────────────────────────────────────────

test("DELETE REMOVES THE ROW AND LEAVES THE ASSET — the cascade collects it", async () => {
  const image = await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: "card-a",
    source: "upload",
    requestedByUserId: null,
  });
  const assetId = await storedRatio(WS_A, image._id, "feed_square");

  assert.equal(await deleteAdImage(WS_A, image._id), true);
  assert.equal(await findAdImage(WS_A, image._id), null);
  // The asset row stays: an object may already be uploaded to Meta, and this is
  // the one path that must not be able to reach into something running.
  assert.ok(await CreativeAsset.findOne({ _id: assetId }).lean());
});

test("deleting one version leaves the other versions of the same card", async () => {
  const keep = await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: "card-a",
    source: "generated",
    requestedByUserId: null,
  });
  const drop = await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: "card-a",
    source: "generated",
    requestedByUserId: null,
  });
  await deleteAdImage(WS_A, drop._id);
  assert.deepEqual(
    (await listAdImages(WS_A, PIPE)).map((row) => row._id),
    [keep._id],
  );
});

// ── the product photo is the ad's own field, and survives a refresh ─────────

test("THE CHOSEN PRODUCT PHOTO SURVIVES SAVE AND REFRESH, on the ad's own card", async () => {
  const ids = await catalogue(WS_A, 2);

  await setMetaAdSettings(WS_A, PIPE, {
    format: "carousel",
    cards: [
      {
        shopifyProductRef: ids[0],
        headline: "One",
        description: "",
        imageUrl: "https://cdn.example.com/1-b.jpg",
      },
      { shopifyProductRef: ids[1], headline: "Two", description: "", imageUrl: null },
    ],
  });

  const format = adFormatFromRow(await findMetaAdPlan(WS_A, PIPE));
  assert.equal(format.cards[0].imageUrl, "https://cdn.example.com/1-b.jpg");
  assert.equal(format.cards[1].imageUrl, null, "no pick is null, never a guess");

  // NO SECOND PLACE STORES THIS. The photo choice is the card's own field, so
  // there is no ad-image row for it to drift from.
  assert.equal((await listAdImages(WS_A, PIPE)).length, 0);
});

// ── the two creative inputs ────────────────────────────────────────────────

test("COPY ANGLE AND CONCEPT PERSIST, and survive a refresh", async () => {
  await setMetaAdSettings(WS_A, PIPE, { copyAngle: "premium", concept: "gift" });
  const ad = adPlanFromRow(await findMetaAdPlan(WS_A, PIPE), null);
  assert.equal(ad.copyAngle, "premium");
  assert.equal(ad.concept, "gift");
});

test("APPLYING A VARIANT DOES NOT CLEAR THE ANGLE OR THE CONCEPT", async () => {
  // They are the merchant's standing instruction for this ad, so the creative
  // writer must not touch them — the same rule that protects the ad's name.
  await setMetaAdSettings(WS_A, PIPE, { copyAngle: "urgency", concept: "price_offer" });
  await setMetaAdCreative(WS_A, PIPE, {
    primaryText: "Rewritten by a variant.",
    headline: "New headline",
    description: "New description",
    callToAction: "SHOP_NOW",
  });

  const ad = adPlanFromRow(await findMetaAdPlan(WS_A, PIPE), null);
  assert.equal(ad.copyAngle, "urgency");
  assert.equal(ad.concept, "price_offer");
});

test("an ad written before these existed reads back with neither, unchanged", async () => {
  await setMetaAdCreative(WS_A, PIPE, {
    primaryText: "Written before angles existed.",
    headline: "Headline",
    description: "Description",
    callToAction: "LEARN_MORE",
  });
  const ad = adPlanFromRow(await findMetaAdPlan(WS_A, PIPE), null);
  assert.equal(ad.copyAngle, null);
  assert.equal(ad.concept, null);
});

test("clearing an angle stores null rather than leaving the old value", async () => {
  await setMetaAdSettings(WS_A, PIPE, { copyAngle: "playful", concept: "ugc_style" });
  await setMetaAdSettings(WS_A, PIPE, { copyAngle: null, concept: null });
  const ad = adPlanFromRow(await findMetaAdPlan(WS_A, PIPE), null);
  assert.equal(ad.copyAngle, null);
  assert.equal(ad.concept, null);
});

// ── tenancy ─────────────────────────────────────────────────────────────────

test("ONE WORKSPACE'S IMAGES ARE NOT ANOTHER'S, under the same pipeline id", async () => {
  const a = await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: "card-a",
    source: "generated",
    requestedByUserId: null,
  });
  const b = await createAdImage(WS_B, {
    metaPipelineId: PIPE,
    shopifyProductRef: "card-a",
    source: "generated",
    requestedByUserId: null,
  });

  assert.equal(await findAdImage(WS_B, a._id), null, "B cannot read A's");
  assert.equal(await approveAdImage(WS_B, PIPE, a._id), null, "B cannot approve A's");
  assert.equal(await unapproveAdImage(WS_B, a._id), null);
  assert.equal(await deleteAdImage(WS_B, a._id), false, "B cannot delete A's");
  assert.ok(await findAdImage(WS_A, a._id), "A's row is untouched");

  assert.deepEqual(
    (await listAdImages(WS_A, PIPE)).map((row) => row._id),
    [a._id],
  );
  assert.deepEqual(
    (await listAdImages(WS_B, PIPE)).map((row) => row._id),
    [b._id],
  );
});

test("B cannot attach a ratio to A's image", async () => {
  const a = await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: "card-a",
    source: "upload",
    requestedByUserId: null,
  });
  assert.equal(await attachAdImageRatio(WS_B, a._id, "feed_square", "asset-x"), null);
  assert.equal((await findAdImage(WS_A, a._id))?.ratios.length, 0);
});

test("B's approval cannot un-approve A's image of the same product", async () => {
  const a = await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: "card-a",
    source: "generated",
    requestedByUserId: null,
  });
  const b = await createAdImage(WS_B, {
    metaPipelineId: PIPE,
    shopifyProductRef: "card-a",
    source: "generated",
    requestedByUserId: null,
  });
  await approveAdImage(WS_A, PIPE, a._id);
  await approveAdImage(WS_B, PIPE, b._id);
  assert.ok((await findAdImage(WS_A, a._id))?.approvedAt, "A's approval stands");
});

test("THE CASCADES TAKE ONE TENANT'S IMAGES AND ONLY THAT TENANT'S", async () => {
  await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: "card-a",
    source: "generated",
    requestedByUserId: null,
  });
  await createAdImage(WS_B, {
    metaPipelineId: PIPE,
    shopifyProductRef: "card-a",
    source: "generated",
    requestedByUserId: null,
  });

  assert.equal(await deleteAdImagesForPipeline(WS_A, PIPE), 1);
  assert.equal((await listAdImages(WS_B, PIPE)).length, 1, "B's survive A's pipeline delete");

  await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: "card-a",
    source: "generated",
    requestedByUserId: null,
  });
  assert.equal(await deleteAdImagesForWorkspace(WS_A), 1);
  assert.equal((await listAdImages(WS_B, PIPE)).length, 1);
});

// ── the row exists before anything is spent ────────────────────────────────

test("A VERSION IS WRITTEN BEFORE ITS RATIOS — a failed run leaves something on screen", async () => {
  const image = await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: "card-a",
    source: "generated",
    requestedByUserId: "user-1",
  });
  const read = await findAdImage(WS_A, image._id);
  assert.ok(read, "the record exists with no bytes and no ratios yet");
  assert.deepEqual(read.ratios, []);
  assert.equal(read.approvedAt, null, "and it is a proposal, not a decision");
});
