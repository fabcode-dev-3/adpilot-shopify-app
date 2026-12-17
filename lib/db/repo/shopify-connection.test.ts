import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { ShopifyConnection } from "../models";
import { connectMongo } from "../mongo";
import {
  findShopifyConnection,
  storeExchangedTokens,
  markShopifyError,
  destroyShopifyCredentials,
  deleteShopifyConnectionForWorkspace,
} from "./shopify-connections";
import { encryptTokenSet, shopifyEnvelopeContext } from "../../shopify/credentials";
import { decryptCredential, CredentialCryptoError } from "../../crypto/envelope";
import { toPublicShopifyConnection } from "../../workspace/serialize";

// ─────────────────────────────────────────────────────────────────────────────
// ONE SHOPIFY STORE PER WORKSPACE, AND ONE WORKSPACE'S TOKEN IS UNREADABLE TO
// ANOTHER. PROVED, NOT ASSERTED.
//
// Against a real `mongod`, because the load-bearing claims are facts about the
// database rather than about the code that calls it:
//
//  · the UNIQUE index is what makes a second connection a refusal. "The schema
//    declares one" and "a duplicate is refused" are different claims, and
//    `autoIndex` is off, so only `syncIndexes()` makes the second one true.
//  · isolation is a claim about what a query returns WHEN ANOTHER TENANT'S ROW
//    IS PHYSICALLY PRESENT. Every isolation test below seeds both workspaces.
//  · `$unset` on uninstall versus `$set: null` is a real round-trip difference
//    that a mocked model cannot show.
//
// ADAPTED IN PHASE 3 (AutoAds AI for Shopify): the SaaS code-grant API
// (`upsertShopifyCredential` + one non-expiring token) became the expiring-token API
// (`storeExchangedTokens` + an access AND a refresh envelope, S4). "Disconnect" is
// `app/uninstalled` (`destroyShopifyCredentials`), since there is no merchant
// disconnect button. `shopDomain` is now UNIQUE (one installation per shop), so the
// SaaS "shopDomain is NOT unique" test is replaced by its inverse.
//
// The AAD test is the one that could not be written at all without real
// encryption: it is the cryptographic half of the tenancy invariant (D14).
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;

const WS_A = "ws-alpha";
const WS_B = "ws-beta";
const USER = "user-one";
const SHOP_A = "store-alpha.myshopify.com";
const SHOP_B = "store-beta.myshopify.com";

/**
 * A throwaway keyring for the test process. Never a real key, and never one
 * read from the environment — `"<version>:<base64 32 bytes>"`, the format
 * `loadKeyring` documents.
 */
const KEYS = `1:${Buffer.alloc(32, 7).toString("base64")}`;

before(async () => {
  process.env.TOKEN_ENCRYPTION_KEYS = KEYS;
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await ShopifyConnection.syncIndexes();
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await ShopifyConnection.deleteMany({});
});

function connect(workspaceId: string, shopDomain: string, token = "shpat_secret_token") {
  const now = new Date();
  return storeExchangedTokens({
    workspaceId,
    shopDomain,
    tokens: encryptTokenSet(
      { accessToken: token, refreshToken: "shprt_refresh", expiresIn: 3600, refreshTokenExpiresIn: 7_776_000, scopes: ["read_products"] },
      workspaceId,
      now,
    ),
    scopes: ["read_products"],
    connectedByUserId: USER,
    now,
  });
}

// ── one store per workspace, enforced by the database ────────────────────────

test("the ONE-CONNECTION rule is the DATABASE's, not application logic", async () => {
  const indexes = await ShopifyConnection.collection.indexes();
  const unique = indexes.find((index) => index.unique && "workspaceId" in index.key);
  assert.ok(unique, "shopify_connections must carry a unique workspaceId index");
  assert.deepEqual(Object.keys(unique.key), ["workspaceId"]);
});

test("a second row for one workspace is refused by the database", async () => {
  await connect(WS_A, SHOP_A);
  await assert.rejects(
    ShopifyConnection.create({
      workspaceId: WS_A,
      shopDomain: SHOP_B,
      status: "connected",
      installedAt: new Date(),
      connectedByUserId: USER,
      updatedAt: new Date(),
    }),
    (err: unknown) => (err as { code?: number }).code === 11000,
  );
});

test("`shopDomain` IS unique — one store is exactly one installation (Rule 2)", async () => {
  // Inverted from the SaaS: there, the tenant was a workspace a user created and
  // could point at any store. Here the tenant IS the shop, so a second workspace
  // claiming the same shop would be two tenants for one store.
  await connect(WS_A, SHOP_A);
  await assert.rejects(connect(WS_B, SHOP_A), (err: unknown) => (err as { code?: number }).code === 11000);
  assert.equal(await findShopifyConnection(WS_B), null);
});

// ── connect, reconnect ───────────────────────────────────────────────────────

test("a connection round-trips every field it claims to store", async () => {
  const before = new Date();
  await connect(WS_A, SHOP_A);
  const row = await findShopifyConnection(WS_A);

  assert.ok(row);
  assert.equal(row.workspaceId, WS_A);
  assert.equal(row.shopDomain, SHOP_A);
  assert.equal(row.status, "connected");
  assert.deepEqual(row.scopes, ["read_products"]);
  assert.equal(row.connectedByUserId, USER);
  assert.ok(row.installedAt.getTime() >= before.getTime() - 1000);
  // Never synced is reported as ABSENCE, never as a date or a zero.
  assert.equal(row.lastProductSyncAt ?? null, null);
});

test("a reconnect REPLACES the credential and the scopes — it never merges", async () => {
  await connect(WS_A, SHOP_A, "shpat_first");
  const first = await findShopifyConnection(WS_A);

  const now = new Date();
  await storeExchangedTokens({
    workspaceId: WS_A,
    shopDomain: SHOP_A,
    tokens: encryptTokenSet(
      { accessToken: "shpat_second", refreshToken: "shprt_second", expiresIn: 3600, refreshTokenExpiresIn: 7_776_000, scopes: [] },
      WS_A,
      now,
    ),
    // A NARROWER re-grant must be visible, not papered over by the previous one.
    scopes: [],
    connectedByUserId: USER,
    now,
  });

  const second = await findShopifyConnection(WS_A);
  assert.deepEqual(second?.scopes, []);
  assert.notDeepEqual(second?.accessTokenEnc, first?.accessTokenEnc);
  // Still ONE row, and the install date is the original.
  assert.equal(await ShopifyConnection.countDocuments({ workspaceId: WS_A }), 1);
  assert.equal(second?.installedAt.getTime(), first?.installedAt.getTime());
});

test("reconnecting a DIFFERENT store updates which store this workspace is", async () => {
  await connect(WS_A, SHOP_A);
  await connect(WS_A, SHOP_B);
  const row = await findShopifyConnection(WS_A);
  assert.equal(row?.shopDomain, SHOP_B);
  assert.equal(await ShopifyConnection.countDocuments({}), 1);
});

test("a successful reconnect clears a recorded failure", async () => {
  await connect(WS_A, SHOP_A);
  await markShopifyError({ workspaceId: WS_A, code: "invalid_grant", now: new Date() });
  assert.equal((await findShopifyConnection(WS_A))?.status, "error");

  await connect(WS_A, SHOP_A);
  const row = await findShopifyConnection(WS_A);
  assert.equal(row?.status, "connected");
  // `$unset`, not `$set: null` — a stale code beside a fresh token would
  // describe a credential that has just been replaced.
  assert.equal(row?.lastErrorCode ?? null, null);
  assert.equal(row?.lastErrorAt ?? null, null);
});

// ── encryption and storage ───────────────────────────────────────────────────

test("THE TOKEN IS NEVER STORED IN PLAINTEXT", async () => {
  await connect(WS_A, SHOP_A, "shpat_super_secret");
  const raw = await ShopifyConnection.collection.findOne({ workspaceId: WS_A });
  const serialised = JSON.stringify(raw);
  assert.equal(serialised.includes("shpat_super_secret"), false);
  // What IS stored is an envelope with its four parts.
  assert.deepEqual(Object.keys(raw?.accessTokenEnc as object).sort(), [
    "ciphertext",
    "iv",
    "keyVersion",
    "tag",
  ]);
});

test("the stored envelope decrypts back to the original under its own AAD", async () => {
  await connect(WS_A, SHOP_A, "shpat_round_trip");
  const row = await findShopifyConnection(WS_A);
  const plaintext = decryptCredential(
    row?.accessTokenEnc as Parameters<typeof decryptCredential>[0],
    shopifyEnvelopeContext(WS_A, "accessTokenEnc"),
  );
  assert.equal(plaintext, "shpat_round_trip");
});

test("A CIPHERTEXT COPIED TO ANOTHER WORKSPACE FAILS TO DECRYPT (D14)", async () => {
  // The tenancy invariant made CRYPTOGRAPHIC rather than merely reviewed. It
  // matters as much here: the refresh token lives 90 days, so a leaked one is durable.
  await connect(WS_A, SHOP_A, "shpat_alpha_only");
  const stolen = (await findShopifyConnection(WS_A))
    ?.accessTokenEnc as Parameters<typeof decryptCredential>[0];

  assert.throws(
    () => decryptCredential(stolen, shopifyEnvelopeContext(WS_B, "accessTokenEnc")),
    CredentialCryptoError,
  );
  // And under the wrong FIELD binding of the right workspace, for the same reason.
  assert.throws(
    () => decryptCredential(stolen, { collection: "meta_ads_connections", workspaceId: WS_A, field: "accessTokenEnc" }),
    CredentialCryptoError,
  );
});

test("an empty token cannot be wrapped into an envelope", async () => {
  // Otherwise a failed exchange could write a row that reads back as HAVING a
  // credential.
  const empty = { accessToken: "", refreshToken: "shprt_x", expiresIn: 3600, refreshTokenExpiresIn: 60, scopes: [] };
  assert.throws(() => encryptTokenSet(empty, WS_A, new Date()), CredentialCryptoError);
  assert.throws(() => encryptTokenSet({ ...empty, accessToken: "shpat_x", refreshToken: "" }, WS_A, new Date()), CredentialCryptoError);
});

test("THE PUBLIC PROJECTION CARRIES NO CREDENTIAL MATERIAL", async () => {
  await connect(WS_A, SHOP_A, "shpat_super_secret");
  const row = await findShopifyConnection(WS_A);
  const projected = toPublicShopifyConnection(row!);
  const serialised = JSON.stringify(projected);

  assert.equal(serialised.includes("shpat_super_secret"), false);
  assert.equal(serialised.includes("shprt_refresh"), false);
  for (const denied of ["accessTokenEnc", "refreshTokenEnc", "ciphertext", "iv", "tag", "keyVersion"]) {
    assert.equal(serialised.includes(denied), false, `projection leaked ${denied}`);
  }
  // It is an ALLOW-LIST, so presence is reported as a boolean instead.
  assert.equal(projected.hasCredential, true);
  assert.equal(projected.shopDomain, SHOP_A);
  // Token lifetimes are an internal refresh concern and are not projected.
  assert.equal("tokenExpiresAt" in projected, false);
  assert.equal("refreshTokenExpiresAt" in projected, false);
});

test("the projection is not vacuous — the operational fields survive", async () => {
  await connect(WS_A, SHOP_A);
  const projected = toPublicShopifyConnection((await findShopifyConnection(WS_A))!);
  assert.equal(projected.platform, "shopify");
  assert.equal(projected.status, "connected");
  assert.deepEqual(projected.scopes, ["read_products"]);
  assert.equal(projected.lastProductSyncAt, null);
});

// ── tenancy isolation, with BOTH tenants' rows present ───────────────────────

test("one workspace cannot READ another's connection", async () => {
  await connect(WS_A, SHOP_A);
  await connect(WS_B, SHOP_B);
  assert.equal((await findShopifyConnection(WS_A))?.shopDomain, SHOP_A);
  assert.equal((await findShopifyConnection(WS_B))?.shopDomain, SHOP_B);
});

test("a workspace with no connection reads NULL, never a neighbour's", async () => {
  await connect(WS_A, SHOP_A);
  assert.equal(await findShopifyConnection(WS_B), null);
});

test("one workspace's UPSERT cannot overwrite another's", async () => {
  await connect(WS_A, SHOP_A, "shpat_alpha");
  await connect(WS_B, SHOP_B, "shpat_beta");

  const alpha = await findShopifyConnection(WS_A);
  assert.equal(alpha?.shopDomain, SHOP_A);
  assert.equal(
    decryptCredential(
      alpha?.accessTokenEnc as Parameters<typeof decryptCredential>[0],
      shopifyEnvelopeContext(WS_A, "accessTokenEnc"),
    ),
    "shpat_alpha",
  );
});

test("one workspace's ERROR does not mark another's", async () => {
  await connect(WS_A, SHOP_A);
  await connect(WS_B, SHOP_B);
  await markShopifyError({ workspaceId: WS_A, code: "invalid_grant", now: new Date() });
  assert.equal((await findShopifyConnection(WS_B))?.status, "connected");
});

test("markShopifyError on a workspace with no connection reports false, not an error", async () => {
  assert.equal(
    await markShopifyError({ workspaceId: WS_B, code: "invalid_grant", now: new Date() }),
    false,
  );
});

// ── uninstall (the only "disconnect": app/uninstalled, S5) ───────────────────────────────────────────────────────────────

test("UNINSTALL DESTROYS BOTH TOKENS AND THE SCOPES", async () => {
  await connect(WS_A, SHOP_A, "shpat_to_destroy");
  assert.equal(await destroyShopifyCredentials(WS_A, new Date()), true);

  const row = await findShopifyConnection(WS_A);
  assert.ok(row, "the row survives so the UI can say the store WAS connected");
  assert.equal(row.status, "revoked");
  // `$unset`, so the field is GONE rather than holding a null that still reads
  // as a stored value.
  assert.equal(row.accessTokenEnc ?? null, null);
  assert.equal(row.refreshTokenEnc ?? null, null);
  assert.equal(row.scopes ?? null, null);

  const raw = await ShopifyConnection.collection.findOne({ workspaceId: WS_A });
  assert.equal(Object.hasOwn(raw ?? {}, "accessTokenEnc"), false);
  assert.equal(Object.hasOwn(raw ?? {}, "refreshTokenEnc"), false);
  assert.equal(JSON.stringify(raw).includes("shpat_to_destroy"), false);
});

test("uninstall KEEPS the shop domain — it is the merchant's address, not a credential", async () => {
  await connect(WS_A, SHOP_A);
  await destroyShopifyCredentials(WS_A, new Date());
  const row = await findShopifyConnection(WS_A);
  assert.equal(row?.shopDomain, SHOP_A);
  // And the projection then reports the connection as having no credential.
  assert.equal(toPublicShopifyConnection(row!).hasCredential, false);
});

test("ONE WORKSPACE'S UNINSTALL CANNOT DESTROY ANOTHER'S TOKEN", async () => {
  await connect(WS_A, SHOP_A, "shpat_alpha");
  await connect(WS_B, SHOP_B, "shpat_beta");

  await destroyShopifyCredentials(WS_A, new Date());

  const beta = await findShopifyConnection(WS_B);
  assert.equal(beta?.status, "connected");
  assert.ok(beta?.accessTokenEnc, "B's credential must survive A's uninstall");
  assert.deepEqual(beta?.scopes, ["read_products"]);
});

test("uninstalling a workspace with no connection reports false rather than throwing", async () => {
  assert.equal(await destroyShopifyCredentials(WS_B, new Date()), false);
});

test("a reinstall after an uninstall works, and restores the credential", async () => {
  await connect(WS_A, SHOP_A, "shpat_first");
  await destroyShopifyCredentials(WS_A, new Date());
  await connect(WS_A, SHOP_A, "shpat_second");

  const row = await findShopifyConnection(WS_A);
  assert.equal(row?.status, "connected");
  assert.deepEqual(row?.scopes, ["read_products"]);
  assert.equal(
    decryptCredential(
      row?.accessTokenEnc as Parameters<typeof decryptCredential>[0],
      shopifyEnvelopeContext(WS_A, "accessTokenEnc"),
    ),
    "shpat_second",
  );
});

// ── the cascade's own delete ─────────────────────────────────────────────────

test("the workspace delete removes ONE workspace's connection and only that one", async () => {
  await connect(WS_A, SHOP_A);
  await connect(WS_B, SHOP_B);

  assert.equal(await deleteShopifyConnectionForWorkspace(WS_A), 1);
  assert.equal(await findShopifyConnection(WS_A), null);
  assert.ok(await findShopifyConnection(WS_B), "B's connection must survive A's deletion");
});

test("deleting a workspace with no connection reports 0 rather than succeeding vacuously", async () => {
  assert.equal(await deleteShopifyConnectionForWorkspace(WS_B), 0);
});
