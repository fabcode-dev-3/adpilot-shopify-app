import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { connectMongo } from "./mongo";
import { AuditLog, JobRun, ShopifyConnection, ShopifyProduct, Workspace, WorkspaceUsage } from "./models";
import { ensureInstalled } from "../shopify-auth/install";
import { handleShopifyWebhook, productGidFromPayload, productRefreshJobKey } from "../shopify-auth/webhooks";
import type { ShopSession } from "../shopify-auth/session";
import { TEST_APP, webhookHmac } from "../shopify-auth/test-helpers";
import { MemoryRateLimitStore } from "../queue/rate-limit";
import type { EnqueueResult } from "../queue/enqueue";
import type { ShopifyProductRefreshPayload, ShopifyProductSyncPayload } from "../queue/payload";
import { parseJobPayload, JobPayloadError } from "../queue/payload";
import { refreshOneProduct } from "../queue/handlers/shopify-product-refresh";
import { installSyncBatchId, shouldQueueInstallSync } from "../shopify-auth/initial-sync";
import { recordShopifySyncSuccess, claimProductSyncLock, releaseProductSyncLock } from "./repo/shopify-connections";
import { shopifyProductSyncHandler } from "../queue/handlers/shopify-product-sync";
import { isTerminalFailure } from "../queue/retry";
import { upsertProductPage, deleteProductsNotInBatch, listShopifyProducts } from "./repo/shopify-products";
import { syncShopifyProducts } from "../shopify/sync";
import { parseSingleProduct } from "../shopify/api";
import { normalizeProduct } from "../shopify/products";
import { loadShopifySyncView } from "../ui/shopify-sync-view";

// ─────────────────────────────────────────────────────────────────────────────
// PHASE 5 (S10): the automatic first import, the products/* webhooks, the single-product
// refresh, and the race between a webhook refresh and a running full sync. Against a
// real in-memory mongod and a fake Shopify (token endpoint + Admin GraphQL). No real
// Shopify, Redis or network.
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;

const SHOP_A = "shop-a.myshopify.com";
const SHOP_B = "shop-b.myshopify.com";
const GID = (n: string) => `gid://shopify/Product/${n}`;

let issued = 0;

/** Product nodes the fake Admin API answers `product(id:)` with. `null` = deleted in Shopify. */
let productsInShopify: Record<string, Record<string, unknown> | null> = {};

function productNode(n: string, extra: Record<string, unknown> = {}) {
  return {
    id: GID(n),
    title: `Product ${n}`,
    handle: `product-${n}`,
    description: "A description.",
    status: "ACTIVE",
    onlineStoreUrl: `https://shop-a.example.com/products/product-${n}`,
    onlineStorePreviewUrl: null,
    totalInventory: 5,
    featuredImage: { url: `https://cdn.example.com/${n}.jpg`, altText: null },
    images: { nodes: [{ url: `https://cdn.example.com/${n}.jpg`, altText: null }] },
    priceRangeV2: {
      minVariantPrice: { amount: "10.00", currencyCode: "USD" },
      maxVariantPrice: { amount: "10.00", currencyCode: "USD" },
    },
    ...extra,
  };
}

function fakeShopify() {
  const state = { productQueries: [] as string[] };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    if (u.pathname === "/admin/oauth/access_token") {
      issued += 1;
      return json(200, {
        access_token: `fake-access-${issued}`,
        refresh_token: `fake-refresh-${issued}`,
        expires_in: 3600,
        refresh_token_expires_in: 7_776_000,
        scope: "read_products",
      });
    }
    if (u.pathname.endsWith("/graphql.json")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { query: string; variables?: { id?: string } };
      if (body.query.includes("product(id:")) {
        const id = body.variables?.id ?? "";
        state.productQueries.push(id);
        return json(200, { data: { product: id in productsInShopify ? productsInShopify[id] : null } });
      }
      return json(200, {
        data: { shop: { name: "Shop", currencyCode: "USD", primaryDomain: { url: `https://${u.hostname}` } } },
      });
    }
    return json(404, {});
  }) as typeof fetch;
  return { state, fetchImpl };
}

function session(shop: string): ShopSession {
  return { shop, staffUserId: "42", sessionId: "sid", expiresAt: new Date(Date.now() + 60_000), idToken: "fake.id.token" };
}

const MODELS = [Workspace, ShopifyConnection, ShopifyProduct, AuditLog, JobRun, WorkspaceUsage];

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  process.env.SHOPIFY_API_KEY = TEST_APP.apiKey;
  process.env.SHOPIFY_API_SECRET = TEST_APP.apiSecret;
  process.env.SHOPIFY_API_VERSION = TEST_APP.apiVersion;
  process.env.TOKEN_ENCRYPTION_KEYS = `1:${randomBytes(32).toString("base64")}`;
  delete process.env.REDIS_URL;
  await connectMongo();
  await Promise.all(MODELS.map((m) => m.syncIndexes()));
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

let limits = new MemoryRateLimitStore();

beforeEach(async () => {
  limits = new MemoryRateLimitStore();
  productsInShopify = {};
  await Promise.all(MODELS.map((m) => m.collection.deleteMany({})));
});

function syncSpy(mode: { next: "enqueued" | "duplicate" | "down" }) {
  const calls: ShopifyProductSyncPayload[] = [];
  const enqueueSync = async (p: ShopifyProductSyncPayload): Promise<EnqueueResult> => {
    calls.push(p);
    if (mode.next === "enqueued") return { enqueued: true, jobId: `j-${p.jobKey}` };
    if (mode.next === "duplicate") return { enqueued: false, reason: "duplicate", jobId: `j-${p.jobKey}` };
    return { enqueued: false, reason: "queue_unavailable", message: "down" };
  };
  return { calls, enqueueSync };
}

async function install(shop: string, fake = fakeShopify(), spy = syncSpy({ next: "enqueued" })) {
  const r = await ensureInstalled(session(shop), { rateLimitStore: limits, fetchImpl: fake.fetchImpl, enqueueSync: spy.enqueueSync });
  assert.equal(r.ok, true);
  if (!r.ok) throw new Error("install failed");
  return { r, fake, spy };
}

const syncAudits = (workspaceId: string) =>
  AuditLog.find({ workspaceId, action: "connection.sync_requested" }).lean();

// ── the automatic first import (S10) ─────────────────────────────────────────

test("INSTALL QUEUES THE FIRST PRODUCT IMPORT, and reopening does not start a second", async () => {
  const spy = syncSpy({ next: "enqueued" });
  const { r } = await install(SHOP_A, fakeShopify(), spy);

  assert.equal(spy.calls.length, 1);
  const p = spy.calls[0];
  assert.equal(p.workspaceId, r.workspace._id);
  assert.equal(p.trigger, "initial");
  assert.equal(p.jobKey, installSyncBatchId(r.workspace));
  assert.equal(p.syncBatchId, p.jobKey, "the run id IS the job key");
  assert.equal(p.enqueuedByUserId, "42", "the staff sub (S6)");
  assert.equal(r.ok && r.initialSync.enqueued, true);
  // The payload the install built passes the queue's own parser.
  parseJobPayload("shopify.product_sync", p);

  const audits = await syncAudits(r.workspace._id);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].outcome, "success");

  // Reopen before any outcome is stored: the SAME run id is offered again, the queue
  // refuses it as a duplicate, and no second audit row is written.
  spy.calls.length = 0;
  const dup = syncSpy({ next: "duplicate" });
  await ensureInstalled(session(SHOP_A), { rateLimitStore: limits, fetchImpl: fakeShopify().fetchImpl, enqueueSync: dup.enqueueSync });
  assert.equal(dup.calls.length, 1);
  assert.equal(dup.calls[0].jobKey, p.jobKey);
  assert.equal((await syncAudits(r.workspace._id)).length, 1);

  // Once any outcome is stored, opening the app never queues an import again.
  await recordShopifySyncSuccess({ workspaceId: r.workspace._id, complete: true, productCount: 0, pageCount: 1, now: new Date() });
  const after = syncSpy({ next: "enqueued" });
  await ensureInstalled(session(SHOP_A), { rateLimitStore: limits, fetchImpl: fakeShopify().fetchImpl, enqueueSync: after.enqueueSync });
  assert.equal(after.calls.length, 0);
});

test("a queue that is DOWN at install is audited once, retried on the next open, and never breaks the install", async () => {
  const down = syncSpy({ next: "down" });
  const { r } = await install(SHOP_A, fakeShopify(), down);
  assert.equal(r.ok, true, "the install itself succeeds");
  assert.equal(r.ok && r.initialSync.enqueued, false);

  let audits = await syncAudits(r.workspace._id);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].outcome, "refused");

  // Next open, queue still down: tried again (same id), but no audit row per page load.
  const again = syncSpy({ next: "down" });
  await ensureInstalled(session(SHOP_A), { rateLimitStore: limits, fetchImpl: fakeShopify().fetchImpl, enqueueSync: again.enqueueSync });
  assert.equal(again.calls.length, 1);
  audits = await syncAudits(r.workspace._id);
  assert.equal(audits.length, 1);

  // Queue back: the recovery open enqueues it. Later opens are not audited (the queue
  // cannot reliably tell a re-add of a waiting job from a new one).
  const up = syncSpy({ next: "enqueued" });
  await ensureInstalled(session(SHOP_A), { rateLimitStore: limits, fetchImpl: fakeShopify().fetchImpl, enqueueSync: up.enqueueSync });
  assert.equal(up.calls.length, 1);
  assert.equal((await syncAudits(r.workspace._id)).length, 1, "still only the install-moment row");
});

test("shouldQueueInstallSync: no access or no read_products → never queued", () => {
  const ok = { accessTokenEnc: { v: 1 }, scopes: ["read_products"], lastSyncStatus: undefined } as never;
  assert.equal(shouldQueueInstallSync("installed", ok), true);
  assert.equal(shouldQueueInstallSync("installed", null), false);
  assert.equal(shouldQueueInstallSync("installed", { ...(ok as object), accessTokenEnc: undefined } as never), false);
  assert.equal(shouldQueueInstallSync("installed", { ...(ok as object), scopes: [] } as never), false);
  assert.equal(shouldQueueInstallSync("existing", { ...(ok as object), lastSyncStatus: "failed" } as never), false);
  assert.equal(shouldQueueInstallSync("reinstalled", { ...(ok as object), lastSyncStatus: "success" } as never), true,
    "a reinstall re-syncs: webhooks were not delivered while uninstalled");
});

test("the settings view TRACKS THE INSTALL'S IMPORT until an outcome is stored", async () => {
  const { r } = await install(SHOP_A);
  const view = await loadShopifySyncView(r.workspace, { batchId: null, enqueuedAt: null, now: new Date() });
  assert.equal(view.connected, true);
  if (!view.connected) return;
  assert.equal(view.trackedBatchId, installSyncBatchId(r.workspace));
  assert.equal(view.syncStatus.state, "queued", "no claim yet, inside the grace window");
  assert.equal(view.syncStatus.polling, true);
  assert.deepEqual(view.products, { total: 0, available: 0 });

  await recordShopifySyncSuccess({ workspaceId: r.workspace._id, complete: true, productCount: 0, pageCount: 1, now: new Date() });
  const later = await loadShopifySyncView(r.workspace, { batchId: null, enqueuedAt: null, now: new Date() });
  assert.equal(later.connected && later.trackedBatchId, null);
  // The response names no credential field.
  assert.doesNotMatch(JSON.stringify(later), /accessTokenEnc|refreshTokenEnc|fake-access|fake-refresh/);
});

// ── the single-product refresh ───────────────────────────────────────────────

test("A WEBHOOK REFRESH writes the product, keeps its _id on update, and never rewrites the batch id", async () => {
  const { r, fake } = await install(SHOP_A);
  const ws = r.workspace._id;
  const deps = { fetchImpl: fake.fetchImpl, rateLimitStore: limits };

  productsInShopify[GID("1")] = productNode("1");
  const created = await refreshOneProduct({ workspaceId: ws, shopifyProductId: GID("1"), now: new Date() }, deps);
  assert.deepEqual(created, { ok: true, outcome: "written", availableForAds: true });

  const first = await ShopifyProduct.findOne({ workspaceId: ws, shopifyProductId: GID("1") }).lean();
  assert.ok(first);
  assert.equal(first.syncBatchId, "webhook");
  assert.ok(first.webhookRefreshedAt instanceof Date);

  // A full sync then claims the row under its own batch…
  const n = normalizeProduct(productNode("1"));
  assert.ok(n);
  await upsertProductPage(ws, [n], "batch-1", new Date());
  // …and a later edit in the admin updates it in place without touching the batch.
  productsInShopify[GID("1")] = productNode("1", { title: "Renamed", status: "DRAFT" });
  const updated = await refreshOneProduct({ workspaceId: ws, shopifyProductId: GID("1"), now: new Date() }, deps);
  assert.deepEqual(updated, { ok: true, outcome: "written", availableForAds: false });

  const second = await ShopifyProduct.findOne({ workspaceId: ws, shopifyProductId: GID("1") }).lean();
  assert.ok(second);
  assert.equal(second._id, first._id, "the row keeps its _id — ads reference it");
  assert.equal(second.title, "Renamed");
  assert.equal(second.availableForAds, false);
  assert.equal(second.syncBatchId, "batch-1", "the running sync's bookkeeping is not rewritten");
});

test("a product Shopify no longer has is REMOVED; an unusable or mismatched node writes nothing", async () => {
  const { r, fake } = await install(SHOP_A);
  const ws = r.workspace._id;
  const deps = { fetchImpl: fake.fetchImpl, rateLimitStore: limits };

  productsInShopify[GID("2")] = productNode("2");
  await refreshOneProduct({ workspaceId: ws, shopifyProductId: GID("2"), now: new Date() }, deps);
  productsInShopify[GID("2")] = null;
  assert.deepEqual(
    await refreshOneProduct({ workspaceId: ws, shopifyProductId: GID("2"), now: new Date() }, deps),
    { ok: true, outcome: "removed", removed: 1 },
  );

  productsInShopify[GID("3")] = productNode("3", { title: "" });
  assert.deepEqual(
    await refreshOneProduct({ workspaceId: ws, shopifyProductId: GID("3"), now: new Date() }, deps),
    { ok: true, outcome: "skipped" },
  );
  productsInShopify[GID("4")] = productNode("5");
  assert.deepEqual(
    await refreshOneProduct({ workspaceId: ws, shopifyProductId: GID("4"), now: new Date() }, deps),
    { ok: true, outcome: "skipped" },
    "a node for a different id is never written under the id asked for",
  );
  assert.equal(await ShopifyProduct.countDocuments({ workspaceId: ws }), 0);
});

test("a malformed GID is refused BEFORE any request; a reply with no product key is a failure, not a deletion", async () => {
  const { r, fake } = await install(SHOP_A);
  const before = fake.state.productQueries.length;
  const bad = await refreshOneProduct(
    { workspaceId: r.workspace._id, shopifyProductId: "gid://shopify/Order/1", now: new Date() },
    { fetchImpl: fake.fetchImpl, rateLimitStore: limits },
  );
  assert.equal(bad.ok, false);
  assert.equal(fake.state.productQueries.length, before, "nothing was requested");

  assert.deepEqual(parseSingleProduct({ data: { product: null } }), { node: null });
  assert.throws(() => parseSingleProduct({ data: {} }), "missing key is NOT 'deleted'");
  assert.throws(() => parseSingleProduct({ errors: [{ message: "x" }] }));
  assert.throws(() => parseSingleProduct(null));
});

// ── the race: a webhook refresh during a full sync ───────────────────────────

test("A PRODUCT REFRESHED BY A WEBHOOK DURING A SYNC SURVIVES THAT SYNC'S CLEANUP", async () => {
  const { r, fake } = await install(SHOP_A);
  const ws = r.workspace._id;

  // An older run left two rows. The store still has 101 but not 102.
  const old = [normalizeProduct(productNode("101")), normalizeProduct(productNode("102"))].filter((x) => x !== null);
  await upsertProductPage(ws, old, "batch-0", new Date("2026-12-01T00:00:00Z"));

  const runStart = new Date("2026-12-04T10:00:00Z");
  let page = 0;
  const outcome = await syncShopifyProducts(
    { workspaceId: ws, syncBatchId: "batch-1", now: runStart },
    {
      fetchPage: async () => {
        page += 1;
        if (page === 1) {
          // While the walk is on page 1, the merchant creates 103 in the admin (on a page
          // the walk has already passed) and its webhook refresh lands.
          productsInShopify[GID("103")] = productNode("103");
          await refreshOneProduct(
            { workspaceId: ws, shopifyProductId: GID("103"), now: new Date("2026-12-04T10:00:05Z") },
            { fetchImpl: fake.fetchImpl, rateLimitStore: limits },
          );
          return { ok: true, value: { nodes: [productNode("101")], hasNextPage: false, endCursor: "c1" } };
        }
        throw new Error("unexpected page");
      },
      upsertPage: upsertProductPage,
      deleteNotInBatch: deleteProductsNotInBatch,
    },
  );

  assert.equal(outcome.ok && outcome.complete, true);
  assert.equal(outcome.ok && outcome.removed, 1, "only the product the store no longer has");
  const ids = (await listShopifyProducts(ws)).map((p) => p.shopifyProductId).sort();
  assert.deepEqual(ids, [GID("101"), GID("103")]);
});

test("a row refreshed BEFORE the run started is not protected — the run's cleanup still applies", async () => {
  const { r } = await install(SHOP_A);
  const ws = r.workspace._id;
  await ShopifyProduct.collection.insertOne({
    _id: "old-row" as never,
    workspaceId: ws,
    shopifyProductId: GID("stale"),
    title: "Stale",
    images: [],
    availableForAds: true,
    syncBatchId: "webhook",
    syncedAt: new Date("2026-12-01T00:00:00Z"),
    webhookRefreshedAt: new Date("2026-12-01T00:00:00Z"),
    createdAt: new Date("2026-12-01T00:00:00Z"),
  });
  const removed = await deleteProductsNotInBatch(ws, "batch-9", new Date("2026-12-04T10:00:00Z"));
  assert.equal(removed, 1);
});

// ── the products/* webhooks ──────────────────────────────────────────────────

function productWebhook(topic: string, body: unknown, shop = SHOP_A, eventId: string | null = "evt-uuid-1") {
  const rawBody = JSON.stringify(body);
  return { rawBody, hmac: webhookHmac(rawBody), topic, shop, eventId };
}

function refreshSpy(next: "enqueued" | "duplicate" | "down") {
  const calls: ShopifyProductRefreshPayload[] = [];
  const inline: string[] = [];
  return {
    calls,
    inline,
    deps: {
      enqueueProductRefresh: async (p: ShopifyProductRefreshPayload): Promise<EnqueueResult> => {
        calls.push(p);
        if (next === "enqueued") return { enqueued: true, jobId: "j" };
        if (next === "duplicate") return { enqueued: false, reason: "duplicate", jobId: "j" };
        return { enqueued: false, reason: "queue_not_configured", message: "no redis" };
      },
      refreshProductInline: async (i: { workspaceId: string; shopifyProductId: string }) => {
        inline.push(`${i.workspaceId}|${i.shopifyProductId}`);
        return { ok: true as const, outcome: "written" as const, availableForAds: true };
      },
    },
  };
}

test("products/update QUEUES a refresh keyed by the event id; a re-delivery is one job", async () => {
  const { r } = await install(SHOP_A);
  const spy = refreshSpy("enqueued");
  const res = await handleShopifyWebhook(
    productWebhook("products/update", { id: 123, admin_graphql_api_id: GID("123"), title: "ignored" }),
    TEST_APP.apiSecret,
    new Date(),
    spy.deps,
  );
  assert.deepEqual(res, { status: 200, handled: "product_refresh_queued" });
  assert.equal(spy.calls.length, 1);
  assert.equal(spy.calls[0].workspaceId, r.workspace._id);
  assert.equal(spy.calls[0].shopifyProductId, GID("123"));
  assert.equal(spy.calls[0].jobKey, "evt-evt-uuid-1");
  assert.equal(spy.calls[0].trigger, "webhook");
  parseJobPayload("shopify.product_refresh", spy.calls[0]);
  // Only the id was read: nothing from the body was written anywhere.
  assert.equal(await ShopifyProduct.countDocuments({}), 0);

  const dup = refreshSpy("duplicate");
  const again = await handleShopifyWebhook(
    productWebhook("products/update", { id: 123 }), TEST_APP.apiSecret, new Date(), dup.deps,
  );
  assert.deepEqual(again, { status: 200, handled: "product_refresh_already_queued" });
});

test("products/create with NO QUEUE refreshes inline, so an edit is never dropped", async () => {
  const { r } = await install(SHOP_A);
  const spy = refreshSpy("down");
  const res = await handleShopifyWebhook(
    productWebhook("products/create", { id: 77 }), TEST_APP.apiSecret, new Date(), spy.deps,
  );
  assert.deepEqual(res, { status: 200, handled: "product_written_inline" });
  assert.deepEqual(spy.inline, [`${r.workspace._id}|${GID("77")}`]);
});

test("products/delete removes the row for THAT shop only", async () => {
  const a = await install(SHOP_A);
  const b = await install(SHOP_B);
  const n = normalizeProduct(productNode("9"));
  assert.ok(n);
  await upsertProductPage(a.r.workspace._id, [n], "batch-1", new Date());
  await upsertProductPage(b.r.workspace._id, [n], "batch-1", new Date());

  const res = await handleShopifyWebhook(productWebhook("products/delete", { id: 9 }, SHOP_A), TEST_APP.apiSecret);
  assert.deepEqual(res, { status: 200, handled: "product_deleted" });
  assert.equal(await ShopifyProduct.countDocuments({ workspaceId: a.r.workspace._id }), 0);
  assert.equal(await ShopifyProduct.countDocuments({ workspaceId: b.r.workspace._id }), 1, "shop B untouched");
});

test("a FORGED products/* webhook is 401 and changes nothing; an unknown shop or an unreadable body is a 200 no-op", async () => {
  const { r } = await install(SHOP_A);
  const n = normalizeProduct(productNode("9"));
  assert.ok(n);
  await upsertProductPage(r.workspace._id, [n], "batch-1", new Date());

  const forged = { ...productWebhook("products/delete", { id: 9 }), hmac: webhookHmac("{}") };
  assert.equal((await handleShopifyWebhook(forged, TEST_APP.apiSecret)).status, 401);
  assert.equal(await ShopifyProduct.countDocuments({}), 1);

  const spy = refreshSpy("enqueued");
  const unknown = await handleShopifyWebhook(
    productWebhook("products/update", { id: 9 }, "nobody.myshopify.com"), TEST_APP.apiSecret, new Date(), spy.deps,
  );
  assert.deepEqual(unknown, { status: 200, handled: "product_unknown_shop" });
  const unreadable = await handleShopifyWebhook(
    productWebhook("products/update", { id: "not-a-number" }), TEST_APP.apiSecret, new Date(), spy.deps,
  );
  assert.deepEqual(unreadable, { status: 200, handled: "product_unreadable" });
  assert.equal(spy.calls.length, 0);
});

test("an UNINSTALLED shop's product webhooks do nothing", async () => {
  const { r } = await install(SHOP_A);
  await handleShopifyWebhook(productWebhook("app/uninstalled", {}), TEST_APP.apiSecret);
  const spy = refreshSpy("enqueued");
  const res = await handleShopifyWebhook(
    productWebhook("products/update", { id: 1 }), TEST_APP.apiSecret, new Date(), spy.deps,
  );
  assert.deepEqual(res, { status: 200, handled: "product_unknown_shop" });
  assert.equal(spy.calls.length, 0);
  assert.ok(r.workspace._id);
});

// ── pure helpers ─────────────────────────────────────────────────────────────

test("productGidFromPayload reads ONLY a valid product id", () => {
  assert.equal(productGidFromPayload(JSON.stringify({ admin_graphql_api_id: GID("5") })), GID("5"));
  assert.equal(productGidFromPayload(JSON.stringify({ id: 5 })), GID("5"));
  assert.equal(productGidFromPayload(JSON.stringify({ id: "5" })), GID("5"));
  assert.equal(productGidFromPayload(JSON.stringify({ admin_graphql_api_id: "gid://shopify/Order/5" })), null);
  assert.equal(productGidFromPayload(JSON.stringify({ id: -1 })), null);
  assert.equal(productGidFromPayload(JSON.stringify({ id: 1.5 })), null);
  assert.equal(productGidFromPayload("not json"), null);
});

test("productRefreshJobKey is a valid key segment; a bad event id falls back to a per-delivery key", () => {
  const now = new Date("2026-12-04T00:00:00Z");
  assert.equal(productRefreshJobKey("a1b2-c3", GID("5"), now), "evt-a1b2-c3");
  assert.equal(productRefreshJobKey("bad:id", GID("5"), now), `p-5-${now.getTime()}`);
  assert.equal(productRefreshJobKey(null, GID("5"), now), `p-5-${now.getTime()}`);
});

test("the shopify.product_refresh payload parser refuses a non-product id and a foreign trigger", () => {
  const base = {
    workspaceId: "6f1c2b3a-0000-4000-8000-000000000001",
    jobKey: "evt-1",
    enqueuedAt: new Date().toISOString(),
    enqueuedByUserId: null,
    trigger: "webhook",
  };
  parseJobPayload("shopify.product_refresh", { ...base, shopifyProductId: GID("1") });
  assert.throws(() => parseJobPayload("shopify.product_refresh", { ...base, shopifyProductId: "gid://shopify/Customer/1" }), JobPayloadError);
  assert.throws(() => parseJobPayload("shopify.product_refresh", { ...base, shopifyProductId: GID("1"), trigger: "manual" }), JobPayloadError);
});

// ── one full sync at a time per shop (found in the live run) ─────────────────

test("THE FULL-SYNC LOCK IS ATOMIC: of five concurrent claims exactly one wins; a stale lock is free again", async () => {
  const { r } = await install(SHOP_A);
  const ws = r.workspace._id;
  const now = new Date();
  const results = await Promise.all(
    ["a", "b", "c", "d", "e"].map((id) => claimProductSyncLock(ws, `run-${id}`, now, 60_000)),
  );
  assert.equal(results.filter(Boolean).length, 1);

  const holder = `run-${["a", "b", "c", "d", "e"][results.indexOf(true)]}`;
  assert.equal(await claimProductSyncLock(ws, holder, now, 60_000), true, "the same run may re-claim (a retry)");
  assert.equal(await claimProductSyncLock(ws, "run-other", now, 60_000), false);
  assert.equal(
    await claimProductSyncLock(ws, "run-other", new Date(now.getTime() + 61_000), 60_000),
    true,
    "a lock past its time is free, so a crashed worker cannot block syncs forever",
  );
  await releaseProductSyncLock(ws, "run-other");
  assert.equal(await claimProductSyncLock(ws, "run-z", now, 60_000), true);
});

test("A SECOND SYNC WHILE ONE IS WALKING WAITS (claim_held, retried) and touches nothing", async () => {
  const { r } = await install(SHOP_A);
  const ws = r.workspace._id;
  const n = normalizeProduct(productNode("1"));
  assert.ok(n);
  await upsertProductPage(ws, [n], "batch-running", new Date());
  assert.equal(await claimProductSyncLock(ws, "batch-running", new Date(), 60_000), true);

  const result = await shopifyProductSyncHandler({
    payload: {
      workspaceId: ws,
      jobKey: "batch-second",
      syncBatchId: "batch-second",
      trigger: "manual",
      enqueuedAt: new Date().toISOString(),
      enqueuedByUserId: "42",
    },
    workspace: r.workspace,
    connection: null,
    attempt: 1,
    now: new Date(),
  });
  assert.equal(result.ok, false);
  assert.deepEqual(!result.ok && result.failure, { kind: "claim_held" });
  assert.equal(isTerminalFailure({ kind: "claim_held" }), false, "it is retried, not dropped");
  // Nothing was deleted or rewritten by the refused run.
  const rows = await ShopifyProduct.find({ workspaceId: ws }).lean();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].syncBatchId, "batch-running");
  const conn = await ShopifyConnection.findOne({ workspaceId: ws }).lean();
  assert.equal(conn?.productSyncLockId, "batch-running", "the refused run did not release the holder's lock");
});
