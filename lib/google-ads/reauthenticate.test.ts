import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { buildGoogleAuthUrl } from "./oauth";

// RE-AUTHENTICATING THE GOOGLE ADS CONNECTION from Settings. `prompt=consent`
// alone reuses whichever Google account the browser is signed in to, so a
// merchant who connected the wrong account could never pick another. Re-
// authenticating adds `select_account` — and never removes `consent`, which is
// what guarantees a refresh token comes back.

const input = {
  app: { clientId: "client-id", clientSecret: "secret", redirectUri: "https://app.example/api/oauth/google/callback" },
  scopes: ["https://www.googleapis.com/auth/adwords"],
  state: "state-value",
  codeChallenge: "challenge",
};

const promptOf = (url: string) => new URL(url).searchParams.get("prompt");

test("a normal connect still forces consent only", () => {
  assert.equal(promptOf(buildGoogleAuthUrl(input)), "consent");
  assert.equal(promptOf(buildGoogleAuthUrl({ ...input, selectAccount: false })), "consent");
});

test("re-authenticating shows the account chooser AND still forces consent", () => {
  const prompt = promptOf(buildGoogleAuthUrl({ ...input, selectAccount: true }));
  assert.equal(prompt, "select_account consent");
  // consent is never dropped: without it a second authorization returns no refresh token.
  assert.ok(prompt?.split(" ").includes("consent"));
});

test("the rest of the authorization URL is unchanged and still offline, PKCE and adwords-only", () => {
  const url = new URL(buildGoogleAuthUrl({ ...input, selectAccount: true }));
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("scope"), "https://www.googleapis.com/auth/adwords");
  assert.equal(url.searchParams.has("include_granted_scopes"), false);
});

test("the start route accepts chooseAccount only as a boolean and records it, without a state or nonce", () => {
  const route = readFileSync("app/api/connections/google/start/route.ts", "utf8");
  assert.match(route, /chooseAccount: z\.boolean\(\)\.optional\(\)/);
  assert.match(route, /selectAccount: parsed\.data\.chooseAccount === true/);
  assert.match(route, /detail: \{ flow, requestedScopes: \[\.\.\.scopes\], chooseAccount: parsed\.data\.chooseAccount === true \}/);
});

test("Settings offers Re-authenticate (same account), Switch Google account (chooser) and a confirmed Remove", () => {
  const panel = readFileSync("components/settings/GoogleConnectionPanel.tsx", "utf8");
  assert.match(panel, />\s*Re-authenticate\s*</);
  // Re-authenticate keeps the signed-in account; only Switch opens the chooser.
  assert.match(panel, /onClick=\{\(\) => void start\("google_ads"\)\}/);
  assert.match(panel, />\s*Switch Google account\s*</);
  assert.match(panel, /start\("google_ads", true\)/);
  // Removing is two steps and says live campaigns keep spending.
  assert.match(panel, />\s*Remove account\s*</);
  assert.match(panel, /setConfirmRemove\(true\)/);
  assert.match(panel, /<ConfirmModal[\s\S]*Are you sure you want to remove or disconnect this account\?/);
  assert.match(panel, /keep serving and keep spending/);
  assert.doesNotMatch(panel, /onClick=\{\(\) => void disconnect\("all"\)\}/);
  assert.match(panel, /chooseAccount \? \{ flow, chooseAccount: true \} : \{ flow \}/);
  // Healthy → a visible secondary button (not a faint ghost); a dead grant → the one orange button.
  assert.match(panel, /view\.needsReconnect \? "primary" : "secondary"/);
  // Merchant Center consent is a separate flow and does not open the chooser.
  assert.match(panel, /onConsent=\{\(\) => void start\("google_merchant"\)\}/);
});
