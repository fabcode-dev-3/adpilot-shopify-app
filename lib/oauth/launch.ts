import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { OAuthFlow } from "./state";
import { shopAdminUrl } from "../shopify/shop-domain";

// ─────────────────────────────────────────────────────────────────────────────
// S7: GOOGLE / META OAUTH FROM AN EMBEDDED APP. NEW IN THIS APP (Phase 6).
//
// Consent screens refuse to load inside the Shopify admin iframe, so the flow runs at
// the TOP LEVEL. The SaaS bound "the browser that started the flow" to "the browser
// that finishes it" with its login session cookie. There is no such cookie here (no
// cookie authenticates anything inside the iframe), so the binding is rebuilt:
//
//   1. iframe:  POST /api/connections/{google,meta}/start   (session token)
//               → signed state + flow row + a SINGLE-USE LAUNCH TICKET (60 s)
//               → `{ launchUrl }` = <redirect-URI origin>/oauth/launch?ticket=…
//   2. top:     open(launchUrl, "_top")
//               /oauth/launch claims the ticket ATOMICALLY, sets a FIRST-PARTY
//               `HttpOnly; Secure; SameSite=Lax` cookie holding a HASH of the nonce,
//               and 302s to the provider.
//   3. top:     the provider returns to /api/oauth/{google,meta}/callback on the SAME
//               origin (the launch URL is built from the redirect URI's origin, so the
//               cookie and the callback can never be on different hosts — the SaaS's
//               "started on one origin, returned to another" refusal is structural here).
//               The callback requires cookie hash == hash(state nonce), then claims the
//               nonce atomically, then exchanges the code.
//   4. top:     302 to https://{shop}/admin/apps/{client_id}/app/…, which reopens the
//               app embedded (proved live in Phase 0b).
//
// WHAT THE COOKIE PROVES: a crafted callback URL sent to a victim fails, because the
// victim's browser never visited OUR launch page for that flow. A leaked launch URL is
// useless after 60 s or one use. The cookie holds a hash, so even it is not the nonce.
//
// PURE apart from randomness: no I/O, no clock, no env.
// ─────────────────────────────────────────────────────────────────────────────

/** The top-level page that turns a ticket into a cookie + provider redirect. */
export const LAUNCH_PATH = "/oauth/launch";

/** One minute: the click that opens it is immediate. */
export const LAUNCH_TICKET_TTL_SECONDS = 60;

/** The cookie lives as long as the state. */
export const NONCE_COOKIE_MAX_AGE_SECONDS = 600;

/** Sent only to the callbacks. */
export const NONCE_COOKIE_PATH = "/api/oauth";

/**
 * One cookie PER FLOW, so starting Google and then Meta in two tabs does not make the
 * first one fail. Never holds anything but a hash.
 */
export function nonceCookieName(flow: OAuthFlow): string {
  return `adpilot_oauth_${flow}`;
}

export function generateLaunchTicket(): string {
  return randomBytes(32).toString("base64url");
}

/** SHA-256, base64url. Used for the ticket (stored) and the nonce (cookie). */
export function hashValue(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

/**
 * The launch URL, ON THE REDIRECT URI'S ORIGIN. The cookie set by the launch page is
 * then always readable by the callback, whatever host the merchant's admin loaded the
 * app from.
 */
export function launchUrlFor(redirectUri: string, ticket: string): string {
  const url = new URL(LAUNCH_PATH, new URL(redirectUri).origin);
  url.searchParams.set("ticket", ticket);
  return url.toString();
}

export function nonceCookieHeader(flow: OAuthFlow, nonce: string): string {
  return [
    `${nonceCookieName(flow)}=${hashValue(nonce)}`,
    `Path=${NONCE_COOKIE_PATH}`,
    `Max-Age=${NONCE_COOKIE_MAX_AGE_SECONDS}`,
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
  ].join("; ");
}

/** Expire the cookie. Sent on every callback outcome, success or not. */
export function clearNonceCookieHeader(flow: OAuthFlow): string {
  return [`${nonceCookieName(flow)}=`, `Path=${NONCE_COOKIE_PATH}`, "Max-Age=0", "HttpOnly", "Secure", "SameSite=Lax"].join(
    "; ",
  );
}

/** Read one cookie from a `Cookie` header. Null when absent. */
export function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      const value = part.slice(eq + 1).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

/** Constant-time: does the cookie hold the hash of this nonce? */
export function cookieMatchesNonce(cookieValue: string | null, nonce: string): boolean {
  if (!cookieValue) return false;
  const expected = Buffer.from(hashValue(nonce));
  const provided = Buffer.from(cookieValue);
  if (expected.byteLength !== provided.byteLength) return false;
  return timingSafeEqual(expected, provided);
}

const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Where a top-level callback sends the merchant: back INTO the Shopify admin, which
 * reopens the app embedded at `appPath` with a fresh session token. Built through
 * `shopAdminUrl` (the one place a Shopify host is built), with a literal app path.
 */
export function adminAppUrl(
  shop: string,
  clientId: string,
  appPath: string,
  params: Record<string, string> = {},
): string {
  if (!CLIENT_ID.test(clientId)) throw new Error("The Shopify client id is not usable in an admin URL.");
  if (!appPath.startsWith("/app")) throw new Error("A return path must be one of this app's own pages.");
  const query = new URLSearchParams(params).toString();
  return shopAdminUrl(shop, `/admin/apps/${clientId}${appPath}${query ? `?${query}` : ""}`);
}
