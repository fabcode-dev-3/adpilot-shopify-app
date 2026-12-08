import { createHmac } from "node:crypto";

// Test-only helpers. Fake keys and secrets made up for tests; nothing real.

export const TEST_APP = { apiKey: "test-api-key", apiSecret: "test-api-secret-0123456789", apiVersion: "2026-10" };

const b64url = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

/** Sign a session-token-shaped JWT. Override any claim (or the header) to build a bad one. */
export function signSessionToken(
  claims: Record<string, unknown> = {},
  opts: { secret?: string; header?: Record<string, unknown>; now?: Date } = {},
): string {
  const nowS = Math.floor((opts.now ?? new Date()).getTime() / 1000);
  const payload = {
    iss: "https://demo-shop.myshopify.com/admin",
    dest: "https://demo-shop.myshopify.com",
    aud: TEST_APP.apiKey,
    sub: "42",
    exp: nowS + 60,
    nbf: nowS - 1,
    iat: nowS - 1,
    jti: "jti-1",
    sid: "sid-1",
    ...claims,
  };
  const head = b64url(opts.header ?? { alg: "HS256", typ: "JWT" });
  const body = b64url(payload);
  const sig = createHmac("sha256", opts.secret ?? TEST_APP.apiSecret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

export function webhookHmac(rawBody: string, secret = TEST_APP.apiSecret): string {
  return createHmac("sha256", secret).update(rawBody, "utf8").digest("base64");
}
