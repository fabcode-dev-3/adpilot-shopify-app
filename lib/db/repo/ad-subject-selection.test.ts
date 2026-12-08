import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { ShopifyProduct, MetaAdPlan } from "../models";
import { connectMongo } from "../mongo";
import {
  upsertProductPage,
  deleteProductsNotInBatch,
  findShopifyProductForWorkspace,
  listShopifyProducts,
} from "./shopify-products";
import { findMetaAdPlan, setMetaAdSettings, setMetaAdCreative } from "./meta-ad-plans";
import { subjectFromRow, subjectGrounding } from "../../shopify/ad-subject";
import type { NormalizedProduct } from "../../shopify/products";

// ─────────────────────────────────────────────────────────────────────────────
// A PRODUCT SELECTION SURVIVES A RE-SYNC. PROVED AGAINST A REAL `mongod`.
//
// This is the property Phase 2 was built to make possible and the one Phase 3
// must not break: the ad references OUR `ShopifyProduct._id`, and Phase 2's
// upsert is filtered on `{workspaceId, shopifyProductId}` so an unchanged
// product keeps its row. A mocked model could not show it — "the id is stable"
// is a fact about what the database did, not about what the code intended.
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;

const WS_A = "ws-alpha";
const WS_B = "ws-beta";
const PIPE = "pipeline-one";
const NOW = new Date("2026-09-22T10:00:00Z");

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
    images: [{ url: `https://cdn.example.com/${id}.jpg`, altText: null }],
    status: "ACTIVE",
    totalInventory: 5,
    availableForAds: true,
    ...over,
  };
}

// ── the selection round-trips ────────────────────────────────────────────────

test("A SHOPIFY SUBJECT ROUND-TRIPS, storing OUR id and not Shopify's", async () => {
  await upsertProductPage(WS_A, [product("1")], "batch-1", NOW);
  const [row] = await listShopifyProducts(WS_A);

  await setMetaAdSettings(WS_A, PIPE, {
    subjectKind: "shopify_product",
    shopifyProductRef: row._id,
    subjectLabel: null,
  });

  const stored = await findMetaAdPlan(WS_A, PIPE);
  const subject = subjectFromRow(stored);
  assert.equal(subject.kind, "shopify_product");
  assert.equal(subject.shopifyProductRef, row._id);
  // NOT the `gid://shopify/Product/…`. Ours is workspace-scoped; Shopify's is
  // unique only within a store.
  assert.doesNotMatch(subject.shopifyProductRef ?? "", /^gid:\/\//);
});

test("THE SELECTION SURVIVES A RE-SYNC — the whole point of referencing our row", async () => {
  await upsertProductPage(WS_A, [product("1"), product("2")], "batch-1", NOW);
  const before = await listShopifyProducts(WS_A);
  const chosen = before.find((row) => row.shopifyProductId.endsWith("/1"));
  assert.ok(chosen);

  await setMetaAdSettings(WS_A, PIPE, {
    subjectKind: "shopify_product",
    shopifyProductRef: chosen._id,
  });

  // A FULL RE-SYNC: the product is rewritten under a new batch, its title has
  // changed in the store, and a stale row is removed.
  await upsertProductPage(
    WS_A,
    [product("1", { title: "Renamed in Shopify" }), product("3")],
    "batch-2",
    NOW,
  );
  await deleteProductsNotInBatch(WS_A, "batch-2");

  const subject = subjectFromRow(await findMetaAdPlan(WS_A, PIPE));
  const resolved = await findShopifyProductForWorkspace(WS_A, subject.shopifyProductRef ?? "");

  assert.ok(resolved, "the selection must still resolve after a re-sync");
  assert.equal(resolved._id, chosen._id);
  // And it reflects the store's current truth rather than a frozen copy.
  assert.equal(resolved.title, "Renamed in Shopify");
});

test("a product DELETED in Shopify leaves a reference that resolves to nothing", async () => {
  await upsertProductPage(WS_A, [product("1")], "batch-1", NOW);
  const [row] = await listShopifyProducts(WS_A);
  await setMetaAdSettings(WS_A, PIPE, {
    subjectKind: "shopify_product",
    shopifyProductRef: row._id,
  });

  // The merchant deletes it; the next complete sync removes the row.
  await upsertProductPage(WS_A, [product("2")], "batch-2", NOW);
  await deleteProductsNotInBatch(WS_A, "batch-2");

  const subject = subjectFromRow(await findMetaAdPlan(WS_A, PIPE));
  assert.equal(subject.shopifyProductRef, row._id, "the reference is kept");
  assert.equal(await findShopifyProductForWorkspace(WS_A, row._id), null);
  // AND THE GENERATOR ADDS NOTHING FROM IT. A subject built from an id alone
  // would be a claim about an item nobody can read.
  assert.equal(subjectGrounding(subject, null), null);
});

// ── changing the subject ─────────────────────────────────────────────────────

test("switching to a service CLEARS the product reference", async () => {
  await upsertProductPage(WS_A, [product("1")], "batch-1", NOW);
  const [row] = await listShopifyProducts(WS_A);

  await setMetaAdSettings(WS_A, PIPE, {
    subjectKind: "shopify_product",
    shopifyProductRef: row._id,
  });
  await setMetaAdSettings(WS_A, PIPE, {
    subjectKind: "service",
    shopifyProductRef: null,
    subjectLabel: "Kitchen fitting",
  });

  const stored = await findMetaAdPlan(WS_A, PIPE);
  // `$unset`, so the field is GONE rather than holding a stale id.
  const raw = await MetaAdPlan.collection.findOne({ workspaceId: WS_A, metaPipelineId: PIPE });
  assert.equal(Object.hasOwn(raw ?? {}, "shopifyProductRef"), false);

  const subject = subjectFromRow(stored);
  assert.equal(subject.kind, "service");
  assert.equal(subject.shopifyProductRef, null);
  assert.equal(subject.label, "Kitchen fitting");
});

test("SAVING THE COPY DOES NOT DISTURB THE SUBJECT", async () => {
  // The two go through different functions and must not clear each other.
  await upsertProductPage(WS_A, [product("1")], "batch-1", NOW);
  const [row] = await listShopifyProducts(WS_A);
  await setMetaAdSettings(WS_A, PIPE, {
    subjectKind: "shopify_product",
    shopifyProductRef: row._id,
  });

  await setMetaAdCreative(WS_A, PIPE, {
    primaryText: "Body",
    headline: "Head",
    description: "Desc",
    callToAction: "SHOP_NOW",
  });

  const subject = subjectFromRow(await findMetaAdPlan(WS_A, PIPE));
  assert.equal(subject.kind, "shopify_product");
  assert.equal(subject.shopifyProductRef, row._id);
});

test("AN AD WITH NO SUBJECT READS AS `unspecified` — the pre-phase-3 default", async () => {
  await setMetaAdCreative(WS_A, PIPE, {
    primaryText: "Body",
    headline: "Head",
    description: "Desc",
    callToAction: "LEARN_MORE",
  });
  const subject = subjectFromRow(await findMetaAdPlan(WS_A, PIPE));
  assert.equal(subject.kind, "unspecified");
  assert.equal(subjectGrounding(subject, null), null);
});

// ── tenancy ──────────────────────────────────────────────────────────────────

test("ONE WORKSPACE CANNOT RESOLVE ANOTHER'S PRODUCT BY ID", async () => {
  // The reference arrives in a request body, so it is checked against a
  // workspace-scoped read rather than trusted — a document id is never an
  // authorization check.
  await upsertProductPage(WS_A, [product("1")], "batch-1", NOW);
  const [row] = await listShopifyProducts(WS_A);

  assert.ok(await findShopifyProductForWorkspace(WS_A, row._id));
  assert.equal(await findShopifyProductForWorkspace(WS_B, row._id), null);
});

test("two workspaces selecting the SAME store's product hold different references", async () => {
  // The same Shopify product id in two workspaces is two rows with two ids —
  // which is what stops one workspace's selection resolving in the other.
  await upsertProductPage(WS_A, [product("1")], "batch-1", NOW);
  await upsertProductPage(WS_B, [product("1")], "batch-1", NOW);

  const [a] = await listShopifyProducts(WS_A);
  const [b] = await listShopifyProducts(WS_B);
  assert.notEqual(a._id, b._id);
  assert.equal(a.shopifyProductId, b.shopifyProductId);

  assert.equal(await findShopifyProductForWorkspace(WS_A, b._id), null);
});

test("one workspace's ad subject is invisible to another", async () => {
  await setMetaAdSettings(WS_A, PIPE, { subjectKind: "service", subjectLabel: "A's service" });
  assert.equal(await findMetaAdPlan(WS_B, PIPE), null);
});
