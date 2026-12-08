import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import {
  encryptCredential,
  decryptCredential,
  rotateEnvelope,
  needsRotation,
  loadKeyring,
  currentKeyVersion,
  envelopeAad,
  isCredentialEnvelope,
  safeEqualHex,
  CredentialCryptoError,
  type EnvelopeContext,
} from "./envelope";

const K1 = randomBytes(32).toString("base64");
const K2 = randomBytes(32).toString("base64");
const RING_V1 = `1:${K1}`;
const RING_V2 = `2:${K2},1:${K1}`;

const CTX: EnvelopeContext = {
  collection: "google_ads_connections",
  workspaceId: "ws-aaaa",
  field: "refreshTokenEnc",
};

const TOKEN = "1//0gFakeRefreshTokenForTestsOnly_not_a_real_credential";

// ── round trip ──────────────────────────────────────────────────────────────

test("round-trips a credential", () => {
  const ring = loadKeyring(RING_V1);
  const env = encryptCredential(TOKEN, CTX, ring);
  assert.equal(decryptCredential(env, CTX, ring), TOKEN);
});

test("the envelope carries keyVersion, iv, tag, ciphertext — and no plaintext", () => {
  const ring = loadKeyring(RING_V1);
  const env = encryptCredential(TOKEN, CTX, ring);

  assert.equal(env.keyVersion, 1);
  assert.equal(Buffer.from(env.iv, "base64").byteLength, 12);
  assert.equal(Buffer.from(env.tag, "base64").byteLength, 16);
  assert.ok(env.ciphertext.length > 0);
  assert.equal(isCredentialEnvelope(env), true);

  // The whole serialized envelope must not contain the secret in any form.
  const blob = JSON.stringify(env);
  assert.equal(blob.includes(TOKEN), false);
  assert.equal(blob.includes("FakeRefreshToken"), false);
});

test("two encryptions of the same token differ (random IV)", () => {
  const ring = loadKeyring(RING_V1);
  const a = encryptCredential(TOKEN, CTX, ring);
  const b = encryptCredential(TOKEN, CTX, ring);
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.ciphertext, b.ciphertext);
});

// ── AAD: the cross-workspace property ───────────────────────────────────────

test("AAD is collection:workspaceId:field", () => {
  assert.equal(envelopeAad(CTX), "google_ads_connections:ws-aaaa:refreshTokenEnc");
});

test("A CIPHERTEXT MOVED TO ANOTHER WORKSPACE FAILS TO DECRYPT", () => {
  // This is the property that makes the tenancy invariant cryptographic rather
  // than a code-review item. It is the single most important test in this file.
  const ring = loadKeyring(RING_V1);
  const env = encryptCredential(TOKEN, CTX, ring);

  assert.throws(
    () => decryptCredential(env, { ...CTX, workspaceId: "ws-bbbb" }, ring),
    CredentialCryptoError,
  );
});

test("a ciphertext moved to another FIELD fails to decrypt", () => {
  const ring = loadKeyring(RING_V1);
  const env = encryptCredential(TOKEN, CTX, ring);
  assert.throws(
    () => decryptCredential(env, { ...CTX, field: "merchantRefreshTokenEnc" }, ring),
    CredentialCryptoError,
  );
});

test("a ciphertext moved to another COLLECTION fails to decrypt", () => {
  const ring = loadKeyring(RING_V1);
  const env = encryptCredential(TOKEN, CTX, ring);
  assert.throws(
    () => decryptCredential(env, { ...CTX, collection: "meta_ads_connections" }, ring),
    CredentialCryptoError,
  );
});

test("tampering with the ciphertext is detected", () => {
  const ring = loadKeyring(RING_V1);
  const env = encryptCredential(TOKEN, CTX, ring);
  const bytes = Buffer.from(env.ciphertext, "base64");
  bytes[0] = bytes[0] ^ 0xff;
  assert.throws(
    () => decryptCredential({ ...env, ciphertext: bytes.toString("base64") }, CTX, ring),
    CredentialCryptoError,
  );
});

test("a wrong key fails to decrypt", () => {
  const env = encryptCredential(TOKEN, CTX, loadKeyring(RING_V1));
  const otherRing = loadKeyring(`1:${randomBytes(32).toString("base64")}`);
  assert.throws(() => decryptCredential(env, CTX, otherRing), CredentialCryptoError);
});

test("every failure gives the SAME message — wrong key, wrong AAD and tampering are indistinguishable", () => {
  const ring = loadKeyring(RING_V1);
  const env = encryptCredential(TOKEN, CTX, ring);
  const messages = new Set<string>();

  const collect = (fn: () => void) => {
    try {
      fn();
    } catch (err) {
      messages.add((err as Error).message);
    }
  };

  collect(() => decryptCredential(env, { ...CTX, workspaceId: "other" }, ring));
  collect(() => decryptCredential(env, { ...CTX, field: "other" }, ring));
  collect(() =>
    decryptCredential(env, CTX, loadKeyring(`1:${randomBytes(32).toString("base64")}`)),
  );

  assert.equal(messages.size, 1, "failure messages must not distinguish the cause");
});

// ── key versioning and rotation ─────────────────────────────────────────────

test("writes use the HIGHEST declared key version", () => {
  const ring = loadKeyring(RING_V2);
  assert.equal(currentKeyVersion(ring), 2);
  assert.equal(encryptCredential(TOKEN, CTX, ring).keyVersion, 2);
});

test("an old ciphertext still decrypts while its key is retained, and rotates forward", () => {
  const v1 = encryptCredential(TOKEN, CTX, loadKeyring(RING_V1));
  assert.equal(v1.keyVersion, 1);

  const ring2 = loadKeyring(RING_V2);
  // Readable without re-wrapping...
  assert.equal(decryptCredential(v1, CTX, ring2), TOKEN);
  assert.equal(needsRotation(v1, ring2), true);

  // ...and re-wrapping preserves the plaintext while moving the version.
  const rotated = rotateEnvelope(v1, CTX, ring2);
  assert.equal(rotated.keyVersion, 2);
  assert.equal(decryptCredential(rotated, CTX, ring2), TOKEN);
  assert.equal(needsRotation(rotated, ring2), false);
});

test("rotation still enforces the AAD binding", () => {
  const v1 = encryptCredential(TOKEN, CTX, loadKeyring(RING_V1));
  assert.throws(
    () => rotateEnvelope(v1, { ...CTX, workspaceId: "ws-other" }, loadKeyring(RING_V2)),
    CredentialCryptoError,
  );
});

test("a retired key version is refused with an actionable message, not a silent failure", () => {
  const v1 = encryptCredential(TOKEN, CTX, loadKeyring(RING_V1));
  const onlyV2 = loadKeyring(`2:${K2}`);
  assert.throws(
    () => decryptCredential(v1, CTX, onlyV2),
    (err: unknown) =>
      err instanceof CredentialCryptoError && /re-run rotation/i.test(err.message),
  );
});

// ── keyring parsing ─────────────────────────────────────────────────────────

test("keyring parsing refuses every malformed input, and never echoes key material", () => {
  const badKey = randomBytes(16).toString("base64"); // wrong length
  const cases: [string | undefined, RegExp][] = [
    [undefined, /not set/i],
    ["", /not set/i],
    ["   ", /not set/i],
    [K1, /"<version>:<base64 key>"/],
    [`x:${K1}`, /non-numeric version/i],
    [`1:${badKey}`, /AES-256 requires 32/],
    [`1:${K1},1:${K2}`, /twice/i],
  ];

  for (const [raw, pattern] of cases) {
    assert.throws(
      () => loadKeyring(raw),
      (err: unknown) => {
        const e = err as Error;
        assert.match(e.message, pattern);
        // Never leak the key bytes while complaining about them.
        assert.equal(e.message.includes(K1), false, "message leaked key material");
        assert.equal(e.message.includes(badKey), false, "message leaked key material");
        return true;
      },
      `input ${JSON.stringify(raw)} should have been refused`,
    );
  }
});

test("refuses to encrypt an empty credential", () => {
  assert.throws(() => encryptCredential("", CTX, loadKeyring(RING_V1)), CredentialCryptoError);
});

test("isCredentialEnvelope rejects partial or wrong-typed shapes", () => {
  assert.equal(isCredentialEnvelope(null), false);
  assert.equal(isCredentialEnvelope("x"), false);
  assert.equal(isCredentialEnvelope({}), false);
  assert.equal(isCredentialEnvelope({ keyVersion: "1", iv: "a", tag: "b", ciphertext: "c" }), false);
  assert.equal(isCredentialEnvelope({ keyVersion: 1, iv: "a", tag: "b" }), false);
  assert.equal(isCredentialEnvelope({ keyVersion: 1, iv: "a", tag: "b", ciphertext: "c" }), true);
});

// ── safeEqualHex ────────────────────────────────────────────────────────────

test("safeEqualHex compares equal-length hex and refuses mismatched/empty", () => {
  const a = randomBytes(32).toString("hex");
  const b = randomBytes(32).toString("hex");
  assert.equal(safeEqualHex(a, a), true);
  assert.equal(safeEqualHex(a, b), false);
  assert.equal(safeEqualHex(a, a.slice(0, 60)), false);
  assert.equal(safeEqualHex("", ""), false);
});
