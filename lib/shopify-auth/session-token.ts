import { createHmac, timingSafeEqual } from "node:crypto";
import { checkShopDomain } from "../shopify/shop-domain";

// ─────────────────────────────────────────────────────────────────────────────
// THE ONLY PLACE A SHOPIFY SESSION (ID) TOKEN IS VERIFIED (CLAUDE.md §3).
//
// A session token is an HS256 JWT signed with SHOPIFY_API_SECRET, lifetime ~1 minute.
// Checks, all required:
//   · signature (HS256, constant-time compare), header alg must be HS256;
//   · exp (with 10 s clock tolerance) and nbf;
//   · aud === SHOPIFY_API_KEY;
//   · iss host === dest host, and dest is a valid `*.myshopify.com` domain.
//
// The shop (tenant) is `dest`, and only after every check passes.
//
// WHY NOT @shopify/shopify-api's decodeSessionToken (decided in Phase 2): its error
// message embeds the raw token ("Failed to parse session token '<token>'"), so a logged
// error would leak a credential; and it does not check iss/dest. This verifier was proved
// against real admin tokens in the Phase 0b spike.
//
// NO RESULT OR ERROR EVER CONTAINS THE TOKEN.
// ─────────────────────────────────────────────────────────────────────────────

export const CLOCK_TOLERANCE_SECONDS = 10;

export interface VerifiedSession {
  /** The verified `*.myshopify.com` shop domain (from `dest`). The tenant. */
  shop: string;
  /** Shopify staff user id (`sub`), or null when absent. S6. */
  staffUserId: string | null;
  /** Session id (`sid`), or null. */
  sessionId: string | null;
  /** Token expiry. */
  expiresAt: Date;
}

export type SessionTokenFailure =
  | "missing"
  | "malformed"
  | "bad_algorithm"
  | "bad_signature"
  | "bad_payload"
  | "expired"
  | "not_yet_valid"
  | "wrong_audience"
  | "bad_dest_or_iss"
  | "iss_dest_mismatch"
  | "dest_not_shop";

export type SessionTokenResult = { ok: true; session: VerifiedSession } | { ok: false; reason: SessionTokenFailure };

function b64urlDecode(segment: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]*$/.test(segment)) return null;
  return Buffer.from(segment, "base64url");
}

export function verifySessionToken(
  token: string | null | undefined,
  app: { apiKey: string; apiSecret: string },
  now: Date = new Date(),
): SessionTokenResult {
  if (!token) return { ok: false, reason: "missing" };
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) return { ok: false, reason: "malformed" };

  const headerBuf = b64urlDecode(parts[0]);
  const payloadBuf = b64urlDecode(parts[1]);
  const sigBuf = b64urlDecode(parts[2]);
  if (!headerBuf || !payloadBuf || !sigBuf) return { ok: false, reason: "malformed" };

  let header: Record<string, unknown>;
  try {
    header = JSON.parse(headerBuf.toString("utf8"));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (header.alg !== "HS256") return { ok: false, reason: "bad_algorithm" };

  const expected = createHmac("sha256", app.apiSecret).update(`${parts[0]}.${parts[1]}`).digest();
  if (sigBuf.length !== expected.length || !timingSafeEqual(sigBuf, expected)) {
    return { ok: false, reason: "bad_signature" };
  }

  let p: Record<string, unknown>;
  try {
    p = JSON.parse(payloadBuf.toString("utf8"));
  } catch {
    return { ok: false, reason: "bad_payload" };
  }
  if (typeof p !== "object" || p === null) return { ok: false, reason: "bad_payload" };

  const nowS = Math.floor(now.getTime() / 1000);
  if (typeof p.exp !== "number" || p.exp + CLOCK_TOLERANCE_SECONDS < nowS) return { ok: false, reason: "expired" };
  if (typeof p.nbf === "number" && p.nbf - CLOCK_TOLERANCE_SECONDS > nowS) return { ok: false, reason: "not_yet_valid" };
  if (p.aud !== app.apiKey) return { ok: false, reason: "wrong_audience" };

  let destHost: string;
  let issHost: string;
  try {
    destHost = new URL(String(p.dest)).hostname;
    issHost = new URL(String(p.iss)).hostname;
  } catch {
    return { ok: false, reason: "bad_dest_or_iss" };
  }
  if (destHost !== issHost) return { ok: false, reason: "iss_dest_mismatch" };
  const shop = checkShopDomain(destHost);
  if (!shop.ok) return { ok: false, reason: "dest_not_shop" };

  return {
    ok: true,
    session: {
      shop: shop.domain,
      staffUserId: typeof p.sub === "string" && p.sub.length > 0 ? p.sub : null,
      sessionId: typeof p.sid === "string" && p.sid.length > 0 ? p.sid : null,
      expiresAt: new Date(p.exp * 1000),
    },
  };
}

/** `Authorization: Bearer <token>` → token, else null. */
export function bearerToken(header: string | null | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return m ? m[1] : null;
}
