import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { resolveAppOrigin, publicOriginFrom, appUrl } from "./app-origin";

// ─────────────────────────────────────────────────────────────────────────────
// WHERE THIS APP'S OWN ABSOLUTE URLS COME FROM.
//
// The defect this file pins: a Meta connection that SUCCEEDED ended at
// `https://localhost:3000/workspaces/…/settings` when the app was served
// through a tunnel — the local address, with the tunnel's `https` scheme, built
// from the incoming request's own origin. Both configured values named the
// public host correctly; the request did not.
//
// The environment is a default ARGUMENT here (the D15 pattern), so every branch
// is exercised without reassigning `process.env` — which is read-only under
// Next's types and would leak between tests.
// ─────────────────────────────────────────────────────────────────────────────

const NGROK = "https://unpicked-accustom-retorted.ngrok-free.dev";

// What the callback actually receives behind a tunnel: the local host, with the
// forwarded https scheme. This exact shape is the bug.
const TUNNELLED_REQUEST =
  "https://localhost:3000/api/oauth/meta/callback?code=abc&state=xyz";

test("THE CONFIGURED PUBLIC URL WINS OVER THE REQUEST'S OWN HOST", () => {
  assert.equal(resolveAppOrigin(TUNNELLED_REQUEST, NGROK), NGROK);
});

test("THE REGRESSION, STATED AS THE URL THE MERCHANT WOULD HAVE LANDED ON", () => {
  const url = appUrl(
    TUNNELLED_REQUEST,
    "/app/settings",
    { meta: "connected" },
    NGROK,
  );
  assert.equal(
    url.toString(),
    `${NGROK}/app/settings?meta=connected`,
  );
  // The old behaviour, for contrast: the request's origin.
  assert.equal(
    new URL(TUNNELLED_REQUEST).origin,
    "https://localhost:3000",
    "if this ever changes, the bug's premise has changed with it",
  );
});

test("localhost development is unchanged — no configured URL, request origin used", () => {
  const request = "http://localhost:3000/api/oauth/meta/callback?code=abc";
  assert.equal(resolveAppOrigin(request, undefined), "http://localhost:3000");
  assert.equal(
    appUrl(request, "/dashboard", { meta: "failed" }, undefined).toString(),
    "http://localhost:3000/dashboard?meta=failed",
  );
});

test("a localhost SHOPIFY_APP_URL is honoured — it is a legitimate configuration", () => {
  // Preferring the configured value must not mean second-guessing it. Someone
  // running entirely on localhost has set it correctly.
  assert.equal(
    resolveAppOrigin("http://127.0.0.1:3000/x", "http://localhost:3000"),
    "http://localhost:3000",
  );
});

test("ONLY THE ORIGIN IS TAKEN — a path, query or fragment is dropped", () => {
  for (const configured of [
    `${NGROK}/`,
    `${NGROK}/some/path`,
    `${NGROK}?x=1`,
    `${NGROK}#frag`,
  ]) {
    assert.equal(publicOriginFrom(configured), NGROK, configured);
  }
});

test("the port is part of the origin and survives", () => {
  assert.equal(publicOriginFrom("http://192.168.0.31:3000"), "http://192.168.0.31:3000");
});

test("AN UNUSABLE CONFIGURED VALUE DEGRADES TO THE REQUEST, never to a broken URL", () => {
  for (const configured of [
    undefined,
    "",
    "   ",
    "not a url",
    "/relative/only",
    "file:///etc/passwd",
    "javascript:alert(1)",
    // Credentials in an app URL are never legitimate, and `origin` would drop
    // them silently — so the value is refused rather than half-used.
    "https://user:pass@evil.example.com",
  ]) {
    assert.equal(publicOriginFrom(configured), null, String(configured));
    assert.equal(
      resolveAppOrigin(TUNNELLED_REQUEST, configured),
      "https://localhost:3000",
      String(configured),
    );
  }
});

test("whitespace around a configured value does not defeat it", () => {
  assert.equal(publicOriginFrom(`  ${NGROK}  `), NGROK);
});

test("AN ABSOLUTE PATH CANNOT BE SMUGGLED THROUGH `appUrl` — no open redirect", () => {
  // `new URL(path, origin)` honours an absolute `path` and ignores the origin
  // entirely. Every caller passes one of our own literals, and this makes that
  // a checked property rather than a convention.
  for (const path of [
    "https://evil.example.com/steal",
    "//evil.example.com/steal",
    "http://evil.example.com",
  ]) {
    assert.throws(() => appUrl(TUNNELLED_REQUEST, path, {}, NGROK), /own origin/, path);
  }
});

test("params are set, not appended — a repeated key cannot appear twice", () => {
  const url = appUrl(TUNNELLED_REQUEST, "/dashboard?meta=stale", { meta: "connected" }, NGROK);
  assert.equal(url.searchParams.getAll("meta").length, 1);
  assert.equal(url.searchParams.get("meta"), "connected");
});

// ── the Meta callback (Phase 6, S7) ─────────────────────────────────────────
//
// ADAPTED FOR S7. In the SaaS, the callback redirected to its own UI through `appUrl`,
// needed the signed-in SESSION cookie, and the start route refused a flow started on a
// different origin (`checkOAuthReturnOrigin`) because that cookie would not come back.
// Here the callback returns the merchant INTO the Shopify admin (`adminAppUrl`, via the
// gate's `finish`), there is no session cookie, and the launch URL is built on the
// redirect URI's own origin — so the nonce cookie and the callback are always on one host
// and the origin refusal (with `checkOAuthReturnOrigin` and its four unit tests) was
// removed as structurally unnecessary. The SaaS `[auth-diag]` proxy diagnostic test is
// dropped too: this proxy authenticates nothing and has no such diagnostic.

const CALLBACK = readFileSync(
  join(import.meta.dirname, "..", "..", "app/api/oauth/meta/callback/route.ts"),
  "utf8",
);

test("THE META CALLBACK BUILDS NO ORIGIN OF ITS OWN — it returns into the Shopify admin", () => {
  assert.match(CALLBACK, /finish\("\/app\/settings"/);
  assert.doesNotMatch(CALLBACK, /new URL\(path, new URL\(request\.url\)\.origin\)/);
  assert.doesNotMatch(CALLBACK, /headers\.get\("host"\)|x-forwarded-host/);
  // The admin URL is built in one place, through shopAdminUrl.
  const gate = readFileSync(join(import.meta.dirname, "callback.ts"), "utf8");
  assert.match(gate, /adminAppUrl\(/);
  const launch = readFileSync(join(import.meta.dirname, "launch.ts"), "utf8");
  assert.match(launch, /return shopAdminUrl\(shop, `\/admin\/apps\/\$\{clientId\}\$\{appPath\}/);
});

test("THE OAUTH FLOW ITSELF IS UNTOUCHED — the redirect_uri check still stands", () => {
  // This fix changes where OUR UI redirect points, and nothing else: the
  // `redirect_uri` sent to Meta is still the configured value, still compared
  // byte-for-byte, and the state/nonce/path checks are all still in the file.
  for (const pattern of [
    /checkConfiguredRedirectUri\(/,
    /assertExactRedirectUri\(/,
    /claim\.flow\.redirectUri/,
    /requiredPath/,
  ]) {
    assert.match(CALLBACK, pattern, String(pattern));
  }
  // And the app origin is never passed to Meta as a redirect_uri.
  assert.doesNotMatch(CALLBACK, /redirectUri:\s*(resolveAppOrigin|appUrl)/);
});

const ROOT = join(import.meta.dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

test("THE META START ROUTE hands out a launch URL, never the Meta URL, after the redirect URI is validated", () => {
  const start = read("app/api/connections/meta/start/route.ts");
  const configured = start.indexOf("checkConfiguredRedirectUri(");
  const begin = start.indexOf("beginOAuthFlow(");
  assert.ok(configured > 0 && begin > configured, "the state is issued only after the redirect URI is validated");
  assert.match(start, /requiredPath: META_CALLBACK_PATH/);
  assert.match(start, /return NextResponse\.json\(\{ launchUrl \}\)/);
  assert.doesNotMatch(start, /authUrl \}\)|checkOAuthReturnOrigin\(/);
});

test("THE CALLBACK'S SECURITY — state, launch cookie, installed shop, nonce, path", () => {
  const callback = read("app/api/oauth/meta/callback/route.ts");
  assert.match(callback, /gateOAuthCallback\(request, \["meta"\]/);
  const gate = read("lib/oauth/callback.ts");
  const order = [
    gate.indexOf("signedStateFields(state"),
    gate.indexOf("verifyOAuthState(state, {"),
    gate.indexOf("cookieMatchesNonce("),
    gate.indexOf("findInstalledWorkspaceByShop(payload.shop)"),
    gate.indexOf("claimOAuthNonce({"),
  ];
  for (const at of order) assert.ok(at > 0, "every gate step is present");
  assert.deepEqual([...order].sort((a, b) => a - b), order, "in this order");
  // The exchange happens only after the gate.
  assert.ok(callback.indexOf("if (!gate.ok)") < callback.indexOf("exchangeCodeForLongLivedToken({"));
  assert.doesNotMatch(read("proxy.ts"), /"\/api\/oauth"/, "the proxy grants nothing to the callback");
});
