import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { connectMongo } from "./mongo";
import { OAuthFlowState, Workspace } from "./models";
import { claimLaunchTicket, claimOAuthNonce, recordOAuthFlow } from "./repo/oauth-flows";
import { findInstalledWorkspaceByShop } from "./repo/workspaces";
import { deleteWorkspaceCascade } from "./cascade";
import { issueOAuthState, signedStateFields, verifyOAuthState } from "../oauth/state";
import {
  adminAppUrl,
  clearNonceCookieHeader,
  cookieMatchesNonce,
  hashValue,
  launchUrlFor,
  nonceCookieHeader,
  nonceCookieName,
  readCookie,
} from "../oauth/launch";
import { beginOAuthFlow } from "../oauth/start";
import { gateOAuthCallback, type CallbackStyle } from "../oauth/callback";
import { connectOutcome } from "../ui/connect-outcome";
import { liveHref } from "../ui/live-routes";
import { META_ADS_ENABLED } from "../ui/features";

// ─────────────────────────────────────────────────────────────────────────────
// PHASE 6 (S7): Google/Meta OAuth from an embedded app. The signed state's shop binding,
// the 60-second single-use launch ticket, the first-party nonce cookie, the callback gate
// (its order and every refusal), and the callback-outcome banner. Against a real
// in-memory mongod. No Google, Meta or Shopify is contacted.
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;
const SECRET = "test-oauth-state-secret-0123456789";
const CLIENT_ID = "0123456789abcdef0123456789abcdef";
const SHOP_A = "shop-a.myshopify.com";
const SHOP_B = "shop-b.myshopify.com";
const REDIRECT = "https://adpilot.example.com/api/oauth/meta/callback";
const STYLE: CallbackStyle = { param: "meta", invalid: "failed", declined: (e) => (e === "access_denied" ? "cancelled" : "failed") };

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  process.env.TOKEN_ENCRYPTION_KEYS = `1:${randomBytes(32).toString("base64")}`;
  delete process.env.REDIS_URL;
  await connectMongo();
  await Promise.all([OAuthFlowState.syncIndexes(), Workspace.syncIndexes()]);
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([OAuthFlowState.collection.deleteMany({}), Workspace.collection.deleteMany({})]);
});

async function installed(shop: string): Promise<string> {
  const ws = await Workspace.create({ shopDomain: shop, uninstalledAt: null });
  return ws._id;
}

/** Start a flow the way the start routes do; returns the launch ticket + state. */
async function startFlow(workspaceId: string, shop = SHOP_A, now = Date.now()) {
  let state = "";
  const { launchUrl } = await beginOAuthFlow(
    {
      workspaceId,
      shop,
      userId: "staff-1",
      flow: "meta",
      redirectUri: REDIRECT,
      requestedScopes: ["ads_management"],
      codeVerifier: "unused",
      buildAuthUrl: (s) => {
        state = s;
        return `https://www.facebook.com/v23.0/dialog/oauth?state=${encodeURIComponent(s)}`;
      },
      secret: SECRET,
      now,
    },
    recordOAuthFlow,
  );
  const ticket = new URL(launchUrl).searchParams.get("ticket") ?? "";
  return { launchUrl, ticket, state };
}

function callbackRequest(params: Record<string, string>, cookie?: string): Request {
  const url = new URL(REDIRECT);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return new Request(url, { headers: cookie ? { cookie } : {} });
}

const deps = (now = new Date()) => ({
  secret: SECRET,
  clientId: CLIENT_ID,
  now,
  findInstalledWorkspaceByShop,
  claimOAuthNonce,
});

// ── the state ──────────────────────────────────────────────────────────────

test("the state is bound to a verified shop, and a non-myshopify shop is refused at issue", () => {
  const { state, payload } = issueOAuthState({ workspaceId: "w1", shop: SHOP_A, userId: null, flow: "meta", secret: SECRET, now: Date.now() });
  assert.equal(payload.shop, SHOP_A);
  const v = verifyOAuthState(state, { secret: SECRET, now: Date.now(), expectFlow: ["meta"], expectShop: SHOP_A });
  assert.equal(v.ok, true);
  assert.equal(verifyOAuthState(state, { secret: SECRET, now: Date.now(), expectShop: SHOP_B }).ok, false);
  assert.equal(verifyOAuthState(state, { secret: SECRET, now: Date.now(), expectFlow: ["google_ads"] }).ok, false);
  assert.throws(() => issueOAuthState({ workspaceId: "w1", shop: "evil.example.com", userId: null, flow: "meta", secret: SECRET, now: 0 }));
});

test("signedStateFields reads only a state WE signed — even an expired one — and nothing else", () => {
  const { state } = issueOAuthState({ workspaceId: "w1", shop: SHOP_A, userId: "s", flow: "meta", secret: SECRET, now: 0 });
  assert.equal(verifyOAuthState(state, { secret: SECRET, now: Date.now() }).ok, false, "expired");
  assert.equal(signedStateFields(state, SECRET)?.shop, SHOP_A);
  const [body] = state.split(".");
  assert.equal(signedStateFields(`${body}.AAAA`, SECRET), null, "bad signature");
  assert.equal(signedStateFields(state, "another-secret-0123456789"), null);
  assert.equal(signedStateFields(null, SECRET), null);
});

// ── the launch helpers ─────────────────────────────────────────────────────

test("the launch URL is on the REDIRECT URI's origin, whatever the app was opened from", () => {
  const url = new URL(launchUrlFor("https://tunnel.example.dev/api/oauth/google/callback", "t1"));
  assert.equal(url.origin, "https://tunnel.example.dev");
  assert.equal(url.pathname, "/oauth/launch");
  assert.equal(url.searchParams.get("ticket"), "t1");
});

test("the nonce cookie holds a HASH, is HttpOnly/Secure/Lax, scoped to the callbacks, per flow", () => {
  const header = nonceCookieHeader("google_ads", "the-nonce");
  assert.ok(!header.includes("the-nonce"), "never the nonce itself");
  for (const part of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/api/oauth", "Max-Age=600"]) assert.ok(header.includes(part), part);
  assert.notEqual(nonceCookieName("google_ads"), nonceCookieName("meta"));
  const value = readCookie(`x=1; ${header.split(";")[0]}; y=2`, nonceCookieName("google_ads"));
  assert.equal(cookieMatchesNonce(value, "the-nonce"), true);
  assert.equal(cookieMatchesNonce(value, "other"), false);
  assert.equal(cookieMatchesNonce(null, "the-nonce"), false);
  assert.ok(clearNonceCookieHeader("meta").includes("Max-Age=0"));
});

test("the return URL goes into the Shopify admin, only to an /app page, only on a valid shop", () => {
  assert.equal(
    adminAppUrl(SHOP_A, CLIENT_ID, "/app/settings", { meta: "connected" }),
    `https://${SHOP_A}/admin/apps/${CLIENT_ID}/app/settings?meta=connected`,
  );
  assert.throws(() => adminAppUrl("evil.example.com", CLIENT_ID, "/app/settings"));
  assert.throws(() => adminAppUrl(SHOP_A, CLIENT_ID, "//evil.example.com"));
  assert.throws(() => adminAppUrl(SHOP_A, "bad id/../x", "/app/settings"));
});

// ── start + launch ticket ──────────────────────────────────────────────────

test("start stores the ticket's HASH (never the ticket) and the provider URL, unlaunched", async () => {
  const ws = await installed(SHOP_A);
  const { ticket, launchUrl } = await startFlow(ws);
  assert.equal(new URL(launchUrl).origin, new URL(REDIRECT).origin);
  const rows = await OAuthFlowState.find({}).lean();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].launchTicketHash, hashValue(ticket));
  assert.ok(!JSON.stringify(rows[0]).includes(ticket), "the ticket itself is not stored");
  assert.equal(rows[0].shopDomain, SHOP_A);
  assert.equal(rows[0].launchedAt, null);
});

test("a provider URL that throws (forbidden scope) leaves NO flow row", async () => {
  const ws = await installed(SHOP_A);
  await assert.rejects(
    beginOAuthFlow(
      {
        workspaceId: ws,
        shop: SHOP_A,
        userId: null,
        flow: "meta",
        redirectUri: REDIRECT,
        requestedScopes: [],
        codeVerifier: "x",
        buildAuthUrl: () => {
          throw new Error("scope violation");
        },
        secret: SECRET,
        now: Date.now(),
      },
      recordOAuthFlow,
    ),
  );
  assert.equal(await OAuthFlowState.countDocuments({}), 0);
});

test("the launch ticket works ONCE, and not after 60 seconds", async () => {
  const ws = await installed(SHOP_A);
  const { ticket } = await startFlow(ws);
  const [a, b] = await Promise.all([claimLaunchTicket(hashValue(ticket), new Date()), claimLaunchTicket(hashValue(ticket), new Date())]);
  assert.equal([a, b].filter((c) => c.ok).length, 1, "two concurrent loads: one wins");

  const late = await startFlow(ws);
  assert.equal((await claimLaunchTicket(hashValue(late.ticket), new Date(Date.now() + 61_000))).ok, false);
  assert.equal((await claimLaunchTicket(hashValue("never-issued"), new Date())).ok, false);
});

// ── the callback gate ──────────────────────────────────────────────────────

async function launched(ws: string, shop = SHOP_A) {
  const flow = await startFlow(ws, shop);
  const claim = await claimLaunchTicket(hashValue(flow.ticket), new Date());
  assert.ok(claim.ok);
  const cookie = nonceCookieHeader("meta", claim.nonce).split(";")[0];
  return { ...flow, cookie };
}

test("THE HAPPY PATH: state + cookie + installed shop + nonce → ok, cookie expired, return into the admin", async () => {
  const ws = await installed(SHOP_A);
  const { state, cookie } = await launched(ws);
  const gate = await gateOAuthCallback(callbackRequest({ code: "c", state }, cookie), ["meta"], STYLE, deps());
  assert.equal(gate.ok, true);
  if (!gate.ok) return;
  assert.equal(gate.workspace._id, ws);
  const res = gate.finish("/app/settings", { meta: "connected" });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), `https://${SHOP_A}/admin/apps/${CLIENT_ID}/app/settings?meta=connected`);
  assert.ok((res.headers.get("set-cookie") ?? "").includes("Max-Age=0"));
  assert.equal(await OAuthFlowState.countDocuments({}), 0, "the row (and its verifier) is gone");
});

test("A REPLAY of the same callback is refused (single-use nonce)", async () => {
  const ws = await installed(SHOP_A);
  const { state, cookie } = await launched(ws);
  assert.equal((await gateOAuthCallback(callbackRequest({ code: "c", state }, cookie), ["meta"], STYLE, deps())).ok, true);
  const again = await gateOAuthCallback(callbackRequest({ code: "c", state }, cookie), ["meta"], STYLE, deps());
  assert.equal(again.ok, false);
  if (!again.ok) assert.equal(again.code, "claim_not_found_or_used");
});

test("A VICTIM'S BROWSER (no launch cookie) cannot complete someone else's flow — and the nonce is not burned", async () => {
  const ws = await installed(SHOP_A);
  const { state, cookie } = await launched(ws);
  const victim = await gateOAuthCallback(callbackRequest({ code: "attacker-code", state }), ["meta"], STYLE, deps());
  assert.equal(victim.ok, false);
  if (!victim.ok) {
    assert.equal(victim.code, "cookie_mismatch");
    assert.equal(victim.response.status, 302);
    assert.ok((victim.response.headers.get("location") ?? "").startsWith(`https://${SHOP_A}/admin/apps/`));
  }
  const wrong = await gateOAuthCallback(callbackRequest({ code: "c", state }, `${nonceCookieName("meta")}=${hashValue("x")}`), ["meta"], STYLE, deps());
  assert.equal(wrong.ok, false);
  // The real browser still completes.
  assert.equal((await gateOAuthCallback(callbackRequest({ code: "c", state }, cookie), ["meta"], STYLE, deps())).ok, true);
});

test("a flow that was never LAUNCHED cannot be completed, even with a forged-looking cookie", async () => {
  const ws = await installed(SHOP_A);
  const { state } = await startFlow(ws);
  const { payload } = { payload: verifyOAuthState(state, { secret: SECRET, now: Date.now() }) };
  assert.ok(payload.ok);
  if (!payload.ok) return;
  const cookie = nonceCookieHeader("meta", payload.payload.nonce).split(";")[0];
  const gate = await gateOAuthCallback(callbackRequest({ code: "c", state }, cookie), ["meta"], STYLE, deps());
  assert.equal(gate.ok, false);
  if (!gate.ok) assert.equal(gate.code, "claim_not_launched");
});

test("an UNINSTALL between start and callback wins", async () => {
  const ws = await installed(SHOP_A);
  const { state, cookie } = await launched(ws);
  await Workspace.updateOne({ _id: ws }, { $set: { uninstalledAt: new Date() } });
  const gate = await gateOAuthCallback(callbackRequest({ code: "c", state }, cookie), ["meta"], STYLE, deps());
  assert.equal(gate.ok, false);
  if (!gate.ok) assert.equal(gate.code, "workspace_gone");
});

test("a state for another flow, an expired state, and a declined consent are refused in the merchant's own admin", async () => {
  const ws = await installed(SHOP_A);
  const { state, cookie } = await launched(ws);
  const google = await gateOAuthCallback(callbackRequest({ code: "c", state }, cookie), ["google_ads", "google_merchant"], STYLE, deps());
  assert.equal(google.ok, false);
  if (!google.ok) assert.equal(google.code, "state_flow_mismatch");

  const expired = await gateOAuthCallback(callbackRequest({ code: "c", state }, cookie), ["meta"], STYLE, deps(new Date(Date.now() + 11 * 60_000)));
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.code, "state_expired");

  const declined = await gateOAuthCallback(callbackRequest({ error: "access_denied", state }), ["meta"], STYLE, deps());
  assert.equal(declined.ok, false);
  if (!declined.ok) {
    assert.equal(declined.code, "provider_error");
    assert.match(declined.response.headers.get("location") ?? "", /meta=cancelled$/);
  }
});

test("an UNSIGNED or forged state is never used to choose a redirect: plain 400, no Location", async () => {
  const ws = await installed(SHOP_A);
  const { state } = await launched(ws);
  const forged = state.replace(/\.[^.]+$/, ".AAAA");
  const cases: Record<string, string>[] = [{ code: "c", state: forged }, { code: "c" }, { error: "access_denied" }];
  for (const params of cases) {
    const gate = await gateOAuthCallback(callbackRequest(params), ["meta"], STYLE, deps());
    assert.equal(gate.ok, false);
    if (!gate.ok) {
      assert.equal(gate.response.status, 400);
      assert.equal(gate.response.headers.get("location"), null);
      assert.equal(gate.workspaceId, null);
    }
  }
});

test("one shop's flow cannot be completed against another shop's workspace", async () => {
  const wsA = await installed(SHOP_A);
  await installed(SHOP_B);
  // A state signed for shop B but carrying shop A's workspace id: the installed-shop check refuses.
  const { state } = issueOAuthState({ workspaceId: wsA, shop: SHOP_B, userId: null, flow: "meta", secret: SECRET, now: Date.now() });
  const nonce = verifyOAuthState(state, { secret: SECRET, now: Date.now() });
  assert.ok(nonce.ok);
  if (!nonce.ok) return;
  const cookie = nonceCookieHeader("meta", nonce.payload.nonce).split(";")[0];
  const gate = await gateOAuthCallback(callbackRequest({ code: "c", state }, cookie), ["meta"], STYLE, deps());
  assert.equal(gate.ok, false);
  if (!gate.ok) assert.equal(gate.code, "workspace_gone");
});

test("shop/redact's cascade removes the shop's in-flight flows", async () => {
  const ws = await installed(SHOP_A);
  await startFlow(ws);
  const result = await deleteWorkspaceCascade(ws);
  assert.equal(result.removed.oauth_flow_states, 1);
  assert.equal(await OAuthFlowState.countDocuments({ workspaceId: ws }), 0);
});

// ── the pages ──────────────────────────────────────────────────────────────

test("the outcome banner uses only our own sentences — `reason=` from the URL is never shown", () => {
  const outcome = connectOutcome({ meta: "failed", reason: "Call +1-555 to restore your account" });
  assert.ok(outcome);
  assert.ok(!JSON.stringify(outcome).includes("555"));
  assert.equal(connectOutcome({ connect: "granted" })?.tone, "success");
  assert.equal(connectOutcome({ connect: "toString" }), null, "no prototype keys");
  assert.equal(connectOutcome({}), null);
});

test("a link to a page that does not exist yet is not rendered", () => {
  assert.equal(liveHref("/app/settings"), "/app/settings");
  assert.equal(liveHref("/app/settings#google-ads"), "/app/settings#google-ads");
  // Meta Ads is switched off (lib/ui/features.ts): its pages are not live while the switch is off.
  assert.equal(liveHref("/app/connections/meta"), META_ADS_ENABLED ? "/app/connections/meta" : null);
  // Phase 7: the wizard is live now. Phase 8: the Meta pages are live too. Phase 9: the
  // assistant page exists (`app/app/assistant/page.tsx`), so it is live; a page that still
  // does not exist stays null.
  assert.equal(liveHref("/app/campaigns/new"), "/app/campaigns/new");
  assert.equal(liveHref("/app/meta-pipelines/abc"), META_ADS_ENABLED ? "/app/meta-pipelines/abc" : null);
  assert.equal(liveHref("/app/meta-campaigns/abc/stats"), META_ADS_ENABLED ? "/app/meta-campaigns/abc/stats" : null);
  assert.equal(liveHref("/app/assistant"), "/app/assistant");
  assert.equal(liveHref("/app/no-such-page"), null);
  assert.equal(liveHref("/app/pipelines/123"), "/app/pipelines/123");
  assert.equal(liveHref(null), null);
});

test("Meta Ads is switched off, and its routes are rewritten to a 404", { skip: META_ADS_ENABLED }, async () => {
  assert.equal(META_ADS_ENABLED, false);
  const { default: config } = await import("../../next.config");
  const rewrites = (await config.rewrites!()) as { beforeFiles: { source: string }[] };
  const rules = rewrites.beforeFiles;
  for (const source of ["/api/meta-pipelines", "/api/meta-campaigns/:path*", "/api/connections/meta/:path*", "/api/oauth/meta/:path*", "/app/meta-pipelines/:path*", "/app/meta-campaigns/:path*", "/app/connections/meta"]) {
    assert.ok(rules.some((rule) => rule.source === source), `not blocked: ${source}`);
  }
});
