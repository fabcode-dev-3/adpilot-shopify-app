import { test } from "node:test";
import assert from "node:assert/strict";

import {
  serializeDoc,
  serializeDocs,
  isDeniedKey,
  defaultLeakPolicy,
  CredentialLeakError,
  DENIED_KEY_PATTERN_SOURCES,
} from "./serialize";

test("_id becomes id and __v is dropped", () => {
  const out = serializeDoc({ _id: "abc", __v: 3, name: "Pixelfex" });
  assert.deepEqual(out, { id: "abc", name: "Pixelfex" });
});

test("serializeDocs maps a list", () => {
  const out = serializeDocs([{ _id: "a", n: 1 }, { _id: "b", n: 2 }]);
  assert.deepEqual(out, [{ id: "a", n: 1 }, { id: "b", n: 2 }]);
});

test("Dates pass through as Dates, not strings", () => {
  const when = new Date("2026-09-04T00:00:00Z");
  const out = serializeDoc({ _id: "a", createdAt: when });
  assert.ok(out.createdAt instanceof Date);
});

test("nested objects and arrays are serialized too", () => {
  const out = serializeDoc({
    _id: "a",
    child: { _id: "b", deep: { _id: "c" } },
    list: [{ _id: "d" }],
  });
  assert.deepEqual(out, {
    id: "a",
    child: { id: "b", deep: { id: "c" } },
    list: [{ id: "d" }],
  });
});

test("the deny-list recognises every credential-ish key shape we use", () => {
  for (const key of [
    "refreshTokenEnc",
    "accessTokenEnc",
    "merchantRefreshTokenEnc",
    "ciphertext",
    "refreshToken",
    "accessToken",
    "idToken",
    "clientSecret",
    "developerToken",
    "passwordHash",
    "tokenHash",
    "password",
    "secret",
    "privateKey",
    "codeVerifier",
    // case must not matter
    "REFRESHTOKENENC",
    "CipherText",
  ]) {
    assert.equal(isDeniedKey(key), true, `"${key}" should be denied`);
  }
});

test("the deny-list does NOT catch ordinary fields", () => {
  for (const key of [
    "customerId",
    "merchantCenterId",
    "currencyCode",
    "timeZone",
    "accountName",
    "scopes",
    "status",
    "encoding", // contains "enc" but does not END with it
    "encodedName",
    "workspaceId",
  ]) {
    assert.equal(isDeniedKey(key), false, `"${key}" should be allowed`);
  }
});

test("THROWS on a denied key under the \"throw\" policy — a leak is a failing test", () => {
  assert.throws(
    () => serializeDoc({ _id: "a", refreshTokenEnc: { ciphertext: "x" } }, "throw"),
    (err: unknown) => err instanceof CredentialLeakError && err.key === "refreshTokenEnc",
  );
  // ...including nested one level down, which leaks exactly as well.
  assert.throws(
    () => serializeDoc({ _id: "a", conn: { accessTokenEnc: "x" } }, "throw"),
    CredentialLeakError,
  );
  // ...and inside an array.
  assert.throws(
    () => serializeDoc({ _id: "a", list: [{ ciphertext: "x" }] }, "throw"),
    CredentialLeakError,
  );
  assert.throws(
    () => serializeDocs([{ _id: "a", tokenHash: "x" }], "throw"),
    CredentialLeakError,
  );
});

test("STRIPS under the \"strip\" policy rather than 500-ing in front of a user", () => {
  const out = serializeDoc(
    { _id: "a", name: "keep me", refreshTokenEnc: { ciphertext: "SECRET" } },
    "strip",
  ) as Record<string, unknown>;
  assert.equal(out.name, "keep me");
  assert.equal("refreshTokenEnc" in out, false);
  assert.equal(JSON.stringify(out).includes("SECRET"), false);
});

test("the CredentialLeakError message points at the right fix", () => {
  try {
    serializeDoc({ _id: "a", refreshTokenEnc: {} }, "throw");
    assert.fail("should have thrown");
  } catch (err) {
    assert.match((err as Error).message, /toPublicGoogleConnection/);
  }
});

test("the DEFAULT policy throws outside production and strips in it", () => {
  // Asserted against the function rather than by mutating NODE_ENV, which is
  // read-only under Next's types.
  assert.equal(defaultLeakPolicy(), process.env.NODE_ENV === "production" ? "strip" : "throw");
});

test("the default-argument path is wired up: no explicit policy still refuses a leak", () => {
  // Guards against the parameter being added and then never defaulted, which
  // would make every existing call site silently permissive.
  if (defaultLeakPolicy() === "throw") {
    assert.throws(() => serializeDoc({ _id: "a", ciphertext: "x" }), CredentialLeakError);
  } else {
    const out = serializeDoc({ _id: "a", ciphertext: "x" }) as Record<string, unknown>;
    assert.equal("ciphertext" in out, false);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Added in Step 4, for a gap a Step-4 test found in this list.
// ─────────────────────────────────────────────────────────────────────────────

test("SNAKE_CASE credential keys are denied — the provider's own field names", () => {
  // THIS WAS A REAL GAP. The patterns were case-insensitive but not
  // separator-insensitive, so `refreshToken` was denied and `refresh_token`
  // was not — and `refresh_token`, `access_token`, `client_secret`, `id_token`
  // and `private_key` are the exact keys Google's OAuth token endpoint
  // returns. Anything built by spreading a provider response would have walked
  // straight through the list that exists to catch it.
  for (const key of [
    "refresh_token",
    "access_token",
    "client_secret",
    "id_token",
    "private_key",
    "api_key",
    "bearer_token",
    "code_verifier",
    "password_hash",
    "token_hash",
    "refresh-token",
    "ACCESS_TOKEN",
  ]) {
    assert.equal(isDeniedKey(key), true, `"${key}" should be denied`);
  }
});

test("the Step-4 additions are denied in every casing", () => {
  for (const key of [
    "credential",
    "credentials",
    "envelope",
    "keyring",
    "apiKey",
    "authorization",
    "bearer",
    "Credentials",
    "AUTHORIZATION",
  ]) {
    assert.equal(isDeniedKey(key), true, `"${key}" should be denied`);
  }
});

test("NO PATTERN IS UNMATCHABLE AFTER NORMALIZING — the property, not the cases", () => {
  // Step 2's db-name test asserts the same thing about the other denylist in
  // this project, and for the reason recorded in its changelog: the reference
  // projects shipped a brand-filter entry containing a character the normalizer
  // stripped, which made it a permanent silent no-op. A pattern that can never
  // match is worse than a missing pattern, because the list looks complete.
  for (const source of DENIED_KEY_PATTERN_SOURCES) {
    assert.equal(
      /[-_]/.test(source.replace(/\\[dwsWSD]/g, "")),
      false,
      `the pattern /${source}/ contains a separator the normalizer strips, so it can ` +
        "never match a normalized key",
    );
  }
});

test("the ordinary fields Step 4 introduced are still allowed", () => {
  // The additions are aggressive on purpose, so this asserts they did not
  // start denying the queue's own payload and row fields.
  for (const key of [
    "jobKey",
    "jobType",
    "enqueuedAt",
    "enqueuedByUserId",
    "grantSelector",
    "claimToken",
    "claimedAt",
    "failureKind",
    "costMicros",
    "operations",
    "period",
    "scope",
    "trigger",
    "softDeletedAt",
  ]) {
    assert.equal(isDeniedKey(key), false, `"${key}" should be allowed`);
  }
});
