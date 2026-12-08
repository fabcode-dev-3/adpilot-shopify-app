import type {
  WorkspaceAttrs,
  GoogleAdsConnectionAttrs,
  MetaAdsConnectionAttrs,
  ShopifyConnectionAttrs,
  ConnectionStatus,
  MerchantStatus,
  ConnectionErrorCode,
} from "../db/models";
import { selectedMetaPixel } from "../meta-ads/pixel";
import { storeDisplayName, storeWebsiteUrl } from "./store-identity";

// ─────────────────────────────────────────────────────────────────────────────
// THE ALLOW-LISTS. This is the primary control on what a connection may tell a
// client; `serializeDoc`'s deny-list is only defence in depth behind it.
//
// WHY AN ALLOW-LIST AND NOT A DENY-LIST (decision D7): a field added to
// `GoogleAdsConnection` tomorrow is INVISIBLE to every client until someone
// deliberately names it here. With a deny-list the default is exposure and
// safety depends on predicting what a future field will be called — and the
// field that leaks is always the one nobody predicted.
//
// Nothing here is derived from a credential. `hasCredential` is a boolean about
// presence, and a boolean about presence is not a fragment of the secret.
//
// PURE: no I/O, no DB. Types only from the models, which erase.
// ─────────────────────────────────────────────────────────────────────────────

export interface PublicWorkspace {
  id: string;
  name: string;
  websiteUrl: string;
  businessKind: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  /** The `*.myshopify.com` domain this installation belongs to. */
  shopDomain: string;
  // Phase 3: the SaaS `role` ("owner" | "member") is not ported. There are no teams;
  // Shopify staff permissions decide who opens the app (Rule 2, S6).
}

export function toPublicWorkspace(workspace: WorkspaceAttrs): PublicWorkspace {
  return {
    id: workspace._id,
    // Shopify-sourced and optional here (S8); the fallbacks are facts about the store.
    name: storeDisplayName(workspace),
    websiteUrl: storeWebsiteUrl(workspace),
    businessKind: workspace.businessKind,
    status: workspace.status,
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
    shopDomain: workspace.shopDomain,
  };
}

export interface PublicGoogleConnection {
  platform: "google";
  status: ConnectionStatus;
  /** Configuration, not a secret — but never rendered in a URL or a log. */
  customerId: string;
  loginCustomerId: string | null;
  accountName: string | null;
  currencyCode: string | null;
  timeZone: string | null;
  merchantCenterId: string | null;
  merchantStatus: MerchantStatus;
  /**
   * When the recorded Merchant Center id was CONFIRMED linked to the selected
   * Ads customer (chosen from a live detection). Null = recorded without
   * confirmation (manual entry), or not recorded.
   */
  merchantLinkVerifiedAt: Date | null;
  /** Classified code from the closed set — never a provider message. */
  merchantLastErrorCode: ConnectionErrorCode | null;
  /** As granted. Lets the UI say "authorize product feed access" precisely. */
  scopes: string[];
  merchantScopes: string[];
  /** Presence only. Never the envelope, the IV or the tag. */
  hasCredential: boolean;
  hasMerchantCredential: boolean;
  connectedAt: Date;
  lastVerifiedAt: Date | null;
  lastErrorCode: ConnectionErrorCode | null;
  lastErrorAt: Date | null;
}

export function toPublicGoogleConnection(
  conn: GoogleAdsConnectionAttrs,
): PublicGoogleConnection {
  return {
    platform: "google",
    status: conn.status as ConnectionStatus,
    customerId: conn.customerId,
    loginCustomerId: conn.loginCustomerId ?? null,
    accountName: conn.accountName ?? null,
    currencyCode: conn.currencyCode ?? null,
    timeZone: conn.timeZone ?? null,
    merchantCenterId: conn.merchantCenterId ?? null,
    merchantStatus: conn.merchantStatus as MerchantStatus,
    merchantLinkVerifiedAt: conn.merchantLinkVerifiedAt ?? null,
    merchantLastErrorCode:
      (conn.merchantLastErrorCode as ConnectionErrorCode | undefined) ?? null,
    scopes: conn.scopes ?? [],
    merchantScopes: conn.merchantScopes ?? [],
    hasCredential: conn.refreshTokenEnc != null,
    hasMerchantCredential: conn.merchantRefreshTokenEnc != null,
    connectedAt: conn.connectedAt,
    lastVerifiedAt: conn.lastVerifiedAt ?? null,
    lastErrorCode: (conn.lastErrorCode as ConnectionErrorCode | undefined) ?? null,
    lastErrorAt: conn.lastErrorAt ?? null,
  };
}

export interface PublicMetaConnection {
  platform: "meta";
  status: ConnectionStatus;
  /**
   * NULL UNTIL THE PICKER RUNS. Both are absent on a freshly connected
   * Workspace, which is the `connected_no_account` / `connected_no_page` state
   * — so the type says so rather than claiming a value that is not there.
   */
  adAccountId: string | null;
  pageId: string | null;
  accountName: string | null;
  currencyCode: string | null;
  timeZone: string | null;
  scopes: string[];
  hasCredential: boolean;
  connectedAt: Date;
  lastVerifiedAt: Date | null;
  lastErrorCode: ConnectionErrorCode | null;
  lastErrorAt: Date | null;
  tokenExpiresAt: Date | null;
  /**
   * The Meta Pixel for Sales, ONLY while it is still verified for the current
   * ad account (see `selectedMetaPixel`). Null = none selected.
   */
  pixelId: string | null;
  pixelName: string | null;
}

export interface PublicShopifyConnection {
  platform: "shopify";
  status: ConnectionStatus;
  /** The permanent `*.myshopify.com` domain. Not a credential. */
  shopDomain: string;
  scopes: string[];
  hasCredential: boolean;
  installedAt: Date;
  lastVerifiedAt: Date | null;
  /** NULL means never synced — never zero, and never a fabricated date. */
  lastProductSyncAt: Date | null;
  lastErrorCode: ConnectionErrorCode | null;
  lastErrorAt: Date | null;
}

/**
 * AN ALLOW-LIST, like its two siblings (D7).
 *
 * A field added to `ShopifyConnection` is invisible to the client until someone
 * deliberately adds it here — which is what keeps `accessTokenEnc` out by
 * construction rather than by the `serializeDoc` deny-list catching it. The
 * deny-list is defence in depth; this is the defence.
 *
 * NO `tokenExpiresAt`, because a Shopify offline token has no expiry. Reporting
 * a null one would invite a reader to treat it as "not recorded" when there is
 * genuinely no such value.
 */
export function toPublicShopifyConnection(
  conn: ShopifyConnectionAttrs,
): PublicShopifyConnection {
  return {
    platform: "shopify",
    status: conn.status as ConnectionStatus,
    shopDomain: conn.shopDomain,
    scopes: conn.scopes ?? [],
    hasCredential: conn.accessTokenEnc != null,
    installedAt: conn.installedAt,
    lastVerifiedAt: conn.lastVerifiedAt ?? null,
    lastProductSyncAt: conn.lastProductSyncAt ?? null,
    lastErrorCode: (conn.lastErrorCode as ConnectionErrorCode | undefined) ?? null,
    lastErrorAt: conn.lastErrorAt ?? null,
  };
}

export function toPublicMetaConnection(
  conn: MetaAdsConnectionAttrs,
): PublicMetaConnection {
  return {
    platform: "meta",
    status: conn.status as ConnectionStatus,
    adAccountId: conn.adAccountId ?? null,
    pageId: conn.pageId ?? null,
    accountName: conn.accountName ?? null,
    currencyCode: conn.currencyCode ?? null,
    timeZone: conn.timeZone ?? null,
    scopes: conn.scopes ?? [],
    hasCredential: conn.accessTokenEnc != null,
    connectedAt: conn.connectedAt,
    lastVerifiedAt: conn.lastVerifiedAt ?? null,
    lastErrorCode: (conn.lastErrorCode as ConnectionErrorCode | undefined) ?? null,
    lastErrorAt: conn.lastErrorAt ?? null,
    tokenExpiresAt: conn.tokenExpiresAt ?? null,
    pixelId: selectedMetaPixel(conn)?.pixelId ?? null,
    pixelName: selectedMetaPixel(conn)?.pixelName ?? null,
  };
}
