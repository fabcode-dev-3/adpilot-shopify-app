import type { ConnectionErrorCode } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT A SHOPIFY FAILURE MEANS, IN THE PROJECT'S CLOSED VOCABULARY.
//
// ── NO PROVIDER PAYLOAD SURVIVES THIS FILE ──
//
// The body is read for CLASSIFICATION and discarded. Shopify's error responses
// echo parts of the request back, and a GraphQL `errors[]` entry can quote the
// document — so an error carrying one would put a query, and potentially a
// header, wherever errors are collected. Everything below turns an HTTP status
// and a machine code into one of a handful of values and keeps nothing else.
//
// ── AN UNSEEN FAILURE IS NAMED, NEVER DIAGNOSED ──
//
// The rule `classifyMetaError` and `lib/google-ads/error-details.ts` both
// follow. A status nobody here has seen becomes `unknown`, which blocks nothing
// and concludes nothing, rather than being guessed into `invalid_grant` — which
// would tell a merchant to reconnect a connection that is perfectly fine.
// ─────────────────────────────────────────────────────────────────────────────

export interface ClassifiedShopifyError {
  code: ConnectionErrorCode;
  /** OUR sentence, for a merchant. Never Shopify's. */
  message: string;
  /** True when the stored credential can no longer work — a reconnect is the fix. */
  requiresReconnect: boolean;
  /** True when the same request could succeed later, unchanged. */
  retryable: boolean;
}

export class ShopifyHttpError extends Error {
  readonly status: number;
  /** Seconds Shopify asked us to wait, when it said. Never a guess. */
  readonly retryAfterSeconds: number | null;

  constructor(status: number, retryAfterSeconds: number | null = null) {
    // THE MESSAGE CARRIES THE STATUS AND NOTHING ELSE — no URL, no body, no
    // header. An exception message ends up in stack traces and error
    // reporters, which is exactly where a token must not be.
    super(`Shopify responded ${status}.`);
    this.name = "ShopifyHttpError";
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * A GraphQL reply that was HTTP 200 and still failed.
 *
 * Shopify answers an authorization failure on the GraphQL endpoint with a 200
 * and an `errors[]` body, so a transport that only checked the status would
 * read a revoked token as a successful empty catalogue — **and a successful
 * empty catalogue would delete every product row we hold.** That is the single
 * most damaging way this integration could be wrong, which is why this class
 * exists rather than the sync inferring emptiness.
 */
export class ShopifyGraphqlError extends Error {
  /** Shopify's own machine code, e.g. `ACCESS_DENIED`. Never its prose. */
  readonly code: string;

  constructor(code: string) {
    super(`Shopify rejected the request (${code}).`);
    this.name = "ShopifyGraphqlError";
    this.code = code;
  }
}

const RECONNECT: ClassifiedShopifyError = {
  code: "invalid_grant",
  message:
    "This store's connection is no longer valid — it usually means AutoAds AI was " +
    "uninstalled from Shopify, or the store's access was revoked. Reconnect it to sync " +
    "products again. Nothing about your campaigns changed.",
  requiresReconnect: true,
  retryable: false,
};

export function classifyShopifyError(err: unknown): ClassifiedShopifyError {
  if (err instanceof ShopifyGraphqlError) {
    // `ACCESS_DENIED` is the missing-scope answer and `UNAUTHENTICATED` the
    // dead-token one. Both need a human, and both are reported as needing a
    // reconnect rather than as an outage.
    if (err.code === "ACCESS_DENIED") {
      return {
        code: "insufficient_scope",
        message:
          "AutoAds AI does not have permission to read this store's products. Reconnect the " +
          "store to grant it.",
        requiresReconnect: true,
        retryable: false,
      };
    }
    if (err.code === "UNAUTHENTICATED") return RECONNECT;
    if (err.code === "THROTTLED") {
      return {
        code: "rate_limited",
        message: "Shopify is limiting how fast this store can be read. This will be retried.",
        requiresReconnect: false,
        retryable: true,
      };
    }
    return {
      code: "unknown",
      // NAMED, not diagnosed. The code is Shopify's own machine value, which is
      // a closed vocabulary rather than prose that could echo the request.
      message: `Shopify refused the request with the code "${err.code}". Nothing was changed.`,
      requiresReconnect: false,
      retryable: false,
    };
  }

  if (err instanceof ShopifyHttpError) {
    if (err.status === 401) return RECONNECT;
    if (err.status === 403) {
      return {
        code: "permission_denied",
        message:
          "This store refused the request. AutoAds AI may no longer be installed, or may not " +
          "have permission to read products.",
        requiresReconnect: true,
        retryable: false,
      };
    }
    // 404 ON A SHOP HOST IS AN UNINSTALL, not a missing page: the Admin API
    // endpoint exists on every live shop, so its absence means this app is no
    // longer on that shop — or the shop is gone.
    if (err.status === 404) return RECONNECT;
    if (err.status === 429) {
      return {
        code: "rate_limited",
        message: "Shopify is limiting how fast this store can be read. This will be retried.",
        requiresReconnect: false,
        retryable: true,
      };
    }
    if (err.status >= 500) {
      return {
        code: "network",
        message:
          "Shopify could not be reached just now. Nothing about your products has been " +
          "concluded — the last successful sync still stands.",
        requiresReconnect: false,
        retryable: true,
      };
    }
    return {
      code: "unknown",
      message: `Shopify responded with the status ${err.status}. Nothing was changed.`,
      requiresReconnect: false,
      retryable: false,
    };
  }

  // A timeout, a DNS failure, a socket reset. NOT evidence about the
  // connection — "a failed read is never a finding".
  return {
    code: "network",
    message:
      "Shopify could not be reached just now. Nothing about your products has been " +
      "concluded — the last successful sync still stands.",
    requiresReconnect: false,
    retryable: true,
  };
}
