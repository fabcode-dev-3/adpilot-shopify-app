import type { SyncStatusView } from "../shopify/sync-status";
import type { ShopifySyncResponse } from "./shopify-sync-view";

// The products panel's view of `GET /api/shopify/sync` (Phase 5). PURE (type-only imports),
// so both the server page (first paint) and the client panel (polling) can call it: a
// function exported from a "use client" module cannot be called on the server.

export interface ShopifySyncView {
  connected: boolean;
  shopDomain: string | null;
  status: string | null;
  hasCredential: boolean;
  syncStatus: SyncStatusView | null;
  lastSyncedAt: string | null;
  products: { total: number; available: number } | null;
  refreshProblem: { code: string; message: string; at: string } | null;
}

export function toShopifySyncView(body: ShopifySyncResponse): ShopifySyncView {
  if (!body.connected) {
    return {
      connected: false,
      shopDomain: null,
      status: null,
      hasCredential: false,
      syncStatus: null,
      lastSyncedAt: null,
      products: null,
      refreshProblem: null,
    };
  }
  return {
    connected: true,
    shopDomain: body.shopDomain,
    status: body.status,
    hasCredential: body.hasCredential,
    syncStatus: body.syncStatus,
    lastSyncedAt: body.sync.lastSyncedAt,
    products: body.products,
    refreshProblem: body.refreshProblem,
  };
}
