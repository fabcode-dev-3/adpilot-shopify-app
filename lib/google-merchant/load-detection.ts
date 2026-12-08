import { findGoogleConnection } from "../db/repo/connections";
import { searchGoogleAds } from "../google-ads/api";
import { GOOGLE_CONTENT_SCOPE } from "../oauth/scopes";
import { listMerchantAccounts } from "./api";
import {
  parseProductLinkRows,
  runMerchantDetection,
  type LinkedMerchantRead,
  type MerchantDetection,
} from "./detection";

// ─────────────────────────────────────────────────────────────────────────────
// The Merchant Center picker's loader, callable from a SERVER COMPONENT and
// from the API route — ONE implementation, the same shape as
// `lib/google-ads/account-list.ts` (decision D24).
//
// KEYED ON THE CURRENTLY SELECTED ADS CUSTOMER, read fresh from the connection
// on every call. Changing the Ads account therefore changes this answer the
// next time it is asked; nothing about a previous customer is cached.
//
// SPENDS: one Google Ads read (`product_link`) and, only when the `content`
// grant exists, one Merchant API read. That is why it is called from the
// picker page a merchant navigates to, and never from the settings page
// (§3.6.5 — a settings page never spends).
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GAQL for the Ads↔Merchant links. Field names verified against
 * `google/ads/googleads/v25/resources/product_link.proto` (register item V5).
 */
export const MERCHANT_PRODUCT_LINK_QUERY =
  "SELECT product_link.product_link_id, product_link.type, " +
  "product_link.merchant_center.merchant_center_id " +
  "FROM product_link WHERE product_link.type = 'MERCHANT_CENTER'";

export type LoadMerchantDetectionResult =
  | { ok: true; detection: MerchantDetection }
  | { ok: false; status: 409; error: string };

/** `workspaceId` must already be authorized by the caller. */
export async function loadMerchantDetection(
  workspaceId: string,
): Promise<LoadMerchantDetectionResult> {
  const connection = await findGoogleConnection(workspaceId);

  if (!connection || !connection.refreshTokenEnc) {
    return { ok: false, status: 409, error: "Connect Google Ads for this business first." };
  }
  if (connection.customerId.length === 0) {
    return {
      ok: false,
      status: 409,
      error: "Choose a Google Ads account first. Merchant Center is detected for that account.",
    };
  }

  const customerId = connection.customerId;
  const hasFeedGrant =
    connection.merchantRefreshTokenEnc != null &&
    (connection.merchantScopes ?? []).includes(GOOGLE_CONTENT_SCOPE);

  const detection = await runMerchantDetection({
    customerId,
    hasFeedGrant,
    recordedMerchantCenterId: connection.merchantCenterId ?? null,
    readLinks: async (): Promise<LinkedMerchantRead> => {
      const page = await searchGoogleAds(
        { workspaceId, grant: "ads" },
        { customerId, query: MERCHANT_PRODUCT_LINK_QUERY },
      );
      if (!page.ok) {
        return {
          ok: false,
          reason: page.message,
          needsReconnect: page.classified.requiresReconnect,
        };
      }
      // TRANSIENT: the rows are parsed to ids and discarded here.
      return { ok: true, merchantCenterIds: parseProductLinkRows(page.value.results) };
    },
    readAccounts: () => listMerchantAccounts(workspaceId),
  });

  return { ok: true, detection };
}
