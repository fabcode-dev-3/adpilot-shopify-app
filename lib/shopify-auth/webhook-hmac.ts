import { createHmac, timingSafeEqual } from "node:crypto";

// Webhook authenticity (CLAUDE.md §6): HMAC-SHA256 over the RAW request body, base64,
// keyed with SHOPIFY_API_SECRET, compared in constant time. The caller must read the body
// with `await request.text()` BEFORE any JSON parse — a re-serialised body would not match.
// Proved live in Phase 0b (valid → 200, forged/missing → 401).

export function verifyWebhookHmac(rawBody: string, hmacHeader: string | null | undefined, secret: string): boolean {
  if (!hmacHeader || !secret) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(hmacHeader)) return false;
  const digest = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  const given = Buffer.from(hmacHeader, "base64");
  return given.length === digest.length && timingSafeEqual(given, digest);
}
