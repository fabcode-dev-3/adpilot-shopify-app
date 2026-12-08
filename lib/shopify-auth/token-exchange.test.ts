import { test } from "node:test";
import assert from "node:assert/strict";
import { exchangeForOfflineToken, parseTokenResponse, refreshOfflineToken } from "./token-exchange";
import { TEST_APP } from "./test-helpers";

const GOOD = {
  access_token: "fake-access",
  refresh_token: "fake-refresh",
  expires_in: 3600,
  refresh_token_expires_in: 7_776_000,
  scope: "read_products, write_products",
};

type Call = { url: string; body: URLSearchParams };

function fakeFetch(status: number, json: unknown, calls: Call[] = []): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), body: new URLSearchParams(String(init?.body ?? "")) });
    return new Response(JSON.stringify(json), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
}

const SHOP = "demo-shop.myshopify.com";

test("parseTokenResponse accepts a complete expiring-token response and splits scopes", () => {
  assert.deepEqual(parseTokenResponse(GOOD), {
    accessToken: "fake-access",
    refreshToken: "fake-refresh",
    expiresIn: 3600,
    refreshTokenExpiresIn: 7_776_000,
    scopes: ["read_products", "write_products"],
  });
});

test("parseTokenResponse refuses a non-expiring or partial response instead of coercing it", () => {
  assert.equal(parseTokenResponse({ access_token: "x", scope: "read_products" }), null);
  assert.equal(parseTokenResponse({ ...GOOD, refresh_token: "" }), null);
  assert.equal(parseTokenResponse({ ...GOOD, expires_in: 0 }), null);
  assert.equal(parseTokenResponse(null), null);
});

test("token exchange posts expiring=1 with the ID token to the shop token endpoint", async () => {
  const calls: Call[] = [];
  const r = await exchangeForOfflineToken(SHOP, "id.tok.en", TEST_APP, fakeFetch(200, GOOD, calls));
  assert.equal(r.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://demo-shop.myshopify.com/admin/oauth/access_token");
  const b = calls[0].body;
  assert.equal(b.get("expiring"), "1");
  assert.equal(b.get("grant_type"), "urn:ietf:params:oauth:grant-type:token-exchange");
  assert.equal(b.get("subject_token"), "id.tok.en");
  assert.equal(b.get("subject_token_type"), "urn:ietf:params:oauth:token-type:id_token");
  assert.equal(b.get("requested_token_type"), "urn:shopify:params:oauth:token-type:offline-access-token");
  assert.equal(b.get("client_id"), TEST_APP.apiKey);
});

test("token exchange classifies failures", async () => {
  assert.deepEqual(await exchangeForOfflineToken(SHOP, "t", TEST_APP, fakeFetch(400, {})), {
    ok: false,
    kind: "invalid_subject_token",
    status: 400,
  });
  for (const s of [429, 503]) {
    assert.deepEqual(await exchangeForOfflineToken(SHOP, "t", TEST_APP, fakeFetch(s, {})), {
      ok: false,
      kind: "transient",
      status: s,
    });
  }
  assert.deepEqual(await exchangeForOfflineToken(SHOP, "t", TEST_APP, fakeFetch(403, {})), {
    ok: false,
    kind: "rejected",
    status: 403,
  });
  assert.deepEqual(await exchangeForOfflineToken(SHOP, "t", TEST_APP, fakeFetch(200, { access_token: "x" })), {
    ok: false,
    kind: "malformed",
    status: 200,
  });
  const throwing = (async () => {
    throw new Error("network down");
  }) as unknown as typeof fetch;
  assert.deepEqual(await exchangeForOfflineToken(SHOP, "t", TEST_APP, throwing), { ok: false, kind: "transient", status: 0 });
});

test("refresh posts grant_type=refresh_token; 400/401 are terminal, others transient", async () => {
  const calls: Call[] = [];
  const ok = await refreshOfflineToken(SHOP, "old-refresh", TEST_APP, fakeFetch(200, GOOD, calls));
  assert.equal(ok.ok, true);
  assert.equal(calls[0].body.get("grant_type"), "refresh_token");
  assert.equal(calls[0].body.get("refresh_token"), "old-refresh");
  for (const s of [400, 401]) {
    assert.deepEqual(await refreshOfflineToken(SHOP, "r", TEST_APP, fakeFetch(s, {})), { ok: false, kind: "terminal", status: s });
  }
  for (const s of [429, 500, 403]) {
    assert.deepEqual(await refreshOfflineToken(SHOP, "r", TEST_APP, fakeFetch(s, {})), { ok: false, kind: "transient", status: s });
  }
});

test("an invalid shop domain never reaches fetch", async () => {
  let called = false;
  const f = (async () => {
    called = true;
    return new Response("{}");
  }) as unknown as typeof fetch;
  const r = await exchangeForOfflineToken("evil.example.com", "t", TEST_APP, f).catch(() => "threw");
  assert.equal(called, false);
  assert.notEqual(typeof r === "object" && r !== null && "ok" in r && r.ok, true);
});
