import { withGoogleAccessToken } from "../google-ads/credentials";
import { classifyGoogleError, type ClassifiedGoogleError } from "../google-ads/error-details";
import { consumeRateLimit } from "../queue/rate-limit";
import { redisRateLimitStore } from "../queue/rate-limit-redis";
import { reserveWorkspaceCost, releaseWorkspaceCost } from "../queue/cost";
import { mongoCostLedger } from "../db/repo/usage";
import { markGoogleMerchantVerified } from "../db/repo/connections";
import { parseMerchantAccountsPage, type MerchantAccountsRead } from "./detection";

// ─────────────────────────────────────────────────────────────────────────────
// THE MERCHANT API TRANSPORT — the only module that builds a
// `merchantapi.googleapis.com` request.
//
// One operation today: `accounts.list` (Merchant API Accounts v1, verified
// against googleapis' `shopping/merchant/accounts/v1/accounts.proto` —
// `GET /accounts/v1/accounts`, scope `content`, `page_size` max 500). It names
// the Merchant Center accounts linked to the selected Ads customer. It does NOT
// read a product feed.
//
// The same discipline as `lib/google-ads/api.ts`, in the same order:
//   1. rate limit (per workspace, BEFORE the credential is touched)
//   2. cost/operation reservation (`merchant_api`, zero money, counted)
//   3. credential resolution through `withGoogleAccessToken` with the
//      SEPARATE `content` credential — never the `adwords` one
//   4. the request
//   5. a CLASSIFIED failure; Google's payload is read for classification only
//      and discarded — never logged, stored or returned
//
// TRANSIENT (§3.5.2): the list is returned to the picker and discarded. Only
// the id the merchant chooses is ever persisted.
// ─────────────────────────────────────────────────────────────────────────────

const HOST = "https://merchantapi.googleapis.com";
const REQUEST_TIMEOUT_MS = 20_000;
/** The API's own maximum. One page covers any realistic login. */
const PAGE_SIZE = 500;

/** Carries a CLASSIFIED code only. Never Google's message or body. */
class MerchantRequestError extends Error {
  readonly classified: ClassifiedGoogleError;
  constructor(classified: ClassifiedGoogleError) {
    super(classified.message);
    this.name = "MerchantRequestError";
    this.classified = classified;
  }
}

/**
 * Our own sentence per code. The Google Ads classifier's wording names
 * "the Google Ads API" and "this Ads account", which would be wrong here.
 */
function merchantReason(classified: ClassifiedGoogleError): string {
  switch (classified.code) {
    case "invalid_grant":
    case "unauthenticated":
      return "Product-feed access is no longer authorized. Grant it again to read Merchant Center.";
    case "insufficient_scope":
      return "Product-feed access was not fully granted. Grant it again and approve the request.";
    case "permission_denied":
      return "The Google login that granted product-feed access is not allowed to list Merchant Center accounts.";
    case "service_disabled":
      return (
        "The Merchant API is not enabled for this application. This is a server " +
        "configuration problem — nothing is wrong with your Merchant Center."
      );
    case "rate_limited":
      return "Merchant Center is rate-limiting requests right now. Try again shortly.";
    case "network":
      return "Could not reach Merchant Center. Try again shortly.";
    default:
      return "Merchant Center could not be read just now.";
  }
}

/**
 * List the Merchant Center accounts the workspace's `content` grant can see.
 *
 * `workspaceId` must already be authorized by the caller. Returns
 * `not_granted` — without spending anything — when there is no `content`
 * credential.
 */
export async function listMerchantAccounts(workspaceId: string): Promise<MerchantAccountsRead> {
  const limit = await consumeRateLimit(redisRateLimitStore, {
    workspaceId,
    resource: "merchant_account_read",
  });
  if (!limit.allowed) {
    return { status: "failed", reason: limit.message, needsReconnect: false };
  }

  const reservation = await reserveWorkspaceCost(mongoCostLedger, {
    workspaceId,
    provider: "merchant_api",
    units: 1,
    mode: "reserve",
  });
  if (!reservation.allowed) {
    return { status: "failed", reason: reservation.message, needsReconnect: false };
  }

  let spent = false;
  try {
    const outcome = await withGoogleAccessToken(
      workspaceId,
      "merchantRefreshTokenEnc",
      async (ctx) => {
        spent = true;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        try {
          const response = await fetch(
            `${HOST}/accounts/v1/accounts?pageSize=${PAGE_SIZE}`,
            {
              method: "GET",
              headers: { Authorization: `Bearer ${ctx.accessToken}` },
              signal: controller.signal,
            },
          );
          if (!response.ok) {
            let reason: unknown = { code: String(response.status) };
            try {
              reason = await response.json();
            } catch {
              // A non-JSON body classifies by status.
            }
            throw new MerchantRequestError(classifyGoogleError(reason));
          }
          return await response.json();
        } catch (err) {
          if (err instanceof MerchantRequestError) throw err;
          throw new MerchantRequestError(classifyGoogleError({ code: "NETWORK" }));
        } finally {
          clearTimeout(timer);
        }
      },
    );

    if (!outcome.ok) {
      if (outcome.code === "no_credential" || outcome.code === "no_connection") {
        return { status: "not_granted" };
      }
      return {
        status: "failed",
        reason: merchantReason(outcome.classified),
        needsReconnect: outcome.classified.requiresReconnect,
      };
    }

    let page: ReturnType<typeof parseMerchantAccountsPage>;
    try {
      page = parseMerchantAccountsPage(outcome.value);
    } catch {
      return {
        status: "failed",
        reason:
          "Merchant Center returned a response this app could not read. Nothing has been concluded.",
        needsReconnect: false,
      };
    }

    // A successful authenticated read with the `content` grant IS proof the
    // grant works, so an earlier transient merchant error is cleared.
    await markGoogleMerchantVerified(workspaceId, new Date());

    return { status: "ok", accounts: page.accounts, complete: page.nextPageToken === null };
  } finally {
    if (!spent) {
      await releaseWorkspaceCost(mongoCostLedger, {
        workspaceId,
        provider: "merchant_api",
        units: 1,
      }).catch(() => undefined);
    }
  }
}
