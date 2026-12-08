import { test } from "node:test";
import assert from "node:assert/strict";

import {
  assertJobPayloadSafe,
  parseJobPayload,
  JobPayloadError,
  MAX_PAYLOAD_BYTES,
  type WorkspaceJobPayloadBase,
} from "./payload";
import { KeyScopeError } from "./keys";

const WS = "22222222-2222-4222-8222-222222222222";

function base(): WorkspaceJobPayloadBase {
  return {
    workspaceId: WS,
    jobKey: "k1",
    enqueuedAt: "2026-09-07T00:00:00.000Z",
    enqueuedByUserId: null,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// THE CENTRAL SECURITY PROPERTY OF STEP 4: NO CREDENTIAL REACHES REDIS.
// ─────────────────────────────────────────────────────────────────────────────

test("a payload with NO credential passes — the check is not vacuous", () => {
  const payload = { ...base(), campaignId: "abc", count: 3, flag: true, tags: ["a", "b"] };
  assert.equal(assertJobPayloadSafe(payload), payload);
});

test("EVERY credential-ish KEY is refused, at the top level and nested", () => {
  const keys = [
    "refreshToken",
    "refresh_token",
    "accessToken",
    "refreshTokenEnc",
    "merchantRefreshTokenEnc",
    "accessTokenEnc",
    "ciphertext",
    "clientSecret",
    "developerToken",
    "idToken",
    "codeVerifier",
    "password",
    "secret",
    "privateKey",
    "credential",
    "credentials",
    "envelope",
    "keyring",
    "apiKey",
    "authorization",
    "bearer",
    "passwordHash",
    "tokenHash",
    // Case must not matter.
    "REFRESHTOKEN",
    "Client_Secret",
  ];

  for (const key of keys) {
    assert.throws(
      () => assertJobPayloadSafe({ ...base(), [key]: "x" }),
      (err: unknown) => err instanceof JobPayloadError && err.reason === "denied_key",
      `top-level key "${key}" should be refused`,
    );

    assert.throws(
      () => assertJobPayloadSafe({ ...base(), nested: { deeper: { [key]: "x" } } }),
      (err: unknown) => err instanceof JobPayloadError && err.reason === "denied_key",
      `nested key "${key}" should be refused`,
    );

    assert.throws(
      () => assertJobPayloadSafe({ ...base(), list: [{ [key]: "x" }] }),
      (err: unknown) => err instanceof JobPayloadError && err.reason === "denied_key",
      `key "${key}" inside an array should be refused`,
    );
  }
});

test("a TOKEN-SHAPED VALUE under an innocent key is refused", () => {
  // The likelier accident: nobody typing `refreshToken` into a payload is
  // failing to think about it. `{ value: "1//0g…" }` is the real leak.
  const shapes: [string, string][] = [
    ["Google refresh token", "1//0gLONGENOUGHrefreshTokenValue"],
    ["Google access token", "ya29.a0AfH6SMBexampleaccesstoken"],
    ["Meta access token", "EAABwzLixnjYBAtokenvaluegoeshere123"],
    ["JWT / id_token", "eyJhbGciOiJSUzI1NiIsImtpZCI6IjEifQ.eyJzdWIiOiIxMjMifQ.sig"],
    ["PEM private key", "-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----"],
    ["TOKEN_ENCRYPTION_KEYS entry", "2:" + "A".repeat(43) + "="],
  ];

  for (const [what, value] of shapes) {
    assert.throws(
      () => assertJobPayloadSafe({ ...base(), value }),
      (err: unknown) => err instanceof JobPayloadError && err.reason === "token_shaped_value",
      `${what} should be refused`,
    );
    assert.throws(
      () => assertJobPayloadSafe({ ...base(), a: { b: [value] } }),
      (err: unknown) => err instanceof JobPayloadError && err.reason === "token_shaped_value",
      `${what} nested should be refused`,
    );
  }
});

test("a CREDENTIAL ENVELOPE anywhere in the payload is refused", () => {
  // An envelope is not plaintext, and it is still wrong in Redis: a ciphertext
  // copied out of the collection whose AAD binds it (decision D14).
  const envelope = {
    v: 1,
    keyVersion: 2,
    iv: "0".repeat(24),
    ciphertext: "abcd",
    tag: "0".repeat(32),
  };

  for (const payload of [
    { ...base(), env: envelope },
    { ...base(), a: { b: envelope } },
    { ...base(), list: [envelope] },
  ]) {
    assert.throws(
      () => assertJobPayloadSafe(payload),
      (err: unknown) =>
        err instanceof JobPayloadError &&
        (err.reason === "credential_envelope" || err.reason === "denied_key"),
      "an envelope should be refused",
    );
  }
});

test("THE REFUSAL NEVER CARRIES THE VALUE IT REFUSED", () => {
  // The check exists to keep a token out of Redis. An exception message
  // containing the token would put it in a stack trace, a log aggregator and an
  // error reporter — the same outcome, reached by the check itself.
  const secret = "1//0gSUPERSECRETVALUE_MARKER";

  try {
    assertJobPayloadSafe({ ...base(), innocuous: secret });
    assert.fail("expected a refusal");
  } catch (err) {
    assert.ok(err instanceof JobPayloadError);
    const blob = `${err.message}|${err.stack ?? ""}|${JSON.stringify(err)}`;
    assert.equal(blob.includes(secret), false, "the refusal leaked the value");
    assert.equal(blob.includes("SUPERSECRET"), false, "the refusal leaked part of the value");
    // It DOES say where, which is what a developer needs.
    assert.equal(err.path, "payload.innocuous");
  }

  try {
    assertJobPayloadSafe({ ...base(), refreshToken: secret });
    assert.fail("expected a refusal");
  } catch (err) {
    assert.ok(err instanceof JobPayloadError);
    assert.equal(`${err.message}${err.stack ?? ""}`.includes(secret), false);
  }
});

// ── the workspace id ────────────────────────────────────────────────────────

test("EVERY payload must carry a valid workspaceId (tenancy invariant 6)", () => {
  assert.throws(
    () =>
      assertJobPayloadSafe({
        jobKey: "k",
        enqueuedAt: "x",
        enqueuedByUserId: null,
      } as unknown as WorkspaceJobPayloadBase),
    (err: unknown) => err instanceof JobPayloadError && err.reason === "missing_workspace_id",
  );

  // A present-but-invalid id is refused by the SAME check the key builders use,
  // so "is this a workspace id" has one definition.
  assert.throws(
    () => assertJobPayloadSafe({ ...base(), workspaceId: "global" }),
    KeyScopeError,
  );
  assert.throws(
    () => assertJobPayloadSafe({ ...base(), workspaceId: `${WS}:evil` }),
    KeyScopeError,
  );
});

test("the jobKey must be a usable key segment", () => {
  assert.throws(() => assertJobPayloadSafe({ ...base(), jobKey: "a:b" }), KeyScopeError);
  assert.throws(() => assertJobPayloadSafe({ ...base(), jobKey: "" }), KeyScopeError);
});

// ── serializability ─────────────────────────────────────────────────────────

test("values that cannot survive Redis are refused rather than silently changed", () => {
  const cases: [string, unknown][] = [
    ["undefined", undefined],
    ["a Date", new Date()],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a function", () => undefined],
    ["a bigint", BigInt(1)],
    ["a symbol", Symbol("x")],
    ["a Buffer", Buffer.from("x")],
    ["a Uint8Array", new Uint8Array([1])],
  ];

  for (const [what, value] of cases) {
    assert.throws(
      () => assertJobPayloadSafe({ ...base(), field: value }),
      (err: unknown) => err instanceof JobPayloadError && err.reason === "not_serializable",
      `${what} should be refused`,
    );
  }
});

test("a payload that embeds a document is refused by the size cap", () => {
  assert.throws(
    () => assertJobPayloadSafe({ ...base(), blob: "x".repeat(MAX_PAYLOAD_BYTES + 1) }),
    (err: unknown) => err instanceof JobPayloadError && err.reason === "too_large",
  );
});

test("an over-deep payload is refused", () => {
  let deep: Record<string, unknown> = { leaf: 1 };
  for (let i = 0; i < 10; i += 1) deep = { nest: deep };
  assert.throws(
    () => assertJobPayloadSafe({ ...base(), ...deep }),
    (err: unknown) => err instanceof JobPayloadError && err.reason === "too_deep",
  );
});

// ── the dequeue side ────────────────────────────────────────────────────────

test("parseJobPayload RE-VALIDATES what came back from Redis", () => {
  // Not paranoia about our own enqueue path: a payload can be written by
  // anything holding the connection string — another deployment, an older
  // build, redis-cli. The worker's guarantee is about what it holds NOW.
  assert.throws(
    () =>
      parseJobPayload("retention.sweep", {
        ...base(),
        trigger: "cron",
        refreshToken: "1//0gsomethinglongenough",
      }),
    (err: unknown) => err instanceof JobPayloadError,
  );

  assert.throws(
    () => parseJobPayload("retention.sweep", { ...base(), trigger: "cron", x: "ya29.leaked" }),
    (err: unknown) => err instanceof JobPayloadError && err.reason === "token_shaped_value",
  );
});

test("parseJobPayload validates each job type's own required fields", () => {
  assert.throws(() => parseJobPayload("retention.sweep", { ...base() }), JobPayloadError);
  assert.throws(
    () => parseJobPayload("retention.sweep", { ...base(), trigger: "whenever" }),
    JobPayloadError,
  );
  assert.throws(() => parseJobPayload("shop.redact", { ...base() }), JobPayloadError);
  assert.throws(
    () => parseJobPayload("connection.verify", { ...base(), platform: "meta" }),
    JobPayloadError,
  );
  assert.throws(
    () =>
      parseJobPayload("connection.verify", {
        ...base(),
        platform: "google",
        grantSelector: "everything",
      }),
    JobPayloadError,
  );

  // And the valid forms parse, so the test above is not passing for the wrong
  // reason.
  assert.equal(
    parseJobPayload("retention.sweep", { ...base(), trigger: "cron" }).trigger,
    "cron",
  );
  assert.equal(
    parseJobPayload("connection.verify", {
      ...base(),
      platform: "google",
      grantSelector: "ads",
    }).grantSelector,
    "ads",
  );
});

test("parseJobPayload refuses a non-object, an array and null", () => {
  for (const raw of [null, undefined, 1, "x", [], true]) {
    assert.throws(() => parseJobPayload("retention.sweep", raw), JobPayloadError);
  }
});

test("the connection.verify payload names an AUTHORIZATION, never a field name", () => {
  // If the payload carried `"refreshTokenEnc"` as a value, it would be
  // indistinguishable to any scanner from a payload CARRYING one. Step 3 hit
  // the mirror of this: its boundary test flagged quoted field-name
  // discriminators as leaks.
  const payload = parseJobPayload("connection.verify", {
    ...base(),
    platform: "google",
    grantSelector: "merchant",
  });
  const blob = JSON.stringify(payload);
  assert.equal(/TokenEnc|refreshToken|accessToken/i.test(blob), false, blob);
});

// ── the relaunch discriminator ──────────────────────────────────────────────

/** A valid `campaign.launch` payload, as the launch route enqueues one. */
function launchPayload(extra: Record<string, unknown> = {}) {
  return {
    ...base(),
    pipelineId: "pipe-1",
    workspaceWebsiteUrl: "https://example.com",
    ...extra,
  };
}

test("AN ABSENT relaunch id PARSES, so jobs enqueued before the field existed still run", () => {
  // They are launches, and refusing them would strand whatever is already
  // sitting in the queue when this ships.
  const parsed = parseJobPayload("campaign.launch", launchPayload());
  assert.equal(parsed.pipelineId, "pipe-1");
  assert.equal(parsed.relaunchOfGoogleCampaignId ?? null, null);

  const explicit = parseJobPayload(
    "campaign.launch",
    launchPayload({ relaunchOfGoogleCampaignId: null }),
  );
  assert.equal(explicit.relaunchOfGoogleCampaignId, null);
});

test("a relaunch id must be a GOOGLE CAMPAIGN ID, not any string", () => {
  // It reaches a GAQL read (`WHERE campaign.id = <id>`), where a non-numeric
  // value throws at the API rather than returning nothing — `reconcile.ts`'s
  // own point 3. Refusing it here keeps that out of the worker entirely.
  const good = parseJobPayload(
    "campaign.launch",
    launchPayload({ relaunchOfGoogleCampaignId: "1234567890" }),
  );
  assert.equal(good.relaunchOfGoogleCampaignId, "1234567890");

  for (const bad of ["", "abc", "12 OR 1=1", "12'", 12345, {}]) {
    assert.throws(
      () =>
        parseJobPayload(
          "campaign.launch",
          launchPayload({ relaunchOfGoogleCampaignId: bad }),
        ),
      JobPayloadError,
      `expected ${JSON.stringify(bad)} to be refused`,
    );
  }
});

test("a relaunch payload still carries no credential material", () => {
  assert.throws(
    () =>
      assertJobPayloadSafe(
        launchPayload({
          relaunchOfGoogleCampaignId: "1234567890",
          refreshToken: "1//0gVxleaked",
        }),
      ),
    JobPayloadError,
  );
});
