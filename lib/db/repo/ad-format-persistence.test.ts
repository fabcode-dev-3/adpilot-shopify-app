import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { ShopifyProduct, MetaAdPlan } from "../models";
import { connectMongo } from "../mongo";
import { upsertProductPage, listShopifyProducts } from "./shopify-products";
import { findMetaAdPlan, setMetaAdSettings, setMetaAdCreative } from "./meta-ad-plans";
import { adFormatFromRow } from "../../meta-ads/ad-format";
import type { NormalizedProduct } from "../../shopify/products";

// ─────────────────────────────────────────────────────────────────────────────
// THE FORMAT AND THE SELECTED PRODUCTS SURVIVE A SAVE AND A REFRESH.
//
// PROVED AGAINST A REAL `mongod`, because every way this breaks is a fact about
// what the database actually stored rather than about what the code intended: a
// schema path that is not declared is dropped SILENTLY by Mongoose strict mode,
// a `$set` of `undefined` is dropped by Mongo, and an array written whole can
// lose a field nobody notices until a card renders without its photo. A mocked
// model would agree with the code and tell us nothing.
//
// The read side is `adFormatFromRow`, which is what the ad PAGE calls to hydrate
// the editor — so these tests walk the SAME path a refresh does: write through
// the one writer, read the row back, and hydrate through the one reader.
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
  await Promise.all([ShopifyProduct.syncIndexes(), MetaAdPlan.syncIndexes()]);
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([ShopifyProduct.deleteMany({}), MetaAdPlan.deleteMany({})]);
});

function product(id: string, over: Partial<NormalizedProduct> = {}): NormalizedProduct {
  return {
    shopifyProductId: `gid://shopify/Product/${id}`,
    title: `Product ${id}`,
    description: "A description.",
    handle: `product-${id}`,
    productUrl: `https://shop.example.com/products/product-${id}`,
    priceMinMicros: 24_000_000,
    priceMaxMicros: 24_000_000,
    currencyCode: "GBP",
    images: [
      { url: `https://cdn.example.com/${id}-a.jpg`, altText: null },
      { url: `https://cdn.example.com/${id}-b.jpg`, altText: null },
    ],
    status: "ACTIVE",
    totalInventory: 5,
    availableForAds: true,
    ...over,
  };
}

/** Sync N products and return our own row ids, in order. */
async function catalogue(workspaceId: string, count: number): Promise<string[]> {
  const products = Array.from({ length: count }, (_, i) => product(String(i + 1)));
  await upsertProductPage(workspaceId, products, "batch-1", NOW);
  const rows = await listShopifyProducts(workspaceId);
  return products.map(
    (p) => rows.find((row) => row.shopifyProductId === p.shopifyProductId)!._id,
  );
}

/** What the ad page hydrates the editor from, after a refresh. */
async function reload(workspaceId: string, pipelineId: string) {
  const row = await findMetaAdPlan(workspaceId, pipelineId);
  return adFormatFromRow(row);
}

// ── single image ─────────────────────────────────────────────────────────────

test("A SINGLE-IMAGE SELECTION SURVIVES SAVE AND REFRESH", async () => {
  const [one] = await catalogue(WS_A, 1);

  await setMetaAdSettings(WS_A, PIPE, {
    format: "single_image",
    cards: [{ shopifyProductRef: one, headline: "Product 1", description: "", imageUrl: null }],
  });

  const after = await reload(WS_A, PIPE);
  assert.equal(after.format, "single_image");
  assert.equal(after.cards.length, 1, "the selected product must still be selected");
  assert.equal(after.cards[0].shopifyProductRef, one);
});

test("a single-image card with NO headline still round-trips", async () => {
  // `cardsFromProducts` deliberately seeds an EMPTY headline from a product
  // title over the card limit, and a single-image ad has no per-card editor —
  // so an empty one is an ordinary state here, not a broken write. Mongoose's
  // `required: true` on a String rejects "", which is exactly the shape that
  // would drop the card and lose the selection.
  const [one] = await catalogue(WS_A, 1);

  await setMetaAdSettings(WS_A, PIPE, {
    format: "single_image",
    cards: [{ shopifyProductRef: one, headline: "", description: "", imageUrl: null }],
  });

  const after = await reload(WS_A, PIPE);
  assert.equal(after.cards.length, 1, "an empty headline must not drop the card");
  assert.equal(after.cards[0].shopifyProductRef, one);
});

// ── carousel ─────────────────────────────────────────────────────────────────

test("A CAROUSEL'S PRODUCTS, THEIR ORDER AND THE FORMAT ALL SURVIVE A REFRESH", async () => {
  const ids = await catalogue(WS_A, 4);
  const chosen = [ids[2], ids[0], ids[3]]; // deliberately not catalogue order

  await setMetaAdSettings(WS_A, PIPE, {
    format: "carousel",
    cards: chosen.map((ref, i) => ({
      shopifyProductRef: ref,
      headline: `Card ${i + 1}`,
      description: `Desc ${i + 1}`,
      imageUrl: null,
    })),
  });

  const after = await reload(WS_A, PIPE);
  assert.equal(after.format, "carousel", "the format must not fall back to single image");
  assert.deepEqual(
    after.cards.map((card) => card.shopifyProductRef),
    chosen,
    "every product, in the order the merchant arranged them",
  );
  assert.deepEqual(
    after.cards.map((card) => card.headline),
    ["Card 1", "Card 2", "Card 3"],
  );
  assert.deepEqual(
    after.cards.map((card) => card.description),
    ["Desc 1", "Desc 2", "Desc 3"],
  );
});

test("A CARD'S CHOSEN PHOTO SURVIVES THE SAVE", async () => {
  // The card stores WHICH of the product's photos it shows. It is the one
  // merchant decision on a card that nothing else records, so losing it in the
  // round trip silently resets every card to the product's first image.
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

  const after = await reload(WS_A, PIPE);
  assert.equal(after.cards[0].imageUrl, "https://cdn.example.com/1-b.jpg");
  assert.equal(after.cards[1].imageUrl, null, "no choice is null, never a guess");
});

test("REMOVING A PRODUCT REMOVES ITS CARD — a save REPLACES the selection", async () => {
  const ids = await catalogue(WS_A, 3);
  const card = (ref: string, n: number) => ({
    shopifyProductRef: ref,
    headline: `Card ${n}`,
    description: "",
    imageUrl: null,
  });

  await setMetaAdSettings(WS_A, PIPE, {
    format: "carousel",
    cards: [card(ids[0], 1), card(ids[1], 2), card(ids[2], 3)],
  });
  await setMetaAdSettings(WS_A, PIPE, {
    format: "carousel",
    cards: [card(ids[0], 1), card(ids[2], 3)],
  });

  const after = await reload(WS_A, PIPE);
  assert.deepEqual(
    after.cards.map((c) => c.shopifyProductRef),
    [ids[0], ids[2]],
    "a save replaces the selection rather than merging into it",
  );
});

test("SWITCHING CAROUSEL → SINGLE IMAGE KEEPS THE FIRST PRODUCT, and says so on reload", async () => {
  const ids = await catalogue(WS_A, 3);

  await setMetaAdSettings(WS_A, PIPE, {
    format: "carousel",
    cards: ids.map((ref, i) => ({
      shopifyProductRef: ref,
      headline: `Card ${i}`,
      description: "",
      imageUrl: null,
    })),
  });
  await setMetaAdSettings(WS_A, PIPE, {
    format: "single_image",
    cards: [{ shopifyProductRef: ids[0], headline: "Card 0", description: "", imageUrl: null }],
  });

  const after = await reload(WS_A, PIPE);
  assert.equal(after.format, "single_image");
  assert.deepEqual(after.cards.map((c) => c.shopifyProductRef), [ids[0]]);
});

// ── the selection is not disturbed by the other writers ──────────────────────

test("SAVING THE COPY DOES NOT DISTURB THE FORMAT OR THE CARDS", async () => {
  // `setMetaAdCreative` is the other writer on this row — the merchant's editor
  // and "use this AI variant" both go through it (D59). A carousel must not
  // become a single-image ad because somebody applied a variant.
  const ids = await catalogue(WS_A, 2);
  await setMetaAdSettings(WS_A, PIPE, {
    format: "carousel",
    cards: ids.map((ref, i) => ({
      shopifyProductRef: ref,
      headline: `Card ${i}`,
      description: "",
      imageUrl: null,
    })),
  });

  await setMetaAdCreative(WS_A, PIPE, {
    primaryText: "Rewritten by a variant.",
    headline: "New headline",
    description: "New description",
    callToAction: "SHOP_NOW",
  });

  const after = await reload(WS_A, PIPE);
  assert.equal(after.format, "carousel");
  assert.deepEqual(after.cards.map((c) => c.shopifyProductRef), ids);
});

test("an ad written before this feature reads back as a single-image ad with no cards", async () => {
  await setMetaAdCreative(WS_A, PIPE, {
    primaryText: "Written before formats existed.",
    headline: "Headline",
    description: "Description",
    callToAction: "LEARN_MORE",
  });

  const after = await reload(WS_A, PIPE);
  assert.equal(after.format, "single_image");
  assert.deepEqual(after.cards, []);
});

// ── tenancy ──────────────────────────────────────────────────────────────────

test("ONE WORKSPACE'S SELECTION IS NOT ANOTHER'S, under the same pipeline id", async () => {
  const a = await catalogue(WS_A, 2);
  const b = await catalogue(WS_B, 1);

  await setMetaAdSettings(WS_A, PIPE, {
    format: "carousel",
    cards: a.map((ref, i) => ({
      shopifyProductRef: ref,
      headline: `A${i}`,
      description: "",
      imageUrl: null,
    })),
  });
  await setMetaAdSettings(WS_B, PIPE, {
    format: "single_image",
    cards: [{ shopifyProductRef: b[0], headline: "B0", description: "", imageUrl: null }],
  });

  const readA = await reload(WS_A, PIPE);
  const readB = await reload(WS_B, PIPE);
  assert.equal(readA.format, "carousel");
  assert.deepEqual(readA.cards.map((c) => c.shopifyProductRef), a);
  assert.equal(readB.format, "single_image");
  assert.deepEqual(readB.cards.map((c) => c.shopifyProductRef), [b[0]]);
});
