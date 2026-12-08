import { shopAdminUrl } from "../shopify/shop-domain";
import type { ShopifyAppConfig } from "./app-config";

// ─────────────────────────────────────────────────────────────────────────────
// Shopify token endpoint calls: TOKEN EXCHANGE (expiring offline token) and REFRESH.
// Both proved live in Phase 0b. Direct HTTPS (S1), so no library logs a token.
//
// The returned tokens are plaintext and must go straight to lib/shopify/credentials.ts
// for encryption. They are never logged, returned to a browser, or put in a job payload.
//
// OUTCOMES ARE CLASSIFIED, never passed through as provider text:
//   exchange: `invalid_subject_token` (HTTP 400: the ID token expired between the browser
//             and here) → the API answers 401 + retry header so App Bridge retries with a
//             fresh token (PHASE0_REPORT F2).
//   refresh:  `terminal` (HTTP 400/401: the refresh token is expired or revoked) → mark
//             the connection needs-reauth; `transient` (network, 429, 5xx) → retry later.
// ─────────────────────────────────────────────────────────────────────────────

const TIMEOUT_MS = 15_000;

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  /** Seconds, from `expires_in`. */
  expiresIn: number;
  /** Seconds, from `refresh_token_expires_in`. */
  refreshTokenExpiresIn: number;
  /** Granted scopes, from `scope` (comma separated). */
  scopes: string[];
}

export type ExchangeResult =
  | { ok: true; tokens: TokenSet }
  | { ok: false; kind: "invalid_subject_token" | "transient" | "rejected" | "malformed"; status: number };

export type RefreshResult =
  | { ok: true; tokens: TokenSet }
  | { ok: false; kind: "terminal" | "transient" | "malformed"; status: number };

/** Validate a token response. Returns null rather than coercing a bad one. */
export function parseTokenResponse(json: unknown): TokenSet | null {
  if (typeof json !== "object" || json === null) return null;
  const j = json as Record<string, unknown>;
  const ok =
    typeof j.access_token === "string" &&
    j.access_token.length > 0 &&
    typeof j.refresh_token === "string" &&
    j.refresh_token.length > 0 &&
    typeof j.expires_in === "number" &&
    j.expires_in > 0 &&
    typeof j.refresh_token_expires_in === "number" &&
    j.refresh_token_expires_in > 0;
  if (!ok) return null;
  const scopes =
    typeof j.scope === "string"
      ? j.scope
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  return {
    accessToken: j.access_token as string,
    refreshToken: j.refresh_token as string,
    expiresIn: j.expires_in as number,
    refreshTokenExpiresIn: j.refresh_token_expires_in as number,
    scopes,
  };
}

async function postTokenEndpoint(
  shop: string,
  body: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<{ status: number; json: unknown } | null> {
  try {
    const res = await fetchImpl(shopAdminUrl(shop, "/admin/oauth/access_token"), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams(body).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  } catch {
    return null; // network / timeout
  }
}

export async function exchangeForOfflineToken(
  shop: string,
  idToken: string,
  app: ShopifyAppConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<ExchangeResult> {
  const r = await postTokenEndpoint(
    shop,
    {
      client_id: app.apiKey,
      client_secret: app.apiSecret,
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: idToken,
      subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
      requested_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
      expiring: "1",
    },
    fetchImpl,
  );
  if (!r) return { ok: false, kind: "transient", status: 0 };
  if (r.status === 200) {
    const tokens = parseTokenResponse(r.json);
    return tokens ? { ok: true, tokens } : { ok: false, kind: "malformed", status: 200 };
  }
  if (r.status === 400) return { ok: false, kind: "invalid_subject_token", status: 400 };
  if (r.status === 429 || r.status >= 500) return { ok: false, kind: "transient", status: r.status };
  return { ok: false, kind: "rejected", status: r.status };
}

export async function refreshOfflineToken(
  shop: string,
  refreshToken: string,
  app: ShopifyAppConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<RefreshResult> {
  const r = await postTokenEndpoint(
    shop,
    {
      client_id: app.apiKey,
      client_secret: app.apiSecret,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    },
    fetchImpl,
  );
  if (!r) return { ok: false, kind: "transient", status: 0 };
  if (r.status === 200) {
    const tokens = parseTokenResponse(r.json);
    return tokens ? { ok: true, tokens } : { ok: false, kind: "malformed", status: 200 };
  }
  if (r.status === 400 || r.status === 401) return { ok: false, kind: "terminal", status: r.status };
  return { ok: false, kind: "transient", status: r.status };
}
