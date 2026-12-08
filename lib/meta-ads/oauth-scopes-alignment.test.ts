import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import { buildMetaAuthUrl } from "./oauth";
import {
  META_REQUIRED_SCOPES,
  assessGrantedScopes,
  hasPageAdsAccess,
} from "./scopes";
import { describeMetaConnection } from "../workspace/meta-connection-state";
import { readSourceText } from "../testing/source-scan";

// ─────────────────────────────────────────────────────────────────────────────
// ONE PERMISSION LIST, FROM THE CONSENT SCREEN TO THE LAUNCH.
//
// What Facebook is ASKED for, what the callback and "Check connection" measure
// the grant against, and what launch readiness requires must be the same list.
// If they drift, a connect "succeeds" with a grant the launch then refuses — or
// the launch requires a permission nothing ever asked for, which is the state
// the 2026-09-24 audit log showed: every connect had requested three scopes.
// ─────────────────────────────────────────────────────────────────────────────

const APP = {
  appId: "1234567890",
  appSecret: "not-a-real-secret",
  redirectUri: "https://app.example.com/api/oauth/meta/callback",
  apiVersion: "v23.0",
};

function scopesInUrl(url: string): string[] {
  return (new URL(url).searchParams.get("scope") ?? "").split(",").filter(Boolean);
}

test("THE AUTHORIZATION URL ASKS FOR THE PAGE PERMISSIONS the launch needs", () => {
  const url = buildMetaAuthUrl({ app: APP, state: "signed-state" });
  const requested = scopesInUrl(url);
  assert.ok(requested.includes("pages_manage_ads"), "the consent screen must ask for pages_manage_ads");
  assert.ok(requested.includes("pages_read_engagement"), "the consent screen must ask for pages_read_engagement");
  // Exactly the one list — nothing added in the URL that the checks do not know.
  assert.deepEqual(requested, [...META_REQUIRED_SCOPES]);
  // Re-request stays on, so a merchant who declined once is asked again.
  assert.equal(new URL(url).searchParams.get("auth_type"), "rerequest");
});

test("A GRANT OF EVERYTHING REQUESTED IS SUFFICIENT — asked-for and required cannot disagree", () => {
  const url = buildMetaAuthUrl({ app: APP, state: "s" });
  const grantedEverythingAsked = [...scopesInUrl(url), "public_profile"];
  assert.equal(assessGrantedScopes(grantedEverythingAsked).sufficient, true);
  assert.equal(hasPageAdsAccess(grantedEverythingAsked), true);
});

test("THE OLD GRANT is insufficient everywhere it is judged — connect, verify and launch", () => {
  const old = ["pages_show_list", "ads_management", "business_management", "public_profile"];
  assert.deepEqual(assessGrantedScopes(old).missing.sort(), ["pages_manage_ads", "pages_read_engagement"]);
  const view = describeMetaConnection({
    platform: "meta",
    status: "connected",
    adAccountId: "1703782414102306",
    pageId: "1193590947161983",
    accountName: "Test",
    currencyCode: "INR",
    timeZone: null,
    scopes: old,
    hasCredential: true,
    connectedAt: new Date("2026-09-24T08:14:13Z"),
    lastVerifiedAt: new Date("2026-09-24T09:18:28Z"),
    lastErrorCode: null,
    lastErrorAt: null,
    tokenExpiresAt: new Date("2026-11-23T07:24:09Z"),
    pixelId: null,
    pixelName: null,
    // Phase 4: the clock is pinned to the fixture's own moment. With the real clock this
    // test began failing on 2026-11-23, when the fixture token passed its expiry.
  }, new Date("2026-09-24T10:00:00Z"));
  assert.equal(view.state, "insufficient_scope");
  assert.equal(view.needsReconnect, true, "the fix is a reconnect, not a check");
  assert.equal(view.campaigns.available, false, "launch readiness blocks on this");
  assert.match(view.detail, /run ads from your Page/);
});

const ROOT = join(import.meta.dirname, "..", "..");
const read = (rel: string) => readSourceText(join(ROOT, rel));

test("THE START ROUTE sends and records the one list — no override anywhere", () => {
  const start = read("app/api/connections/meta/start/route.ts");
  // No `scopes:` override on the URL, so it is `META_REQUIRED_SCOPES`.
  assert.match(start, /buildMetaAuthUrl\(\{ app: \{ \.\.\.app, redirectUri: redirect\.uri \}, state \}\)/);
  assert.doesNotMatch(start, /buildMetaAuthUrl\(\{[^}]*scopes:/);
  // The flow row and the audit record what was actually asked for.
  assert.match(start, /requestedScopes: META_REQUIRED_SCOPES/);
  assert.match(start, /requestedScopes: \[\.\.\.META_REQUIRED_SCOPES\]/);
});

test("THE CALLBACK judges the grant against the same list, read from Meta, never assumed", () => {
  const callback = read("app/api/oauth/meta/callback/route.ts");
  assert.match(callback, /assessGrantedScopes\(grantedScopes\)/);
  // The security steps are all still there. S7: the callback runs them through the shared
  // gate (lib/oauth/callback.ts), which verifies the state and claims the nonce.
  assert.match(callback, /gateOAuthCallback\(request, \["meta"\]/);
  assert.match(callback, /claimOAuthNonce,/);
  const gate = read("lib/oauth/callback.ts");
  assert.match(gate, /verifyOAuthState\(state, \{/);
  assert.match(gate, /claimOAuthNonce\(\{/);
});

test("CHECK CONNECTION says it cannot add a permission — Reconnect is the fix", () => {
  const panel = read("components/settings/MetaConnectionPanel.tsx");
  assert.match(panel, /Checking cannot add them/);
  assert.match(panel, /press Reconnect/);
});
