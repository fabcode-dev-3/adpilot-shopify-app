import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { connectMongo } from "./mongo";
import { AuditLog, DeletionReceipt, JobRun, ShopifyConnection, Workspace, WorkspaceUsage } from "./models";
import { CASCADE_COLLECTIONS, eraseShop } from "./cascade";
import { findDeletionReceipts } from "./repo/deletion-receipts";
import { ensureInstalled, needsTokenExchange } from "../shopify-auth/install";
import { handleShopifyWebhook } from "../shopify-auth/webhooks";
import type { ShopSession } from "../shopify-auth/session";
import { withShopifyAccessToken, refreshShopifyCredentialNow } from "../shopify/credentials";
import { TEST_APP, webhookHmac } from "../shopify-auth/test-helpers";
import { MemoryRateLimitStore } from "../queue/rate-limit";
import type { WebhookDeps } from "../shopify-auth/webhooks";
import type { EnqueueResult } from "../queue/enqueue";
import type { ShopRedactPayload } from "../queue/payload";
import { authorizeJob } from "../queue/guard";
import { shopRedactHandler } from "../queue/handlers/shop-redact";
import { createShopifyTokenRefreshHandler } from "../queue/handlers/shopify-token-refresh";
import { findWorkspaceAnyState, listUninstalledBefore } from "./repo/workspaces";
import { listConnectionsWithRefreshExpiringBefore } from "./repo/shopify-connections";

// ─────────────────────────────────────────────────────────────────────────────
// Phase 2 tenant core against a REAL mongod (mongodb-memory-server, in-memory, local).
// Shopify is a fake fetch: no network call leaves this process. Fake keys only.
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;

const SHOP_A = "shop-a.myshopify.com";
const SHOP_B = "shop-b.myshopify.com";

/** Global so tokens from two fakes in one test never collide. */
let issuedTotal = 0;

/** A fake Shopify: token endpoint + Admin GraphQL. Counts calls; issues numbered tokens. */
function fakeShopify(opts: { refreshStatus?: number; refreshDelayMs?: number; exchangeStatus?: number } = {}) {
  const state = {
    exchanges: 0,
    refreshes: 0,
    graphql: 0,
    refreshTokensSeen: [] as string[],
    accessTokensSeen: [] as string[],
    issuedAccess: [] as string[],
    issuedRefresh: [] as string[],
  };
  const issue = () => {
    issuedTotal += 1;
    state.issuedAccess.push(`fake-access-${issuedTotal}`);
    state.issuedRefresh.push(`fake-refresh-${issuedTotal}`);
    return {
      access_token: `fake-access-${issuedTotal}`,
      refresh_token: `fake-refresh-${issuedTotal}`,
      expires_in: 3600,
      refresh_token_expires_in: 7_776_000,
      scope: "read_products",
    };
  };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    if (u.pathname === "/admin/oauth/access_token") {
      const body = new URLSearchParams(String(init?.body ?? ""));
      if (body.get("grant_type") === "refresh_token") {
        state.refreshes += 1;
        state.refreshTokensSeen.push(body.get("refresh_token") ?? "");
        if (opts.refreshDelayMs) await new Promise((r) => setTimeout(r, opts.refreshDelayMs));
        const status = opts.refreshStatus ?? 200;
        return status === 200 ? json(200, issue()) : json(status, { error: "invalid_request" });
      }
      state.exchanges += 1;
      const status = opts.exchangeStatus ?? 200;
      return status === 200 ? json(200, issue()) : json(status, { error: "invalid_subject_token" });
    }
    if (u.pathname.endsWith("/graphql.json")) {
      state.graphql += 1;
      const headers = new Headers(init?.headers);
      state.accessTokensSeen.push(headers.get("X-Shopify-Access-Token") ?? "");
      const name = u.hostname === SHOP_A ? "Shop A" : "Shop B";
      return json(200, { data: { shop: { name, currencyCode: "USD", primaryDomain: { url: `https://${u.hostname}` } } } });
    }
    return json(404, {});
  }) as typeof fetch;
  return { state, fetchImpl };
}

function session(shop: string): ShopSession {
  return { shop, staffUserId: "42", sessionId: "sid", expiresAt: new Date(Date.now() + 60_000), idToken: "fake.id.token" };
}

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  process.env.SHOPIFY_API_KEY = TEST_APP.apiKey;
  process.env.SHOPIFY_API_SECRET = TEST_APP.apiSecret;
  process.env.SHOPIFY_API_VERSION = TEST_APP.apiVersion;
  process.env.TOKEN_ENCRYPTION_KEYS = `1:${randomBytes(32).toString("base64")}`;
  process.env.OAUTH_STATE_SECRET = randomBytes(24).toString("hex");
  await connectMongo();
  await Promise.all([Workspace, ShopifyConnection, AuditLog, JobRun, WorkspaceUsage, DeletionReceipt].map((m) => m.syncIndexes()));
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

// Phase 3: the install-time shop query is rate limited. Tests use an in-memory store
// instead of Redis; the cost ledger is the real MongoDB one (WorkspaceUsage, cleared below).
let limits = new MemoryRateLimitStore();

beforeEach(async () => {
  limits = new MemoryRateLimitStore();
  await Promise.all(
    [Workspace, ShopifyConnection, AuditLog, JobRun, WorkspaceUsage, DeletionReceipt].map((m) => m.collection.deleteMany({})),
  );
});

// ── install ────────────────────────────────────────────────────────────────

test("first open installs: one workspace, one exchange, encrypted tokens, shop details, audit", async () => {
  const fake = fakeShopify();
  const r = await ensureInstalled(session(SHOP_A), { rateLimitStore: limits, fetchImpl: fake.fetchImpl });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.installOutcome, "installed");
  assert.equal(r.exchanged, true);
  assert.equal(r.workspace.name, "Shop A");
  assert.equal(r.workspace.currencyCode, "USD");
  assert.equal(r.workspace.websiteUrl, "https://shop-a.myshopify.com");
  assert.equal(fake.state.exchanges, 1);
  assert.equal(fake.state.accessTokensSeen[0], fake.state.issuedAccess[0]);

  const raw = await ShopifyConnection.findOne({ workspaceId: r.workspace._id }).lean();
  assert.ok(raw);
  const serialized = JSON.stringify(raw);
  assert.equal(serialized.includes(fake.state.issuedAccess[0]), false, "access token stored in plaintext");
  assert.equal(serialized.includes(fake.state.issuedRefresh[0]), false, "refresh token stored in plaintext");
  assert.ok(raw.accessTokenExpiresAt && raw.refreshTokenExpiresAt);

  const audits = await AuditLog.find({ workspaceId: r.workspace._id }).lean();
  // Phase 5 (S10): the install also queues the first product import. There is no Redis
  // in this test, so that request is audited as refused (`queue_not_configured`); the
  // queued path is covered in lib/db/phase5-products.test.ts.
  assert.deepEqual(
    audits.map((a) => a.action),
    ["app.installed", "connection.sync_requested"],
  );
  assert.equal(audits[1].outcome, "refused");
  assert.equal(r.initialSync.enqueued, false);
});

test("a second open is cheap: no exchange, no shop query, same workspace", async () => {
  const fake = fakeShopify();
  const first = await ensureInstalled(session(SHOP_A), { rateLimitStore: limits, fetchImpl: fake.fetchImpl });
  const second = await ensureInstalled(session(SHOP_A), { rateLimitStore: limits, fetchImpl: fake.fetchImpl });
  assert.ok(first.ok && second.ok);
  if (!first.ok || !second.ok) return;
  assert.equal(second.installOutcome, "existing");
  assert.equal(second.exchanged, false);
  assert.equal(second.workspace._id, first.workspace._id);
  assert.equal(fake.state.exchanges, 1);
  assert.equal(fake.state.graphql, 1);
  assert.equal(await Workspace.countDocuments({ shopDomain: SHOP_A }), 1);
});

test("concurrent first opens create exactly one workspace", async () => {
  const fake = fakeShopify();
  const results = await Promise.all([1, 2, 3].map(() => ensureInstalled(session(SHOP_A), { rateLimitStore: limits, fetchImpl: fake.fetchImpl })));
  assert.ok(results.every((r) => r.ok));
  assert.equal(await Workspace.countDocuments({ shopDomain: SHOP_A }), 1);
  assert.equal(await ShopifyConnection.countDocuments({ shopDomain: SHOP_A }), 1);
});

test("an exchange rejected with 400 asks App Bridge for a fresh session; others fail plainly", async () => {
  const r400 = await ensureInstalled(session(SHOP_A), { rateLimitStore: limits, fetchImpl: fakeShopify({ exchangeStatus: 400 }).fetchImpl });
  assert.deepEqual(r400, { ok: false, reason: "retry_session" });
  const r500 = await ensureInstalled(session(SHOP_B), { rateLimitStore: limits, fetchImpl: fakeShopify({ exchangeStatus: 500 }).fetchImpl });
  assert.deepEqual(r500, { ok: false, reason: "exchange_failed" });
});

test("needsTokenExchange: missing, reauth-marked, revoked or near-expiry credentials re-exchange", () => {
  const now = new Date("2026-12-04T00:00:00Z");
  const env = { v: 1, iv: "x", tag: "x", ct: "x" };
  const healthy = {
    accessTokenEnc: env,
    refreshTokenEnc: env,
    refreshTokenExpiresAt: new Date(now.getTime() + 30 * 86_400_000),
    status: "connected",
  } as unknown as Parameters<typeof needsTokenExchange>[0];
  assert.equal(needsTokenExchange(null, now), true);
  assert.equal(needsTokenExchange(healthy, now), false);
  assert.equal(needsTokenExchange({ ...healthy!, needsReauthAt: now }, now), true);
  assert.equal(needsTokenExchange({ ...healthy!, status: "revoked" }, now), true);
  // A token the Admin API refused (401/404 → `invalid_grant`) or that cannot be decrypted is
  // replaced on the next open; any other recorded error is not a reason to exchange.
  assert.equal(needsTokenExchange({ ...healthy!, status: "error", lastErrorCode: "invalid_grant" }, now), true);
  assert.equal(needsTokenExchange({ ...healthy!, status: "error", lastErrorCode: "unauthenticated" }, now), true);
  assert.equal(needsTokenExchange({ ...healthy!, status: "error", lastErrorCode: "rate_limited" }, now), false);
  assert.equal(needsTokenExchange({ ...healthy!, refreshTokenExpiresAt: new Date(now.getTime() + 3_600_000) }, now), true);
  assert.equal(needsTokenExchange({ ...healthy!, accessTokenEnc: undefined }, now), true);
});

// ── credentials: refresh, lock, terminal failure ─────────────────────────────

async function installA() {
  const fake = fakeShopify();
  const r = await ensureInstalled(session(SHOP_A), { rateLimitStore: limits, fetchImpl: fake.fetchImpl });
  assert.ok(r.ok);
  return (r as { ok: true; workspace: { _id: string } }).workspace._id;
}

async function installAWithFake() {
  const fake = fakeShopify();
  const r = await ensureInstalled(session(SHOP_A), { rateLimitStore: limits, fetchImpl: fake.fetchImpl });
  assert.ok(r.ok);
  return { id: (r as { ok: true; workspace: { _id: string } }).workspace._id, installFake: fake };
}

const in2h = () => new Date(Date.now() + 2 * 3_600_000);

test("an expiring access token is refreshed once, and the NEW refresh token is the one used next", async () => {
  const { id, installFake } = await installAWithFake();
  const fake = fakeShopify();
  const call = (now: () => Date) =>
    withShopifyAccessToken(id, async (ctx) => ctx.accessToken, { fetchImpl: fake.fetchImpl, now });

  const first = await call(in2h);
  assert.deepEqual(first, { ok: true, value: fake.state.issuedAccess[0] });
  assert.equal(fake.state.refreshes, 1);
  assert.equal(fake.state.refreshTokensSeen[0], installFake.state.issuedRefresh[0]);

  // Still fresh at +2h: no second refresh.
  await call(in2h);
  assert.equal(fake.state.refreshes, 1);

  // Expired again at +4h: the refresh must present the token issued by the FIRST refresh.
  const in4h = () => new Date(Date.now() + 4 * 3_600_000);
  await call(in4h);
  assert.equal(fake.state.refreshes, 2);
  assert.equal(fake.state.refreshTokensSeen[1], fake.state.issuedRefresh[0], "the refresh did not present the newest refresh token");
});

test("concurrent callers share ONE refresh under the per-shop lock", async () => {
  const id = await installA();
  const fake = fakeShopify({ refreshDelayMs: 150 });
  const results = await Promise.all(
    [1, 2, 3, 4].map(() =>
      withShopifyAccessToken(id, async (ctx) => ctx.accessToken, {
        fetchImpl: fake.fetchImpl,
        now: in2h,
        sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
      }),
    ),
  );
  assert.equal(fake.state.refreshes, 1, "more than one refresh ran for one shop");
  assert.ok(results.every((r) => r.ok), JSON.stringify(results.map((r) => (r.ok ? "ok" : r.code))));
  const conn = await ShopifyConnection.findOne({ workspaceId: id }).lean();
  assert.equal(conn?.refreshLockId ?? null, null, "lock not released");
});

test("a terminal refresh failure destroys the envelopes, marks needs-reauth, audits, and the next open re-exchanges", async () => {
  const id = await installA();
  const dead = fakeShopify({ refreshStatus: 400 });
  const r = await withShopifyAccessToken(id, async () => "unreachable", { fetchImpl: dead.fetchImpl, now: in2h });
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.code, "needs_reauth");
  assert.equal(r.classified.requiresReconnect, true);

  const conn = await ShopifyConnection.findOne({ workspaceId: id }).lean();
  assert.ok(conn?.needsReauthAt);
  assert.equal(conn?.accessTokenEnc ?? null, null);
  assert.equal(conn?.refreshTokenEnc ?? null, null);
  assert.equal(await AuditLog.countDocuments({ workspaceId: id, action: "shopify.reauth_required" }), 1);

  const healthy = fakeShopify();
  const reopened = await ensureInstalled(session(SHOP_A), { rateLimitStore: limits, fetchImpl: healthy.fetchImpl });
  assert.ok(reopened.ok && reopened.exchanged);
  const after = await ShopifyConnection.findOne({ workspaceId: id }).lean();
  assert.equal(after?.needsReauthAt ?? null, null);
});

test("a transient refresh failure keeps the credential and reports retryable", async () => {
  const id = await installA();
  const flaky = fakeShopify({ refreshStatus: 503 });
  const r = await withShopifyAccessToken(id, async () => "x", { fetchImpl: flaky.fetchImpl, now: in2h });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.classified.retryable, true);
  const conn = await ShopifyConnection.findOne({ workspaceId: id }).lean();
  assert.ok(conn?.refreshTokenEnc, "a 503 destroyed the credential");
  assert.equal(conn?.needsReauthAt ?? null, null);
});

test("refreshShopifyCredentialNow forces a refresh even when the access token is fresh", async () => {
  const id = await installA();
  const fake = fakeShopify();
  const r = await refreshShopifyCredentialNow(id, { fetchImpl: fake.fetchImpl });
  assert.deepEqual(r, { ok: true });
  assert.equal(fake.state.refreshes, 1);
});

test("a ciphertext copied into another workspace's row does not decrypt there (AAD)", async () => {
  const fake = fakeShopify();
  const a = await ensureInstalled(session(SHOP_A), { rateLimitStore: limits, fetchImpl: fake.fetchImpl });
  const b = await ensureInstalled(session(SHOP_B), { rateLimitStore: limits, fetchImpl: fake.fetchImpl });
  assert.ok(a.ok && b.ok);
  if (!a.ok || !b.ok) return;
  const rowA = await ShopifyConnection.findOne({ workspaceId: a.workspace._id }).lean();
  await ShopifyConnection.updateOne({ workspaceId: b.workspace._id }, { $set: { accessTokenEnc: rowA?.accessTokenEnc } });

  const r = await withShopifyAccessToken(b.workspace._id, async (ctx) => ctx.accessToken, { fetchImpl: fake.fetchImpl });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "decrypt_failed");
});

test("each workspace's calls go to its own shop with its own token", async () => {
  const fake = fakeShopify();
  const a = await ensureInstalled(session(SHOP_A), { rateLimitStore: limits, fetchImpl: fake.fetchImpl });
  const b = await ensureInstalled(session(SHOP_B), { rateLimitStore: limits, fetchImpl: fake.fetchImpl });
  assert.ok(a.ok && b.ok);
  if (!a.ok || !b.ok) return;
  assert.equal(a.workspace.name, "Shop A");
  assert.equal(b.workspace.name, "Shop B");
  const ctxA = await withShopifyAccessToken(a.workspace._id, async (c) => `${c.shopDomain}|${c.accessToken}`);
  const ctxB = await withShopifyAccessToken(b.workspace._id, async (c) => `${c.shopDomain}|${c.accessToken}`);
  assert.ok(ctxA.ok && ctxB.ok);
  if (ctxA.ok && ctxB.ok) {
    assert.equal(ctxA.value.split("|")[0], SHOP_A);
    assert.equal(ctxB.value.split("|")[0], SHOP_B);
    assert.notEqual(ctxA.value.split("|")[1], ctxB.value.split("|")[1]);
  }
});

// ── webhooks, uninstall, erasure ─────────────────────────────────────────────

function hook(topic: string, shop: string, body: unknown = { shop_domain: shop }, forge = false) {
  const rawBody = JSON.stringify(body);
  return handleShopifyWebhook(
    { rawBody, hmac: forge ? webhookHmac(rawBody, "wrong-secret") : webhookHmac(rawBody), topic, shop },
    TEST_APP.apiSecret,
  );
}

test("a forged or missing HMAC is 401 and changes nothing; a bad shop header is 400", async () => {
  const id = await installA();
  assert.equal((await hook("app/uninstalled", SHOP_A, {}, true)).status, 401);
  const missing = await handleShopifyWebhook({ rawBody: "{}", hmac: null, topic: "app/uninstalled", shop: SHOP_A }, TEST_APP.apiSecret);
  assert.equal(missing.status, 401);
  const ws = await Workspace.findById(id).lean();
  assert.equal(ws?.uninstalledAt ?? null, null);
  assert.equal((await hook("app/uninstalled", "evil.example.com")).status, 400);
});

test("app/uninstalled marks the workspace and destroys the Shopify credential; repeat delivery is harmless", async () => {
  const id = await installA();
  const r = await hook("app/uninstalled", SHOP_A);
  assert.deepEqual(r, { status: 200, handled: "uninstalled" });
  const ws = await Workspace.findById(id).lean();
  assert.ok(ws?.uninstalledAt);
  const conn = await ShopifyConnection.findOne({ workspaceId: id }).lean();
  assert.equal(conn?.accessTokenEnc ?? null, null);
  assert.equal(conn?.refreshTokenEnc ?? null, null);
  assert.equal((await hook("app/uninstalled", SHOP_A)).status, 200);

  // After uninstall, no call can use a token.
  const call = await withShopifyAccessToken(id, async () => "x");
  assert.equal(call.ok, false);
});

test("reinstall before redaction keeps the workspace and runs a fresh exchange", async () => {
  const id = await installA();
  await hook("app/uninstalled", SHOP_A);
  const fake = fakeShopify();
  const r = await ensureInstalled(session(SHOP_A), { rateLimitStore: limits, fetchImpl: fake.fetchImpl });
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.installOutcome, "reinstalled");
  assert.equal(r.workspace._id, id);
  assert.equal(fake.state.exchanges, 1);
  assert.equal(await AuditLog.countDocuments({ workspaceId: id, action: "app.reinstalled" }), 1);
});

test("app/scopes_update records the granted scopes", async () => {
  const id = await installA();
  const r = await hook("app/scopes_update", SHOP_A, { current: ["read_products", "write_products"], previous: ["read_products"] });
  assert.equal(r.handled, "scopes_updated");
  const conn = await ShopifyConnection.findOne({ workspaceId: id }).lean();
  assert.deepEqual(conn?.scopes, ["read_products", "write_products"]);
});

test("customers/data_request and customers/redact answer 200 and audit without customer data", async () => {
  const id = await installA();
  const body = { shop_domain: SHOP_A, customer: { id: 1, email: "person@example.com" }, orders_requested: [1] };
  assert.equal((await hook("customers/data_request", SHOP_A, body)).status, 200);
  assert.equal((await hook("customers/redact", SHOP_A, body)).status, 200);
  const rows = await AuditLog.find({ workspaceId: id, action: /^compliance\./ }).lean();
  assert.equal(rows.length, 2);
  assert.equal(JSON.stringify(rows).includes("person@example.com"), false);
});

test("shop/redact on a reinstalled shop is refused and recorded", async () => {
  const id = await installA();
  const r = await hook("shop/redact", SHOP_A);
  assert.equal(r.handled, "shop_redact_skipped_reinstalled");
  assert.ok(await Workspace.findById(id).lean());
  assert.equal(await AuditLog.countDocuments({ workspaceId: id, action: "compliance.shop_redact_skipped" }), 1);
});

test("shop/redact after uninstall erases every workspace row and leaves only a non-identifying receipt", async () => {
  const id = await installA();
  // Rows in every other workspace-owned collection (written raw: only their presence matters).
  await JobRun.collection.insertOne({ workspaceId: id, jobType: "test", jobKey: "k1" });
  await WorkspaceUsage.collection.insertOne({ workspaceId: id, scope: "workspace", period: "2026-12" });
  const other = await ensureInstalled(session(SHOP_B), { rateLimitStore: limits, fetchImpl: fakeShopify().fetchImpl });
  assert.ok(other.ok);

  await hook("app/uninstalled", SHOP_A);
  const r = await hook("shop/redact", SHOP_A);
  assert.equal(r.handled, "shop_redact_erased");

  assert.equal(await Workspace.collection.countDocuments({ shopDomain: SHOP_A }), 0, "workspace row survived");
  // EVERY registered model with a workspaceId path, not a hand-picked list.
  for (const name of mongoose.modelNames()) {
    const m = mongoose.model(name);
    if (!m.schema.path("workspaceId")) continue;
    assert.equal(await m.collection.countDocuments({ workspaceId: id }), 0, `${m.collection.collectionName} still holds rows`);
  }
  // The other shop is untouched.
  assert.equal(await Workspace.countDocuments({ shopDomain: SHOP_B }), 1);
  assert.equal(await ShopifyConnection.countDocuments({ shopDomain: SHOP_B }), 1);

  const receipts = await findDeletionReceipts(SHOP_A);
  assert.equal(receipts.length, 1);
  const text = JSON.stringify(receipts[0]);
  assert.equal(text.includes(SHOP_A), false, "receipt names the shop");
  assert.equal(text.includes(id), false, "receipt names the workspace");

  // Repeat delivery: nothing left, no second receipt.
  assert.equal((await hook("shop/redact", SHOP_A)).handled, "shop_redact_nothing_to_erase");
  assert.equal((await findDeletionReceipts(SHOP_A)).length, 1);
});

test("eraseShop on an unknown shop does nothing", async () => {
  assert.deepEqual(await eraseShop("nobody.myshopify.com", "backstop"), { kind: "nothing_to_erase" });
});

// ── Phase 4: the queued erasure, the backstop and the refresh-token keeper ──

function hookWith(topic: string, shop: string, deps: WebhookDeps) {
  const rawBody = JSON.stringify({ shop_domain: shop });
  return handleShopifyWebhook({ rawBody, hmac: webhookHmac(rawBody), topic, shop }, TEST_APP.apiSecret, new Date(), deps);
}

test("shop/redact with the queue up ENQUEUES the erasure (ids only) and erases nothing inline; a re-delivery is one job", async () => {
  const id = await installA();
  await hook("app/uninstalled", SHOP_A);
  const seen: ShopRedactPayload[] = [];
  const jobIds = new Set<string>();
  const enqueueRedact = async (p: ShopRedactPayload): Promise<EnqueueResult> => {
    seen.push(p);
    const jobId = `shop.redact:${p.workspaceId}:${p.jobKey}`;
    if (jobIds.has(jobId)) return { enqueued: false, reason: "duplicate", jobId };
    jobIds.add(jobId);
    return { enqueued: true, jobId };
  };

  assert.deepEqual(await hookWith("shop/redact", SHOP_A, { enqueueRedact }), { status: 200, handled: "shop_redact_queued" });
  assert.deepEqual(await hookWith("shop/redact", SHOP_A, { enqueueRedact }), { status: 200, handled: "shop_redact_already_queued" });

  assert.equal(await Workspace.countDocuments({ _id: id }), 1, "nothing is erased inline when the job was queued");
  assert.equal(seen[0].workspaceId, id);
  assert.equal(seen[0].trigger, "shop_redact");
  assert.equal(seen[0].jobKey, seen[1].jobKey, "the job key is fixed per uninstall");
  assert.equal(/token|shop_domain|myshopify/i.test(JSON.stringify(seen[0])), false, "the payload carries ids only");
});

test("shop/redact with the queue DOWN falls back to the inline erasure", async () => {
  await installA();
  await hook("app/uninstalled", SHOP_A);
  const r = await hookWith("shop/redact", SHOP_A, {
    enqueueRedact: async () => ({ enqueued: false, reason: "queue_unavailable", message: "down" }),
  });
  assert.equal(r.handled, "shop_redact_erased");
  assert.equal(await Workspace.countDocuments({ shopDomain: SHOP_A }), 0);
});

test("the shop.redact HANDLER erases an uninstalled shop, guarded; a reinstalled shop is refused by the guard", async () => {
  const id = await installA();
  const other = await ensureInstalled(session(SHOP_B), { rateLimitStore: limits, fetchImpl: fakeShopify().fetchImpl });
  assert.ok(other.ok);
  await hook("app/uninstalled", SHOP_A);
  const ws = await findWorkspaceAnyState(id);
  assert.ok(ws?.uninstalledAt);
  const payload: ShopRedactPayload = {
    workspaceId: id,
    jobKey: `redact-${ws.uninstalledAt.getTime()}`,
    enqueuedAt: new Date().toISOString(),
    enqueuedByUserId: null,
    trigger: "shop_redact",
    uninstalledAt: ws.uninstalledAt.toISOString(),
  };
  const ports = { findWorkspaceAnyState, findGoogleConnection: async () => null };
  const auth = await authorizeJob(ports, { jobType: "shop.redact", payload, now: new Date() });
  assert.ok(auth.ok);

  const result = await shopRedactHandler({ payload, workspace: auth.workspace, connection: null, attempt: 1, now: new Date() });
  assert.equal(result.ok, true);
  assert.equal(result.ok && result.detail?.outcome, "erased");
  assert.equal(await Workspace.countDocuments({ _id: id }), 0);
  assert.equal(await Workspace.countDocuments({ shopDomain: SHOP_B }), 1, "the other shop is untouched");
  const [receipt] = await findDeletionReceipts(SHOP_A);
  assert.ok(receipt);
  assert.equal(JSON.stringify(receipt).includes("redis_queued_jobs"), false, "queues were drained, so no pending queue step");

  // A queued erasure for a store that has come back is refused (S5).
  const bId = (other as { ok: true; workspace: { _id: string } }).workspace._id;
  const refused = await authorizeJob(ports, { jobType: "shop.redact", payload: { ...payload, workspaceId: bId }, now: new Date() });
  assert.equal(refused.ok === false && refused.code, "workspace_reinstalled");
});

test("the backstop lists only shops uninstalled before the cutoff — never a live one", async () => {
  const id = await installA();
  const other = await ensureInstalled(session(SHOP_B), { rateLimitStore: limits, fetchImpl: fakeShopify().fetchImpl });
  assert.ok(other.ok);
  await hook("app/uninstalled", SHOP_A);
  const now = Date.now();
  assert.deepEqual(await listUninstalledBefore(new Date(now - 60_000)), [], "uninstalled just now is not due");
  const due = await listUninstalledBefore(new Date(now + 60_000));
  assert.deepEqual(due.map((w) => w._id), [id]);
});

test("the refresh-token keeper: due connections are listed; the handler refreshes, and a terminal failure is not retried", async () => {
  const id = await installA();
  assert.deepEqual(await listConnectionsWithRefreshExpiringBefore(new Date(Date.now() + 60_000)), [], "a fresh 90-day token is not due");
  const due = await listConnectionsWithRefreshExpiringBefore(new Date(Date.now() + 91 * 24 * 3_600_000));
  assert.deepEqual(due, [id]);

  const ws = await findWorkspaceAnyState(id);
  assert.ok(ws);
  const payload = { workspaceId: id, jobKey: "token-refresh-x", enqueuedAt: new Date().toISOString(), enqueuedByUserId: null, trigger: "cron" as const };
  const ok = await createShopifyTokenRefreshHandler({ fetchImpl: fakeShopify().fetchImpl })({ payload, workspace: ws, connection: null, attempt: 1, now: new Date() });
  assert.equal(ok.ok, true);

  const transient = await createShopifyTokenRefreshHandler({ fetchImpl: fakeShopify({ refreshStatus: 503 }).fetchImpl })({ payload, workspace: ws, connection: null, attempt: 1, now: new Date() });
  assert.equal(transient.ok === false && transient.failure.kind, "platform");

  const terminal = await createShopifyTokenRefreshHandler({ fetchImpl: fakeShopify({ refreshStatus: 401 }).fetchImpl })({ payload, workspace: ws, connection: null, attempt: 1, now: new Date() });
  assert.equal(terminal.ok === false && terminal.failure.kind, "not_authorized");
  assert.equal(JSON.stringify([ok, transient, terminal]).includes("fake-"), false, "no token in any result");
});

// ── cascade coverage ───────────────────────────────────────────────────────

test("every registered model with a workspaceId path is in the cascade", () => {
  const missing: string[] = [];
  for (const name of mongoose.modelNames()) {
    const model = mongoose.model(name);
    if (!model.schema.path("workspaceId")) continue;
    const coll = model.collection.collectionName;
    if (!(CASCADE_COLLECTIONS as readonly string[]).includes(coll)) missing.push(coll);
  }
  assert.deepEqual(missing, [], `collections not erased by shop/redact: ${missing.join(", ")}`);
  assert.ok((CASCADE_COLLECTIONS as readonly string[]).includes("workspaces"));
});
