import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { ShopifyProduct, ShopifyConnection } from "../models";
import { connectMongo } from "../mongo";
import {
  upsertProductPage,
  deleteProductsNotInBatch,
  listShopifyProducts,
  countShopifyProducts,
  deleteShopifyProductsForWorkspace,
} from "./shopify-products";
import {
  storeExchangedTokens,
  findShopifyConnection,
  recordShopifySyncSuccess,
  recordShopifySyncFailure,
} from "./shopify-connections";
import { encryptTokenSet } from "../../shopify/credentials";
import { syncShopifyProducts } from "../../shopify/sync";
import { normalizeProduct, type NormalizedProduct } from "../../shopify/products";
import { deleteWorkspaceCascade } from "../cascade";

// ─────────────────────────────────────────────────────────────────────────────
// THE PRODUCT SYNC AGAINST A REAL `mongod`.
//
// The properties below are facts about the DATABASE rather than about the code
// that calls it, so a mocked model would prove the mock:
//
//  · the unique index is what stops one store's product id colliding with
//    another store's — and `autoIndex` is off, so only `syncIndexes()` makes
//    "the schema declares one" and "a duplicate is refused" the same claim;
//  · an upsert KEEPING the row's `_id` is a round-trip fact, and Phase 3's
//    product selector will depend on it;
//  · `$unset` vs `$set: null` is invisible to a mock and is how a price removed
//    in Shopify survives forever in our copy;
//  · isolation is a claim about what a query returns WHEN ANOTHER TENANT'S ROWS
//    ARE PHYSICALLY PRESENT. Every isolation test seeds BOTH workspaces, most
//    of them with the SAME Shopify product id.
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;

const WS_A = "ws-alpha";
const WS_B = "ws-beta";
const USER = "user-one";
const BATCH = "batch-1";
const NOW = new Date("2026-09-22T10:00:00Z");

const KEYS = `1:${Buffer.alloc(32, 7).toString("base64")}`;

before(async () => {
  process.env.TOKEN_ENCRYPTION_KEYS = KEYS;
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await Promise.all([ShopifyProduct.syncIndexes(), ShopifyConnection.syncIndexes()]);
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([ShopifyProduct.deleteMany({}), ShopifyConnection.deleteMany({})]);
});

function product(id: string, over: Partial<NormalizedProduct> = {}): NormalizedProduct {
  return {
    shopifyProductId: `gid://shopify/Product/${id}`,
    title: `Product ${id}`,
    description: "A description.",
    handle: `product-${id}`,
    productUrl: `https://shop.example.com/products/product-${id}`,
    priceMinMicros: 19_990_000,
    priceMaxMicros: 29_990_000,
    currencyCode: "GBP",
    images: [{ url: `https://cdn.example.com/${id}.jpg`, altText: "front" }],
    status: "ACTIVE",
    totalInventory: 5,
    availableForAds: true,
    ...over,
  };
}

function connect(workspaceId: string, shopDomain: string) {
  const now = NOW;
  return storeExchangedTokens({
    workspaceId,
    shopDomain,
    tokens: encryptTokenSet(
      { accessToken: "shpat_secret", refreshToken: "shprt_refresh", expiresIn: 3600, refreshTokenExpiresIn: 7_776_000, scopes: ["read_products"] },
      workspaceId,
      now,
    ),
    scopes: ["read_products"],
    connectedByUserId: USER,
    now,
  });
}

// ── the index is really built ────────────────────────────────────────────────

test("the duplicate refusal is the DATABASE's, and the TENANT LEADS the key", async () => {
  const indexes = await ShopifyProduct.collection.indexes();
  const unique = indexes.find((index) => index.unique);
  assert.ok(unique, "shopify_products must carry a unique index");
  // Without `workspaceId` first, two workspaces connecting the SAME store would
  // collide on one row — the cross-workspace leak invariant 5 forbids.
  assert.deepEqual(Object.keys(unique.key), ["workspaceId", "shopifyProductId"]);
  for (const index of indexes) {
    if (Object.keys(index.key)[0] === "_id") continue;
    assert.equal(Object.keys(index.key)[0], "workspaceId", `${index.name} must lead with the tenant`);
  }
});

// ── a successful sync, written and read back ─────────────────────────────────

test("A SUCCESSFUL SYNC round-trips every field", async () => {
  await upsertProductPage(WS_A, [product("1")], BATCH, NOW);
  const [row] = await listShopifyProducts(WS_A);

  assert.equal(row.shopifyProductId, "gid://shopify/Product/1");
  assert.equal(row.title, "Product 1");
  assert.equal(row.description, "A description.");
  assert.equal(row.handle, "product-1");
  assert.equal(row.productUrl, "https://shop.example.com/products/product-1");
  assert.equal(row.priceMinMicros, 19_990_000);
  assert.equal(row.currencyCode, "GBP");
  assert.equal(row.images.length, 1);
  assert.equal(row.images[0].url, "https://cdn.example.com/1.jpg");
  assert.equal(row.status, "ACTIVE");
  assert.equal(row.availableForAds, true);
  assert.equal(row.syncBatchId, BATCH);
});

test("A RE-SYNC UPDATES IN PLACE AND KEEPS THE ROW'S `_id`", async () => {
  // Phase 3's product selector will reference these rows. A sync that minted a
  // new id for an unchanged product would silently break every selection a
  // merchant had made.
  await upsertProductPage(WS_A, [product("1")], "batch-1", NOW);
  const first = await listShopifyProducts(WS_A);

  await upsertProductPage(WS_A, [product("1", { title: "Renamed" })], "batch-2", NOW);
  const second = await listShopifyProducts(WS_A);

  assert.equal(second.length, 1);
  assert.equal(second[0]._id, first[0]._id);
  assert.equal(second[0].title, "Renamed");
  assert.equal(second[0].syncBatchId, "batch-2");
  assert.equal(second[0].createdAt.getTime(), first[0].createdAt.getTime());
});

test("A FIELD REMOVED IN SHOPIFY IS CLEARED, not left behind", async () => {
  // `$set: { field: undefined }` is SILENTLY DROPPED by Mongo, so a price the
  // merchant deleted would otherwise survive forever in our copy.
  await upsertProductPage(WS_A, [product("1")], "batch-1", NOW);
  await upsertProductPage(
    WS_A,
    [product("1", { priceMinMicros: null, priceMaxMicros: null, currencyCode: null, description: null })],
    "batch-2",
    NOW,
  );

  const raw = await ShopifyProduct.collection.findOne({ workspaceId: WS_A });
  assert.equal(Object.hasOwn(raw ?? {}, "priceMinMicros"), false);
  assert.equal(Object.hasOwn(raw ?? {}, "currencyCode"), false);
  assert.equal(Object.hasOwn(raw ?? {}, "description"), false);
});

test("THE NEXT SYNC RECOMPUTES `availableForAds` ON AN EXISTING ROW", async () => {
  // THE BACKFILL, AND THE WHOLE OF IT. Rows synced under the old eligibility
  // rule are stored `availableForAds: false`; the field is written with `$set`
  // rather than `$setOnInsert`, so the next ordinary sync rewrites the verdict
  // on every row it touches. There is no migration to run and nothing is
  // deleted — and it only happens when a sync is actually asked for.
  await upsertProductPage(WS_A, [product("1", { availableForAds: false })], "batch-1", NOW);
  const stale = await listShopifyProducts(WS_A);
  assert.equal(stale[0].availableForAds, false);
  assert.equal((await countShopifyProducts(WS_A)).available, 0);

  await upsertProductPage(WS_A, [product("1", { availableForAds: true })], "batch-2", NOW);

  const fresh = await listShopifyProducts(WS_A);
  assert.equal(fresh.length, 1, "the backfill must update, never duplicate");
  assert.equal(fresh[0]._id, stale[0]._id, "the row keeps its id, so selections survive");
  assert.equal(fresh[0].availableForAds, true);
  assert.equal((await countShopifyProducts(WS_A)).available, 1);
  // The picker's own read now returns it.
  assert.equal((await listShopifyProducts(WS_A, { availableOnly: true })).length, 1);
});

test("a page of many products is written in one call", async () => {
  const many = Array.from({ length: 120 }, (_, i) => product(String(i)));
  const result = await upsertProductPage(WS_A, many, BATCH, NOW);
  assert.equal(result.written, 120);
  assert.equal((await countShopifyProducts(WS_A)).total, 120);
});

test("an empty page writes nothing rather than erroring", async () => {
  assert.deepEqual(await upsertProductPage(WS_A, [], BATCH, NOW), { written: 0 });
});

// ── pagination, end to end through the repository ────────────────────────────

test("A MULTI-PAGE SYNC PERSISTS EVERY PAGE and then removes what is gone", async () => {
  // Seed a product from an earlier run that the store no longer lists.
  await upsertProductPage(WS_A, [product("old")], "batch-0", NOW);

  const pages = [
    { nodes: [rawNode("1"), rawNode("2")], hasNextPage: true, endCursor: "c1" },
    { nodes: [rawNode("3")], hasNextPage: false, endCursor: "c2" },
  ];
  let index = 0;

  const outcome = await syncShopifyProducts(
    { workspaceId: WS_A, syncBatchId: "batch-1", now: NOW },
    {
      fetchPage: async () => ({ ok: true, value: pages[index++] }),
      upsertPage: upsertProductPage,
      deleteNotInBatch: deleteProductsNotInBatch,
    },
  );

  assert.equal(outcome.ok && outcome.pages, 2);
  assert.equal(outcome.ok && outcome.complete, true);
  assert.equal(outcome.ok && outcome.removed, 1, "the stale product is gone");

  const titles = (await listShopifyProducts(WS_A)).map((row) => row.title);
  assert.deepEqual(titles, ["Product 1", "Product 2", "Product 3"]);
});

test("A PARTIAL SYNC KEEPS THE STALE ROWS — one failed page is not a deletion", async () => {
  await upsertProductPage(WS_A, [product("old")], "batch-0", NOW);

  const outcome = await syncShopifyProducts(
    { workspaceId: WS_A, syncBatchId: "batch-1", now: NOW },
    {
      fetchPage: async ({ after }) =>
        after === null
          ? { ok: true, value: { nodes: [rawNode("1")], hasNextPage: true, endCursor: "c1" } }
          : {
              ok: false,
              code: "credential",
              classified: {
                code: "network",
                message: "unreachable",
                requiresReconnect: false,
                retryable: true,
              },
              message: "unreachable",
            },
      upsertPage: upsertProductPage,
      deleteNotInBatch: deleteProductsNotInBatch,
    },
  );

  assert.equal(outcome.ok, false);
  const ids = (await listShopifyProducts(WS_A)).map((row) => row.shopifyProductId);
  // The new page landed AND the old row survived. Deleting it would have wiped
  // a merchant's catalogue because one request timed out.
  assert.equal(ids.length, 2);
  assert.ok(ids.includes("gid://shopify/Product/old"));
});

function rawNode(id: string) {
  return {
    id: `gid://shopify/Product/${id}`,
    title: `Product ${id}`,
    handle: `product-${id}`,
    description: "A description.",
    status: "ACTIVE",
    onlineStoreUrl: `https://shop.example.com/products/product-${id}`,
    totalInventory: 3,
    featuredImage: { url: `https://cdn.example.com/${id}.jpg`, altText: null },
    images: { nodes: [] },
    priceRangeV2: {
      minVariantPrice: { amount: "10.00", currencyCode: "GBP" },
      maxVariantPrice: { amount: "10.00", currencyCode: "GBP" },
    },
  };
}

test("the normaliser and the repository agree on the stored shape", async () => {
  const normalized = normalizeProduct(rawNode("1"));
  assert.ok(normalized);
  await upsertProductPage(WS_A, [normalized], BATCH, NOW);
  const [row] = await listShopifyProducts(WS_A);
  assert.equal(row.shopifyProductId, normalized.shopifyProductId);
  assert.equal(row.priceMinMicros, 10_000_000);
});

// ── tenancy isolation, with BOTH tenants' rows present ───────────────────────

test("TWO WORKSPACES MAY HOLD THE SAME SHOPIFY PRODUCT ID without colliding", async () => {
  // The realistic case for this: the same store connected to two businesses.
  // Without the tenant in the unique key the second write would fail or
  // overwrite the first.
  await upsertProductPage(WS_A, [product("1", { title: "A's copy" })], BATCH, NOW);
  await upsertProductPage(WS_B, [product("1", { title: "B's copy" })], BATCH, NOW);

  assert.equal((await listShopifyProducts(WS_A))[0].title, "A's copy");
  assert.equal((await listShopifyProducts(WS_B))[0].title, "B's copy");
  assert.equal(await ShopifyProduct.countDocuments({}), 2);
});

test("one workspace cannot READ another's products", async () => {
  await upsertProductPage(WS_A, [product("1"), product("2")], BATCH, NOW);
  await upsertProductPage(WS_B, [product("3")], BATCH, NOW);

  assert.equal((await listShopifyProducts(WS_A)).length, 2);
  assert.equal((await listShopifyProducts(WS_B)).length, 1);
  assert.deepEqual(await countShopifyProducts(WS_B), { total: 1, available: 1 });
});

test("ONE WORKSPACE'S SYNC CANNOT DELETE ANOTHER'S PRODUCTS", async () => {
  await upsertProductPage(WS_A, [product("1")], "batch-a", NOW);
  await upsertProductPage(WS_B, [product("2")], "batch-b", NOW);

  // A's run completes with a batch id B's rows do not carry.
  const removed = await deleteProductsNotInBatch(WS_A, "batch-a");
  assert.equal(removed, 0);
  assert.equal((await listShopifyProducts(WS_B)).length, 1, "B's products must survive");

  // And a fresh A run deletes only A's stale rows.
  await upsertProductPage(WS_A, [product("9")], "batch-a2", NOW);
  assert.equal(await deleteProductsNotInBatch(WS_A, "batch-a2"), 1);
  assert.equal((await listShopifyProducts(WS_B)).length, 1);
});

test("one workspace's UPSERT cannot overwrite another's row", async () => {
  await upsertProductPage(WS_A, [product("1", { title: "A" })], BATCH, NOW);
  await upsertProductPage(WS_B, [product("1", { title: "B" })], BATCH, NOW);
  await upsertProductPage(WS_B, [product("1", { title: "B updated" })], BATCH, NOW);
  assert.equal((await listShopifyProducts(WS_A))[0].title, "A");
});

test("the workspace delete removes ONE workspace's products and only that one", async () => {
  await upsertProductPage(WS_A, [product("1")], BATCH, NOW);
  await upsertProductPage(WS_B, [product("2")], BATCH, NOW);

  assert.equal(await deleteShopifyProductsForWorkspace(WS_A), 1);
  assert.equal((await listShopifyProducts(WS_A)).length, 0);
  assert.equal((await listShopifyProducts(WS_B)).length, 1);
});

test("the WORKSPACE CASCADE takes the products with the connection", async () => {
  await connect(WS_A, "store-a.myshopify.com");
  await upsertProductPage(WS_A, [product("1"), product("2")], BATCH, NOW);
  await connect(WS_B, "store-b.myshopify.com");
  await upsertProductPage(WS_B, [product("3")], BATCH, NOW);

  const result = await deleteWorkspaceCascade(WS_A);
  assert.equal(result.removed.shopify_products, 2);
  assert.equal(result.removed.shopify_connections, 1);
  assert.equal((await listShopifyProducts(WS_B)).length, 1, "B is untouched");
  assert.ok(await findShopifyConnection(WS_B));
});

// ── sync status and error persistence ────────────────────────────────────────

test("A COMPLETE SYNC RECORDS SUCCESS and moves the synced-at timestamp", async () => {
  await connect(WS_A, "store-a.myshopify.com");
  await recordShopifySyncSuccess({
    workspaceId: WS_A,
    complete: true,
    productCount: 12,
    pageCount: 2,
    now: NOW,
  });

  const row = await findShopifyConnection(WS_A);
  assert.equal(row?.lastSyncStatus, "success");
  assert.equal(row?.lastSyncProductCount, 12);
  assert.equal(row?.lastSyncPageCount, 2);
  assert.equal(row?.lastProductSyncAt?.getTime(), NOW.getTime());
});

test("A PARTIAL SYNC IS NOT REPORTED AS SUCCESS, and does not move the timestamp", async () => {
  // Only a complete run is authoritative — it is the only one allowed to
  // delete, so it is the only one whose timestamp may claim the catalogue is
  // current.
  await connect(WS_A, "store-a.myshopify.com");
  await recordShopifySyncSuccess({
    workspaceId: WS_A,
    complete: false,
    productCount: 5,
    pageCount: 1,
    now: NOW,
  });

  const row = await findShopifyConnection(WS_A);
  assert.equal(row?.lastSyncStatus, "partial");
  assert.equal(row?.lastProductSyncAt ?? null, null);
});

test("A FAILED SYNC RECORDS ITS CODE and leaves the last good data alone", async () => {
  await connect(WS_A, "store-a.myshopify.com");
  await upsertProductPage(WS_A, [product("1")], BATCH, NOW);
  await recordShopifySyncSuccess({
    workspaceId: WS_A,
    complete: true,
    productCount: 1,
    pageCount: 1,
    now: NOW,
  });

  const later = new Date("2026-09-23T10:00:00Z");
  await recordShopifySyncFailure({
    workspaceId: WS_A,
    code: "network",
    message: "Shopify could not be reached just now.",
    now: later,
  });

  const row = await findShopifyConnection(WS_A);
  assert.equal(row?.lastSyncStatus, "failed");
  assert.equal(row?.lastSyncErrorCode, "network");
  assert.match(row?.lastSyncErrorMessage ?? "", /could not be reached/);
  // THE LAST GOOD DATA SURVIVES. A failed read is never a finding: clearing
  // either the timestamp or the rows would turn an outage into data loss.
  assert.equal(row?.lastProductSyncAt?.getTime(), NOW.getTime());
  assert.equal((await listShopifyProducts(WS_A)).length, 1);
  // And the connection is NOT degraded by a transient failure.
  assert.equal(row?.status, "connected");
});

test("a later success CLEARS the recorded failure", async () => {
  await connect(WS_A, "store-a.myshopify.com");
  await recordShopifySyncFailure({
    workspaceId: WS_A,
    code: "network",
    message: "unreachable",
    now: NOW,
  });
  await recordShopifySyncSuccess({
    workspaceId: WS_A,
    complete: true,
    productCount: 3,
    pageCount: 1,
    now: NOW,
  });

  const row = await findShopifyConnection(WS_A);
  assert.equal(row?.lastSyncStatus, "success");
  // `$unset`, so the field is GONE rather than holding a stale value.
  assert.equal(row?.lastSyncErrorCode ?? null, null);
  assert.equal(row?.lastSyncErrorMessage ?? null, null);
});

test("ONE WORKSPACE'S SYNC STATUS CANNOT BE WRITTEN BY ANOTHER", async () => {
  await connect(WS_A, "store-a.myshopify.com");
  await connect(WS_B, "store-b.myshopify.com");

  await recordShopifySyncFailure({
    workspaceId: WS_A,
    code: "invalid_grant",
    message: "revoked",
    now: NOW,
  });

  const beta = await findShopifyConnection(WS_B);
  assert.equal(beta?.lastSyncStatus, "idle");
  assert.equal(beta?.lastSyncErrorCode ?? null, null);
});

test("recording against a workspace with no connection reports false", async () => {
  assert.equal(
    await recordShopifySyncFailure({ workspaceId: WS_B, code: "network", message: "x", now: NOW }),
    false,
  );
});

// ── no credential leakage ────────────────────────────────────────────────────

test("NO PRODUCT ROW CARRIES CREDENTIAL MATERIAL", async () => {
  await connect(WS_A, "store-a.myshopify.com");
  await upsertProductPage(WS_A, [product("1")], BATCH, NOW);

  const rows = await ShopifyProduct.collection.find({ workspaceId: WS_A }).toArray();
  const serialised = JSON.stringify(rows);
  for (const denied of ["shpat_", "accessToken", "ciphertext", "keyVersion", "X-Shopify"]) {
    assert.equal(serialised.includes(denied), false, `product rows leaked ${denied}`);
  }
});

test("the stored sync error is OUR sentence, never a provider payload", async () => {
  await connect(WS_A, "store-a.myshopify.com");
  await recordShopifySyncFailure({
    workspaceId: WS_A,
    code: "invalid_grant",
    message: "This store's connection is no longer valid.",
    now: NOW,
  });
  const row = await findShopifyConnection(WS_A);
  assert.doesNotMatch(row?.lastSyncErrorMessage ?? "", /https?:\/\//);
  assert.doesNotMatch(row?.lastSyncErrorMessage ?? "", /shpat_|token/i);
});
