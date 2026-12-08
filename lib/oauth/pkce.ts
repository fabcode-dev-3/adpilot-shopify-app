import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// ─────────────────────────────────────────────────────────────────────────────
// PKCE, S256 only.
//
// WHY IT IS HERE AT ALL for a confidential server-side client: PKCE binds the
// authorization code to the request that started the flow. An authorization
// code intercepted in transit — a leaked redirect, a browser extension, a
// referrer log — is useless without the verifier, which never leaves the
// server. It costs one hash and removes a whole class of code-injection attack,
// so "we have a client secret" is not a reason to skip it.
//
// PLAIN IS NOT SUPPORTED, and that is deliberate rather than an omission: with
// `plain` the verifier IS the challenge, so anyone who sees the authorization
// request sees the secret that protects the code. There is no configuration
// that turns it on.
//
// PURE: no I/O, no clock.
// ─────────────────────────────────────────────────────────────────────────────

export const PKCE_METHOD = "S256" as const;

/** RFC 7636 allows 43–128 characters. 32 random bytes → 43 base64url chars. */
export const PKCE_VERIFIER_BYTES = 32;
export const PKCE_VERIFIER_MIN_LENGTH = 43;
export const PKCE_VERIFIER_MAX_LENGTH = 128;

/** The unreserved set RFC 7636 permits. base64url output is a subset of it. */
const VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]+$/;

export interface PkcePair {
  verifier: string;
  challenge: string;
  method: typeof PKCE_METHOD;
}

export function createPkcePair(): PkcePair {
  const verifier = randomBytes(PKCE_VERIFIER_BYTES).toString("base64url");
  return { verifier, challenge: deriveChallenge(verifier), method: PKCE_METHOD };
}

/** `BASE64URL(SHA256(ASCII(verifier)))`, per RFC 7636 §4.2. */
export function deriveChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export function isValidVerifier(verifier: unknown): verifier is string {
  return (
    typeof verifier === "string" &&
    verifier.length >= PKCE_VERIFIER_MIN_LENGTH &&
    verifier.length <= PKCE_VERIFIER_MAX_LENGTH &&
    VERIFIER_PATTERN.test(verifier)
  );
}

/**
 * Does this verifier match that challenge?
 *
 * Timing-safe, and it REFUSES A MALFORMED VERIFIER rather than hashing it: an
 * over-long or wrong-alphabet verifier is not a near-miss to be compared, it is
 * a value the spec does not permit, and hashing it anyway would let a caller
 * probe with inputs the authorization server would never have accepted.
 */
export function verifyChallenge(verifier: string, challenge: string): boolean {
  if (!isValidVerifier(verifier)) return false;
  if (typeof challenge !== "string" || challenge.length === 0) return false;

  const derived = Buffer.from(deriveChallenge(verifier));
  const provided = Buffer.from(challenge);

  if (derived.byteLength !== provided.byteLength) return false;
  return timingSafeEqual(derived, provided);
}
