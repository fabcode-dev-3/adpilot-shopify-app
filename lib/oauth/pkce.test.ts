import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  createPkcePair,
  deriveChallenge,
  isValidVerifier,
  verifyChallenge,
  PKCE_METHOD,
  PKCE_VERIFIER_MIN_LENGTH,
  PKCE_VERIFIER_MAX_LENGTH,
} from "./pkce";

test("the method is S256 — `plain` is not supported at all", () => {
  assert.equal(PKCE_METHOD, "S256");
  const pair = createPkcePair();
  assert.equal(pair.method, "S256");
  // With `plain` the verifier IS the challenge, so anyone who sees the
  // authorization request sees the secret protecting the code.
  assert.notEqual(pair.verifier, pair.challenge);
});

test("a generated pair verifies against itself", () => {
  const { verifier, challenge } = createPkcePair();
  assert.equal(verifyChallenge(verifier, challenge), true);
});

test("the challenge is exactly BASE64URL(SHA256(ASCII(verifier))) per RFC 7636", () => {
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const expected = createHash("sha256").update(verifier, "ascii").digest("base64url");
  assert.equal(deriveChallenge(verifier), expected);
  // No padding, no + or / — base64url, as the spec requires.
  assert.equal(/^[A-Za-z0-9\-_]+$/.test(deriveChallenge(verifier)), true);
});

test("verifiers are unique across generations", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 200; i += 1) {
    const { verifier } = createPkcePair();
    assert.equal(seen.has(verifier), false, "verifier repeated");
    seen.add(verifier);
  }
});

test("a generated verifier sits inside RFC 7636's length range and alphabet", () => {
  const { verifier } = createPkcePair();
  assert.ok(verifier.length >= PKCE_VERIFIER_MIN_LENGTH);
  assert.ok(verifier.length <= PKCE_VERIFIER_MAX_LENGTH);
  assert.equal(/^[A-Za-z0-9\-._~]+$/.test(verifier), true);
  assert.equal(isValidVerifier(verifier), true);
});

test("A WRONG VERIFIER DOES NOT VERIFY — the whole point of PKCE", () => {
  const a = createPkcePair();
  const b = createPkcePair();
  assert.equal(verifyChallenge(b.verifier, a.challenge), false);
  assert.equal(verifyChallenge(a.verifier, b.challenge), false);
});

test("a verifier altered by one character does not verify", () => {
  const { verifier, challenge } = createPkcePair();
  const flipped = (verifier[0] === "A" ? "B" : "A") + verifier.slice(1);
  assert.equal(verifyChallenge(flipped, challenge), false);
});

test("MALFORMED VERIFIERS ARE REFUSED RATHER THAN HASHED", () => {
  // An over-long or wrong-alphabet verifier is not a near-miss to compare — it
  // is a value the spec does not permit, and hashing it anyway would let a
  // caller probe with inputs the authorization server would never accept.
  const { challenge } = createPkcePair();

  const tooShort = "a".repeat(PKCE_VERIFIER_MIN_LENGTH - 1);
  const tooLong = "a".repeat(PKCE_VERIFIER_MAX_LENGTH + 1);
  const badAlphabet = "a".repeat(42) + "+";
  const withSpace = "a".repeat(42) + " ";

  for (const bad of [tooShort, tooLong, badAlphabet, withSpace, ""]) {
    assert.equal(isValidVerifier(bad), false, `"${bad.slice(0, 12)}…" should be invalid`);
    assert.equal(verifyChallenge(bad, challenge), false);
  }
});

test("isValidVerifier rejects non-strings", () => {
  for (const value of [undefined, null, 42, {}, []]) {
    assert.equal(isValidVerifier(value), false);
  }
});

test("an empty or non-string challenge never verifies", () => {
  const { verifier } = createPkcePair();
  assert.equal(verifyChallenge(verifier, ""), false);
  assert.equal(verifyChallenge(verifier, "not-the-challenge"), false);
});

test("a verifier at each length boundary is accepted", () => {
  // 43 and 128 are both legal; off-by-one here would reject valid flows.
  assert.equal(isValidVerifier("a".repeat(PKCE_VERIFIER_MIN_LENGTH)), true);
  assert.equal(isValidVerifier("a".repeat(PKCE_VERIFIER_MAX_LENGTH)), true);
});
