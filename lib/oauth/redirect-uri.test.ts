import { test } from "node:test";
import assert from "node:assert/strict";

import {
  checkConfiguredRedirectUri,
  isExactRedirectUri,
  assertExactRedirectUri,
} from "./redirect-uri";

const CONFIGURED = "https://app.example.com/api/oauth/google/callback";

test("accepts a well-formed https callback URL", () => {
  const r = checkConfiguredRedirectUri(CONFIGURED);
  assert.equal(r.ok, true);
  assert.equal(r.ok && r.uri, CONFIGURED);
});

test("accepts http ONLY for localhost loopback, which Google also permits", () => {
  for (const uri of [
    "http://localhost:3000/api/oauth/google/callback",
    "http://127.0.0.1:3000/api/oauth/google/callback",
  ]) {
    assert.equal(checkConfiguredRedirectUri(uri).ok, true, `${uri} should be accepted`);
  }
});

test("REFUSES plain http on any non-loopback host", () => {
  const r = checkConfiguredRedirectUri("http://app.example.com/api/oauth/google/callback");
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.code, "insecure_scheme");
});

test("refuses an unset or blank value, naming the variable and the fix", () => {
  for (const value of [undefined, null, "", "   "]) {
    const r = checkConfiguredRedirectUri(value);
    assert.equal(r.ok, false);
    assert.equal(r.ok === false && r.code, "not_configured");
    assert.match(r.ok === false ? r.message : "", /GOOGLE_OAUTH_REDIRECT_URI/);
    assert.match(r.ok === false ? r.message : "", /Google Cloud console/);
  }
});

test("refuses a relative or unparseable value", () => {
  for (const value of ["/api/oauth/google/callback", "app.example.com/cb", "not a url"]) {
    const r = checkConfiguredRedirectUri(value);
    assert.equal(r.ok, false, `${value} should be refused`);
    assert.equal(r.ok === false && r.code, "unparseable");
  }
});

test("refuses a query string or a fragment — Google will not match either", () => {
  const q = checkConfiguredRedirectUri(`${CONFIGURED}?x=1`);
  assert.equal(q.ok === false && q.code, "has_query");

  const f = checkConfiguredRedirectUri(`${CONFIGURED}#frag`);
  assert.equal(f.ok === false && f.code, "has_fragment");
});

test("refuses embedded credentials", () => {
  const r = checkConfiguredRedirectUri("https://u:p@app.example.com/api/oauth/google/callback");
  assert.equal(r.ok === false && r.code, "has_credentials");
});

// ── EXACT matching ──────────────────────────────────────────────────────────

test("EXACT means exact: a trailing slash, a case change or a default port all MISMATCH", () => {
  // Normalizing these away would accept values Google rejects, so the app would
  // send users into a flow that dies at the consent screen.
  const near = [
    `${CONFIGURED}/`,
    CONFIGURED.replace("app.example.com", "APP.example.com"),
    CONFIGURED.replace("https://", "https://").replace(".com/", ".com:443/"),
    CONFIGURED.replace("/callback", "/Callback"),
    `${CONFIGURED}?`,
    ` ${CONFIGURED}`,
    `${CONFIGURED} `,
  ];
  for (const candidate of near) {
    assert.equal(
      isExactRedirectUri(candidate, CONFIGURED),
      false,
      `"${candidate}" must not match`,
    );
    const r = assertExactRedirectUri(candidate, CONFIGURED);
    assert.equal(r.ok, false);
    assert.equal(r.ok === false && r.code, "mismatch");
  }
});

test("the identical string matches", () => {
  assert.equal(isExactRedirectUri(CONFIGURED, CONFIGURED), true);
  assert.equal(assertExactRedirectUri(CONFIGURED, CONFIGURED).ok, true);
});

test("a different path on the same origin does not match — no prefix matching", () => {
  assert.equal(
    isExactRedirectUri("https://app.example.com/api/oauth/google/callback/evil", CONFIGURED),
    false,
  );
  assert.equal(isExactRedirectUri("https://app.example.com/", CONFIGURED), false);
});

test("a different origin does not match, including a lookalike subdomain", () => {
  for (const candidate of [
    "https://evil.com/api/oauth/google/callback",
    "https://app.example.com.evil.com/api/oauth/google/callback",
    "https://notapp.example.com/api/oauth/google/callback",
  ]) {
    assert.equal(isExactRedirectUri(candidate, CONFIGURED), false, `${candidate} must not match`);
  }
});

test("non-string candidates do not match", () => {
  assert.equal(isExactRedirectUri(undefined as unknown as string, CONFIGURED), false);
  assert.equal(isExactRedirectUri(null as unknown as string, CONFIGURED), false);
});
