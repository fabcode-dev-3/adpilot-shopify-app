import { refreshShopifyCredentialNow } from "../../shopify/credentials";
import type { JobHandler } from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// The refresh-token keeper (S4, Phase 4). New in this app; the SaaS had no expiring
// Shopify tokens.
//
// A Shopify expiring offline token pair is: access token ~1 h, refresh token 90 days.
// A shop whose staff never open the app would otherwise reach the end of the 90 days
// and leave the worker (product sync, …) without a credential. The cron enqueues this
// job for every INSTALLED shop whose refresh token expires within 14 days; it refreshes
// once under the per-shop lock (`lib/shopify/credentials.ts`), which ALWAYS stores the
// new refresh token Shopify returns.
//
// FAILURES are already classified and recorded by the credential boundary (a terminal
// failure destroys the envelopes and sets needs-reauth; the next app open re-exchanges).
// Here they only decide retry vs not:
//   · retryable (network, 5xx, refresh lock busy) → `platform`, retried by policy;
//   · anything else → `not_authorized`, terminal — another attempt cannot fix it.
//
// The token never appears in the payload, the result or the detail.
// ─────────────────────────────────────────────────────────────────────────────

/** `fetchImpl` is injectable for tests only; the registered handler uses the real fetch. */
export function createShopifyTokenRefreshHandler(
  deps: { fetchImpl?: typeof fetch } = {},
): JobHandler<"shopify.token_refresh"> {
  return async (ctx) => {
    const result = await refreshShopifyCredentialNow(ctx.payload.workspaceId, {
      now: () => ctx.now,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });

    if (result.ok) return { ok: true, detail: { trigger: ctx.payload.trigger } };

    const detail = { trigger: ctx.payload.trigger, code: result.code };
    if (result.classified.retryable) {
      return { ok: false, failure: { kind: "platform", code: result.classified.code }, detail };
    }
    return { ok: false, failure: { kind: "not_authorized" }, detail };
  };
}

export const shopifyTokenRefreshHandler = createShopifyTokenRefreshHandler();
