import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { bearerToken } from "./session-token";
import { sessionFromToken, type ShopSession } from "./session";

// ─────────────────────────────────────────────────────────────────────────────
// Session for SERVER COMPONENTS (pages). S12, confirmed live in Phase 0b.
//
// The token is taken from `?id_token` (a document load from the admin) or from the
// `Authorization` header (Next client navigations and App Bridge's bounce re-request).
// When neither verifies, the page redirects to /bounce with every query param except
// `id_token`, plus `shopify-reload=<path?params>`. App Bridge then re-requests the page
// with `fetch()` + `Authorization` (header `X-Shopify-Bounce: 1`) and writes the HTML in.
// ─────────────────────────────────────────────────────────────────────────────

export type PageSearchParams = Record<string, string | string[] | undefined>;

/** The query string minus `id_token` and any old `shopify-reload`. */
export function passThroughParams(sp: PageSearchParams): URLSearchParams {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) {
    if (k === "id_token" || k === "shopify-reload" || typeof v !== "string") continue;
    out.set(k, v);
  }
  return out;
}

/** The bounce URL for a page path (must be a same-origin, rooted path). */
export function bounceUrl(path: string, sp: PageSearchParams): string {
  if (!path.startsWith("/") || path.startsWith("//")) throw new Error("bounceUrl needs a rooted path");
  const params = passThroughParams(sp);
  const reload = params.toString() ? `${path}?${params.toString()}` : path;
  params.set("shopify-reload", reload);
  return `/bounce?${params.toString()}`;
}

/** The verified session for this page request, or a redirect to the bounce page. */
export async function requirePageSession(path: string, sp: PageSearchParams): Promise<ShopSession> {
  const fromUrl = typeof sp.id_token === "string" ? sp.id_token : null;
  const fromHeader = bearerToken((await headers()).get("authorization"));
  const session = sessionFromToken(fromUrl) ?? sessionFromToken(fromHeader);
  if (!session) redirect(bounceUrl(path, sp));
  return session;
}
