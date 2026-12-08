import { test } from "node:test";
import assert from "node:assert/strict";

import {
  GOOGLE_ADWORDS_SCOPE,
  GOOGLE_CONTENT_SCOPE,
  GOOGLE_ADS_SCOPES,
  GOOGLE_MERCHANT_SCOPES,
  FORBIDDEN_IDENTITY_SCOPES,
  assertNoIdentityScopes,
  parseGrantedScopes,
  hasAdwordsScope,
  hasContentScope,
  missingScopes,
  unexpectedScopes,
  evaluateGrantedScopes,
  resolveScopesAfterReconnect,
  ScopeViolationError,
} from "./scopes";

// ── least privilege ─────────────────────────────────────────────────────────

test("THE GOOGLE ADS FLOW REQUESTS EXACTLY ONE SCOPE: adwords", () => {
  assert.deepEqual(GOOGLE_ADS_SCOPES, [GOOGLE_ADWORDS_SCOPE]);
  assert.equal(GOOGLE_ADS_SCOPES.length, 1);
  // `content` is NOT bundled — it is a separate, later consent (decision D3),
  // because a refresh token's scopes are fixed at consent time and roughly half
  // of workspaces (every services business) will never use Shopping.
  assert.equal(GOOGLE_ADS_SCOPES.includes(GOOGLE_CONTENT_SCOPE), false);
});

test("the merchant flow requests exactly content, and never re-requests adwords", () => {
  assert.deepEqual(GOOGLE_MERCHANT_SCOPES, [GOOGLE_CONTENT_SCOPE]);
  assert.equal(GOOGLE_MERCHANT_SCOPES.includes(GOOGLE_ADWORDS_SCOPE), false);
});

test("the two scope sets are disjoint", () => {
  for (const scope of GOOGLE_ADS_SCOPES) {
    assert.equal(GOOGLE_MERCHANT_SCOPES.includes(scope), false);
  }
});

// ── no identity scopes ──────────────────────────────────────────────────────

test("NEITHER FLOW REQUESTS openid, email OR profile", () => {
  for (const set of [GOOGLE_ADS_SCOPES, GOOGLE_MERCHANT_SCOPES]) {
    for (const forbidden of FORBIDDEN_IDENTITY_SCOPES) {
      assert.equal(set.includes(forbidden), false, `${forbidden} must not be requested`);
    }
  }
  // And the real flows pass their own guard.
  assert.doesNotThrow(() => assertNoIdentityScopes(GOOGLE_ADS_SCOPES));
  assert.doesNotThrow(() => assertNoIdentityScopes(GOOGLE_MERCHANT_SCOPES));
});

test("assertNoIdentityScopes THROWS on every identity scope, in any case", () => {
  for (const forbidden of [
    "openid",
    "email",
    "profile",
    "OpenID",
    "EMAIL",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
  ]) {
    assert.throws(
      () => assertNoIdentityScopes([GOOGLE_ADWORDS_SCOPE, forbidden]),
      (err: unknown) => err instanceof ScopeViolationError,
      `${forbidden} should have been refused`,
    );
  }
});

test("the violation error names the offending scope and points at the reason", () => {
  try {
    assertNoIdentityScopes([GOOGLE_ADWORDS_SCOPE, "email"]);
    assert.fail("should have thrown");
  } catch (err) {
    const e = err as ScopeViolationError;
    assert.deepEqual(e.offending, ["email"]);
    assert.match(e.message, /does not require the person's Google identity/);
  }
});

test("whitespace around a forbidden scope does not smuggle it through", () => {
  assert.throws(() => assertNoIdentityScopes([" openid "]), ScopeViolationError);
});

// ── granted, not requested ──────────────────────────────────────────────────

test("parseGrantedScopes splits Google's space-separated list and tolerates absence", () => {
  assert.deepEqual(parseGrantedScopes(`${GOOGLE_ADWORDS_SCOPE} ${GOOGLE_CONTENT_SCOPE}`), [
    GOOGLE_ADWORDS_SCOPE,
    GOOGLE_CONTENT_SCOPE,
  ]);
  assert.deepEqual(parseGrantedScopes("  a   b  "), ["a", "b"]);
  // Absent means "nothing reported" — an empty list, never an assumed grant.
  assert.deepEqual(parseGrantedScopes(undefined), []);
  assert.deepEqual(parseGrantedScopes(null), []);
  assert.deepEqual(parseGrantedScopes(""), []);
});

test("A NARROWER GRANT THAN REQUESTED IS DETECTED, not assumed away", () => {
  // Google can grant less than was asked for. Recording the REQUEST would make
  // the app believe it holds an authorization it does not.
  const outcome = evaluateGrantedScopes([GOOGLE_ADWORDS_SCOPE, GOOGLE_CONTENT_SCOPE], GOOGLE_ADWORDS_SCOPE);
  assert.equal(outcome.sufficient, false);
  assert.deepEqual(outcome.missing, [GOOGLE_CONTENT_SCOPE]);
  assert.deepEqual(outcome.granted, [GOOGLE_ADWORDS_SCOPE]);
});

test("an empty grant is insufficient, never treated as success", () => {
  const outcome = evaluateGrantedScopes(GOOGLE_ADS_SCOPES, "");
  assert.equal(outcome.sufficient, false);
  assert.deepEqual(outcome.missing, [GOOGLE_ADWORDS_SCOPE]);
});

test("the exact requested grant is sufficient with nothing missing or unexpected", () => {
  const outcome = evaluateGrantedScopes(GOOGLE_ADS_SCOPES, GOOGLE_ADWORDS_SCOPE);
  assert.equal(outcome.sufficient, true);
  assert.deepEqual(outcome.missing, []);
  assert.deepEqual(outcome.unexpected, []);
});

test("SILENT SCOPE ESCALATION IS DETECTED: a grant wider than the request is reported", () => {
  // If Google ever returned more than was asked for, storing it without comment
  // would mean the connection quietly holds an authorization nobody chose.
  const outcome = evaluateGrantedScopes(
    GOOGLE_ADS_SCOPES,
    `${GOOGLE_ADWORDS_SCOPE} ${GOOGLE_CONTENT_SCOPE} openid`,
  );
  assert.equal(outcome.sufficient, true, "the requested scope was granted");
  assert.deepEqual(outcome.unexpected.sort(), [GOOGLE_CONTENT_SCOPE, "openid"].sort());
  assert.ok(outcome.unexpected.length > 0, "escalation must be visible to the caller");
});

test("missingScopes and unexpectedScopes are exact set differences, both directions", () => {
  assert.deepEqual(missingScopes(["a", "b"], ["a"]), ["b"]);
  assert.deepEqual(missingScopes(["a"], ["a", "b"]), []);
  assert.deepEqual(unexpectedScopes(["a"], ["a", "b"]), ["b"]);
  assert.deepEqual(unexpectedScopes(["a", "b"], ["a"]), []);
});

test("hasAdwordsScope / hasContentScope are exact, not prefix or substring matches", () => {
  assert.equal(hasAdwordsScope([GOOGLE_ADWORDS_SCOPE]), true);
  assert.equal(hasContentScope([GOOGLE_CONTENT_SCOPE]), true);
  assert.equal(hasAdwordsScope([GOOGLE_CONTENT_SCOPE]), false);
  assert.equal(hasContentScope([GOOGLE_ADWORDS_SCOPE]), false);
  // A lookalike must not satisfy the check.
  assert.equal(hasAdwordsScope(["https://www.googleapis.com/auth/adwords.readonly"]), false);
  assert.equal(hasContentScope(["https://www.googleapis.com/auth/content.readonly"]), false);
});

// ── reconnect never merges ──────────────────────────────────────────────────

test("RECONNECT REPLACES the recorded scopes — it never merges the old list in", () => {
  const result = resolveScopesAfterReconnect({
    previous: [GOOGLE_ADWORDS_SCOPE, GOOGLE_CONTENT_SCOPE],
    granted: [GOOGLE_ADWORDS_SCOPE],
  });
  // The union would have been the tempting, wrong answer: the new token cannot
  // read the feed, so keeping `content` on record would leave Shopping looking
  // available against a credential that cannot serve it.
  assert.deepEqual(result.scopes, [GOOGLE_ADWORDS_SCOPE]);
  assert.equal(result.scopes.includes(GOOGLE_CONTENT_SCOPE), false);
});

test("a reconnect REPORTS what was lost, so the degradation can be explained", () => {
  const result = resolveScopesAfterReconnect({
    previous: [GOOGLE_ADWORDS_SCOPE, GOOGLE_CONTENT_SCOPE],
    granted: [GOOGLE_ADWORDS_SCOPE],
  });
  assert.deepEqual(result.lost, [GOOGLE_CONTENT_SCOPE]);
});

test("a reconnect that gains a scope reports nothing lost", () => {
  const result = resolveScopesAfterReconnect({
    previous: [GOOGLE_ADWORDS_SCOPE],
    granted: [GOOGLE_ADWORDS_SCOPE, GOOGLE_CONTENT_SCOPE],
  });
  assert.deepEqual(result.scopes.sort(), [GOOGLE_ADWORDS_SCOPE, GOOGLE_CONTENT_SCOPE].sort());
  assert.deepEqual(result.lost, []);
});

test("an identical reconnect is a no-op in both fields", () => {
  const result = resolveScopesAfterReconnect({
    previous: [GOOGLE_ADWORDS_SCOPE],
    granted: [GOOGLE_ADWORDS_SCOPE],
  });
  assert.deepEqual(result.scopes, [GOOGLE_ADWORDS_SCOPE]);
  assert.deepEqual(result.lost, []);
});
