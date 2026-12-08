import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { MetaAdImage, CreativeAsset, ShopifyProduct } from "../models";
import { connectMongo } from "../mongo";
import { createAdImage, attachAdImageRatio, approveAdImage } from "./meta-ad-images";
import { createUploadedCreativeAsset, markAssetReady, findCreativeAsset } from "./creative";
import { upsertProductPage, listShopifyProducts } from "./shopify-products";
import { resolveCarouselCardsForLaunch } from "../../meta-ads/carousel-launch";
import type { NormalizedProduct } from "../../shopify/products";

// ─────────────────────────────────────────────────────────────────────────────
// THE CARDS A LAUNCH SENDS ARE THIS WORKSPACE'S OWN. Proved against a real
// `mongod`, because "scoped" is a claim about what the database returned when
// another tenant's rows were physically present.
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
    CreativeAsset.deleteMany({}),
    ShopifyProduct.deleteMany({}),
  ]);
});

function product(id: string): NormalizedProduct {
  return {
    shopifyProductId: `gid://shopify/Product/${id}`,
    title: `Product ${id}`,
    description: "A description.",
    handle: `product-${id}`,
    productUrl: `https://shop.example.com/products/product-${id}`,
    priceMinMicros: 24_000_000,
    priceMaxMicros: 24_000_000,
    currencyCode: "GBP",
    images: [{ url: `https://cdn.example.com/${id}.jpg`, altText: null }],
    status: "ACTIVE",
    totalInventory: 5,
    availableForAds: true,
  };
}

/** A card with an approved, stored, Meta-uploaded picture. */
async function cardWithImage(
  workspaceId: string,
  productRef: string,
  hash: string | null,
): Promise<void> {
  const image = await createAdImage(workspaceId, {
    metaPipelineId: PIPE,
    shopifyProductRef: productRef,
    source: "generated",
    requestedByUserId: null,
  });
  const asset = await createUploadedCreativeAsset(workspaceId, {
    metaPipelineId: PIPE,
    placement: "feed_square",
    aspectRatio: "1:1",
    briefFingerprint: "fp",
    requestedByUserId: null,
  });
  await markAssetReady(workspaceId, asset._id, {
    s3Key: `adpilot-shopify/workspaces/${workspaceId}/creative/${asset._id}.jpg`,
    contentType: "image/jpeg",
    byteSize: 10,
    width: null,
    height: null,
  });
  if (hash) {
    await CreativeAsset.updateOne({ _id: asset._id }, { $set: { metaImageHash: hash } });
  }
  await attachAdImageRatio(workspaceId, image._id, "feed_square", asset._id);
  await approveAdImage(workspaceId, PIPE, image._id);
}

async function catalogue(workspaceId: string, count: number): Promise<string[]> {
  const products = Array.from({ length: count }, (_, i) => product(String(i + 1)));
  await upsertProductPage(workspaceId, products, "batch-1", NOW);
  const rows = await listShopifyProducts(workspaceId);
  return products.map((p) => rows.find((r) => r.shopifyProductId === p.shopifyProductId)!._id);
}

test("A CAROUSEL RESOLVES ITS OWN CARDS, in order, with their own links", async () => {
  const ids = await catalogue(WS_A, 3);
  for (const id of ids) await cardWithImage(WS_A, id, `hash-${id}`);

  const result = await resolveCarouselCardsForLaunch({
    workspaceId: WS_A,
    metaPipelineId: PIPE,
    adAccountId: "act_1",
    cards: ids.map((ref, i) => ({
      shopifyProductRef: ref,
      headline: `Card ${i + 1}`,
      description: "",
      imageUrl: null,
    })),
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.cards.length, 3);
  assert.deepEqual(
    result.cards.map((card) => card.name),
    ["Card 1", "Card 2", "Card 3"],
  );
  // THE LINK COMES OFF THE PRODUCT ROW, never built from a handle.
  for (const card of result.cards) {
    assert.match(card.link, /^https:\/\/shop\.example\.com\/products\/product-/);
  }
  assert.deepEqual(
    result.cards.map((card) => card.imageHash),
    ids.map((id) => `hash-${id}`),
  );
});

test("ONE WORKSPACE'S CARDS NEVER RESOLVE FROM ANOTHER'S ROWS", async () => {
  // Both tenants hold a product and an approved image under the SAME pipeline
  // id — the shape that exposes a dropped tenant clause.
  const a = await catalogue(WS_A, 1);
  const b = await catalogue(WS_B, 1);
  await cardWithImage(WS_A, a[0], "hash-a");
  await cardWithImage(WS_B, b[0], "hash-b");

  const mine = await resolveCarouselCardsForLaunch({
    workspaceId: WS_A,
    metaPipelineId: PIPE,
    adAccountId: "act_1",
    cards: [{ shopifyProductRef: a[0], headline: "Mine", description: "", imageUrl: null }],
  });
  assert.equal(mine.ok, true);
  assert.equal(mine.ok === true && mine.cards[0].imageHash, "hash-a");

  // B'S PRODUCT ID, ASKED FOR BY A. It is not in A's catalogue, so it resolves
  // to nothing and the launch is refused — never to B's product or B's picture.
  const theirs = await resolveCarouselCardsForLaunch({
    workspaceId: WS_A,
    metaPipelineId: PIPE,
    adAccountId: "act_1",
    cards: [{ shopifyProductRef: b[0], headline: "Theirs", description: "", imageUrl: null }],
  });
  assert.equal(theirs.ok, false);
  if (theirs.ok) return;
  assert.equal(theirs.problems.length > 0, true);
  assert.doesNotMatch(theirs.problems.join(" "), /hash-b/);
});

test("AN UNAPPROVED PICTURE IS NOT SENT — approving is the merchant's decision", async () => {
  const ids = await catalogue(WS_A, 1);
  const image = await createAdImage(WS_A, {
    metaPipelineId: PIPE,
    shopifyProductRef: ids[0],
    source: "generated",
    requestedByUserId: null,
  });
  const asset = await createUploadedCreativeAsset(WS_A, {
    metaPipelineId: PIPE,
    placement: "feed_square",
    aspectRatio: "1:1",
    briefFingerprint: "fp",
    requestedByUserId: null,
  });
  await markAssetReady(WS_A, asset._id, {
    s3Key: "k",
    contentType: "image/jpeg",
    byteSize: 10,
    width: null,
    height: null,
  });
  await attachAdImageRatio(WS_A, image._id, "feed_square", asset._id);
  // NOT approved.

  const result = await resolveCarouselCardsForLaunch({
    workspaceId: WS_A,
    metaPipelineId: PIPE,
    adAccountId: "act_1",
    cards: [{ shopifyProductRef: ids[0], headline: "One", description: "", imageUrl: null }],
  });
  assert.equal(result.ok, false);
  assert.match(result.ok === false ? result.problems[0] : "", /Ad images step/);
});

test("A CARD USING ONLY ITS PRODUCT PHOTO IS REFUSED, BY NAME, not sent as something else", async () => {
  // A product photo has no stored bytes of its own, so there is nothing to
  // upload — and quietly sending the card without a picture, or sending a
  // different card's, would both be worse than saying so.
  const ids = await catalogue(WS_A, 1);
  const result = await resolveCarouselCardsForLaunch({
    workspaceId: WS_A,
    metaPipelineId: PIPE,
    adAccountId: "act_1",
    cards: [{ shopifyProductRef: ids[0], headline: "One", description: "", imageUrl: null }],
  });
  assert.equal(result.ok, false);
  assert.match(result.ok === false ? result.problems[0] : "", /Product 1/);
});

test("the hash is recorded on the asset, so a retry does not upload twice", async () => {
  const ids = await catalogue(WS_A, 1);
  await cardWithImage(WS_A, ids[0], null);

  const before = await CreativeAsset.findOne({ workspaceId: WS_A }).lean();
  assert.equal(before?.metaImageHash ?? null, null);

  // The real port would call Meta here; this asserts the RECORD side, which is
  // what makes a retried launch cheap — the upload itself is fixture-tested in
  // `ad-preview.test.ts`.
  await CreativeAsset.updateOne({ _id: before!._id }, { $set: { metaImageHash: "recorded" } });
  const after = await findCreativeAsset(WS_A, before!._id);
  assert.equal(after?.metaImageHash, "recorded");

  const result = await resolveCarouselCardsForLaunch({
    workspaceId: WS_A,
    metaPipelineId: PIPE,
    adAccountId: "act_1",
    cards: [{ shopifyProductRef: ids[0], headline: "One", description: "", imageUrl: null }],
  });
  assert.equal(result.ok, true);
  assert.equal(result.ok === true && result.cards[0].imageHash, "recorded");
});
