import { NextResponse, type NextRequest } from "next/server";

// ─────────────────────────────────────────────────────────────────────────────
// The proxy (Next 16's middleware). ONE job: the iframe Content-Security-Policy.
//
// `frame-ancestors https://{shop} https://admin.shopify.com` for the verified-looking
// `?shop=` of a document load, else the generic Shopify pattern. Never X-Frame-Options.
// Proved live in Phase 0b.
//
// THE PROXY DOES NOT AUTHENTICATE. Every page verifies its session token
// (lib/shopify-auth/page.ts) and every API route authenticates first
// (lib/workspace/access.ts). Webhooks verify their HMAC, crons their CRON_SECRET, OAuth
// callbacks their signed state + nonce. The `shop` here only scopes the CSP; it grants
// nothing.
// ─────────────────────────────────────────────────────────────────────────────

const SHOP = /^[a-z0-9]+(?:-[a-z0-9]+)*\.myshopify\.com$/;

export function frameAncestors(shopParam: string | null): string {
  const shop = shopParam && SHOP.test(shopParam) ? `https://${shopParam}` : "https://*.myshopify.com";
  return `frame-ancestors ${shop} https://admin.shopify.com;`;
}

export function proxy(request: NextRequest) {
  const response = NextResponse.next();
  response.headers.set("Content-Security-Policy", frameAncestors(request.nextUrl.searchParams.get("shop")));
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
