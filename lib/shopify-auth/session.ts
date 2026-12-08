import { loadShopifyAppConfig } from "./app-config";
import { bearerToken, verifySessionToken, type VerifiedSession } from "./session-token";

// ─────────────────────────────────────────────────────────────────────────────
// Turning a request into a verified shop session (CLAUDE.md §3 "the one door").
//
// Where the token comes from (proved live in Phase 0b):
//   · API fetches, Next client navigations, and App Bridge's bounce re-request:
//     `Authorization: Bearer <id token>`;
//   · a document load from the admin: `?id_token=` in the URL (pages only, see page.ts).
//
// A failed check is 401 with `X-Shopify-Retry-Invalid-Session-Request: 1`, so App Bridge
// fetches a new token and retries once. There is no login page to redirect to.
// ─────────────────────────────────────────────────────────────────────────────

export const RETRY_HEADER = "X-Shopify-Retry-Invalid-Session-Request";

export interface ShopSession extends VerifiedSession {
  /** The raw ID token. Needed ONLY for token exchange; never logged or returned. */
  idToken: string;
}

/** 401 + retry header. The body names no reason an attacker could use. */
export function unauthorizedResponse(): Response {
  return Response.json(
    { error: "unauthorized", message: "Your Shopify session could not be verified. Reload the app." },
    { status: 401, headers: { [RETRY_HEADER]: "1" } },
  );
}

/** Verify a raw token. Null when it is missing or fails any check. */
export function sessionFromToken(token: string | null | undefined): ShopSession | null {
  if (!token) return null;
  let app;
  try {
    app = loadShopifyAppConfig();
  } catch {
    return null; // misconfigured app: nothing can be verified
  }
  const r = verifySessionToken(token, app);
  return r.ok ? { ...r.session, idToken: token } : null;
}

/** For API routes: the session from the Authorization header, or null. */
export function sessionFromRequest(request: Request): ShopSession | null {
  return sessionFromToken(bearerToken(request.headers.get("authorization")));
}

/**
 * For API routes: the verified session, or a ready 401 Response. Call it FIRST, before
 * parsing the body (CLAUDE.md §3).
 */
export function requireShopSession(request: Request): ShopSession | Response {
  return sessionFromRequest(request) ?? unauthorizedResponse();
}
