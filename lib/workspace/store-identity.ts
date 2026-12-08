import type { WorkspaceAttrs } from "../db/models";
import { shopAdminUrl } from "../shopify/shop-domain";

// ─────────────────────────────────────────────────────────────────────────────
// The store's display name and storefront URL (S8). New in Phase 3.
//
// In the SaaS, `Workspace.name` and `websiteUrl` were required: the merchant typed them.
// Here they come from the Shopify `shop` query at install (lib/shopify/api.ts) and are
// ABSENT when that read failed. Ported code that needs a value takes it from here, and the
// fallbacks are FACTS about the store, never guesses:
//   · name        → the shop's own name, else its verified `*.myshopify.com` domain;
//   · websiteUrl  → the shop's primary domain, else `https://{shop}.myshopify.com`, which
//                   serves the same storefront.
// ─────────────────────────────────────────────────────────────────────────────

type StoreFields = Pick<WorkspaceAttrs, "shopDomain" | "name" | "websiteUrl">;

export function storeDisplayName(ws: StoreFields): string {
  return ws.name && ws.name.trim().length > 0 ? ws.name : ws.shopDomain;
}

export function storeWebsiteUrl(ws: StoreFields): string {
  // The fallback is built through `shopAdminUrl`, the one place a shop host is validated
  // and assembled (lib/shopify/boundary.test.ts, "EVERY SHOPIFY HOST IS BUILT THROUGH THE GUARD").
  return ws.websiteUrl && /^https:\/\//.test(ws.websiteUrl) ? ws.websiteUrl : shopAdminUrl(ws.shopDomain, "/");
}
