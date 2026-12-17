import { checkShopDomain } from "../shopify/shop-domain";
import { verifyWebhookHmac } from "./webhook-hmac";
import { markWorkspaceUninstalled, findWorkspaceByShopAnyState, findInstalledWorkspaceByShop } from "../db/repo/workspaces";
import { destroyShopifyCredentials, updateShopifyScopes } from "../db/repo/shopify-connections";
import { appendAuditLog } from "../db/repo/audit";
import { eraseShop } from "../db/cascade";
import { enqueueWorkspaceJob, type EnqueueResult } from "../queue/enqueue";
import type { ShopRedactPayload, ShopifyProductRefreshPayload } from "../queue/payload";
import { deleteShopifyProductByShopifyId } from "../db/repo/shopify-products";
import { refreshOneProduct, type ProductRefreshOutcome } from "../queue/handlers/shopify-product-refresh";

// ─────────────────────────────────────────────────────────────────────────────
// Webhook handling (CLAUDE.md §6, S5). Framework-free so it is testable; the route
// (app/api/webhooks/route.ts) only reads the raw body and headers.
//
//   1. HMAC over the RAW body, constant time. Invalid → 401 (Shopify review checks this).
//   2. The shop comes from the verified request's X-Shopify-Shop-Domain header, validated.
//   3. The payload is NEVER stored or logged. Only `app/scopes_update` reads a field from
//      it (the granted scope list).
//   4. Every handler is idempotent: Shopify may deliver a webhook more than once.
//
// Phase 2 did everything inline. Since Phase 4, `shop/redact` ENQUEUES a `shop.redact`
// job (the cascade now covers Cloudinary and the queues, and the 200 must stay fast). If
// the queue is not configured or Redis does not answer, the erasure runs INLINE exactly as
// in Phase 2 — an erasure request is never dropped for want of a worker. A shop with no
// workspace, or one that reinstalled, is handled inline too (`eraseShop` returns
// `nothing_to_erase` / refuses and audits), because there is nothing to queue.
// ─────────────────────────────────────────────────────────────────────────────

export interface WebhookInput {
  rawBody: string;
  hmac: string | null;
  topic: string | null;
  shop: string | null;
  /** `X-Shopify-Event-Id`: the same on every re-delivery of one event. Used as a job key. */
  eventId?: string | null;
}

export type WebhookResult = { status: 200 | 400 | 401; handled: string };

export interface WebhookDeps {
  /** Injectable so tests can drive the queued path without Redis. */
  enqueueRedact?: (payload: ShopRedactPayload) => Promise<EnqueueResult>;
  /** Injectable so tests can drive the products/* paths without Redis or Shopify. */
  enqueueProductRefresh?: (payload: ShopifyProductRefreshPayload) => Promise<EnqueueResult>;
  refreshProductInline?: (input: { workspaceId: string; shopifyProductId: string; now: Date }) => Promise<ProductRefreshOutcome>;
}

const PRODUCT_GID = /^gid:\/\/shopify\/Product\/\d{1,20}$/;

/**
 * The ONLY field a products/* body is read for: the product's id. Nothing else in the
 * payload is used, stored or logged (CLAUDE.md §6).
 */
export function productGidFromPayload(rawBody: string): string | null {
  try {
    const p = JSON.parse(rawBody) as { admin_graphql_api_id?: unknown; id?: unknown };
    if (typeof p.admin_graphql_api_id === "string" && PRODUCT_GID.test(p.admin_graphql_api_id)) {
      return p.admin_graphql_api_id;
    }
    const id = typeof p.id === "number" && Number.isSafeInteger(p.id) && p.id > 0 ? String(p.id) : p.id;
    if (typeof id === "string" && /^\d{1,20}$/.test(id)) return `gid://shopify/Product/${id}`;
    return null;
  } catch {
    return null;
  }
}

/** One job per webhook EVENT (re-deliveries share the event id). */
export function productRefreshJobKey(eventId: string | null | undefined, gid: string, now: Date): string {
  if (typeof eventId === "string" && /^[A-Za-z0-9._-]{1,100}$/.test(eventId)) return `evt-${eventId}`;
  return `p-${gid.slice(gid.lastIndexOf("/") + 1)}-${now.getTime()}`;
}

function scopesFromPayload(rawBody: string): string[] | null {
  try {
    const p = JSON.parse(rawBody) as { current?: unknown };
    if (!Array.isArray(p.current) || !p.current.every((s) => typeof s === "string")) return null;
    return p.current as string[];
  } catch {
    return null;
  }
}

export async function handleShopifyWebhook(
  input: WebhookInput,
  secret: string,
  now = new Date(),
  deps: WebhookDeps = {},
): Promise<WebhookResult> {
  if (!verifyWebhookHmac(input.rawBody, input.hmac, secret)) return { status: 401, handled: "bad_hmac" };

  const shopCheck = checkShopDomain(input.shop);
  if (!shopCheck.ok) return { status: 400, handled: "bad_shop" };
  const shop = shopCheck.domain;

  switch (input.topic) {
    case "app/uninstalled": {
      // S5: mark uninstalled and destroy every credential immediately. (Google/Meta
      // credentials are revoked and destroyed here too once Phase 3/6 port them.)
      const workspaceId = await markWorkspaceUninstalled(shop, now);
      if (!workspaceId) return { status: 200, handled: "uninstalled_unknown_shop" };
      await destroyShopifyCredentials(workspaceId, now);
      await appendAuditLog({
        workspaceId,
        userId: null,
        action: "app.uninstalled",
        outcome: "success",
        platform: "shopify",
        detail: { credentialsDestroyed: ["shopify"] },
      });
      return { status: 200, handled: "uninstalled" };
    }

    case "app/scopes_update": {
      const scopes = scopesFromPayload(input.rawBody);
      const ws = await findInstalledWorkspaceByShop(shop);
      if (!ws || !scopes) return { status: 200, handled: "scopes_ignored" };
      await updateShopifyScopes(ws._id, scopes, now);
      await appendAuditLog({
        workspaceId: ws._id,
        userId: null,
        action: "app.scopes_updated",
        outcome: "success",
        platform: "shopify",
        detail: { scopes },
      });
      return { status: 200, handled: "scopes_updated" };
    }

    case "customers/data_request":
    case "customers/redact": {
      // AutoAds AI stores no Shopify customer or order data (no scope is requested for it),
      // so there is nothing to export or erase. Record THAT the request came, with no
      // customer identifier.
      const ws = await findWorkspaceByShopAnyState(shop);
      await appendAuditLog({
        workspaceId: ws?._id ?? null,
        userId: null,
        action: input.topic === "customers/data_request" ? "compliance.customers_data_request" : "compliance.customers_redact",
        outcome: "success",
        platform: "shopify",
        detail: { customerDataHeld: "none" },
      });
      return { status: 200, handled: input.topic === "customers/data_request" ? "data_request" : "customers_redact" };
    }

    case "shop/redact": {
      const workspace = await findWorkspaceByShopAnyState(shop);
      if (workspace?.uninstalledAt) {
        const enqueue =
          deps.enqueueRedact ??
          ((p: ShopRedactPayload) => enqueueWorkspaceJob("shop.redact", { ...p, workspaceId: p.workspaceId }));
        const queued = await enqueue({
          workspaceId: workspace._id,
          // Fixed, not day-bucketed: one erasure per uninstall, however often Shopify
          // re-delivers. The uninstall time makes a later uninstall a new erasure.
          jobKey: `redact-${workspace.uninstalledAt.getTime()}`,
          enqueuedAt: now.toISOString(),
          enqueuedByUserId: null,
          trigger: "shop_redact",
          uninstalledAt: workspace.uninstalledAt.toISOString(),
        });
        if (queued.enqueued || queued.reason === "duplicate") {
          return { status: 200, handled: queued.enqueued ? "shop_redact_queued" : "shop_redact_already_queued" };
        }
        // queue_not_configured / queue_unavailable → fall through to the inline erasure.
      }
      const outcome = await eraseShop(shop, "shop_redact", now);
      return { status: 200, handled: `shop_redact_${outcome.kind}` };
    }

    case "products/create":
    case "products/update":
    case "products/delete": {
      // S10 (Phase 5). Only the product id is read from the body.
      const gid = productGidFromPayload(input.rawBody);
      if (!gid) return { status: 200, handled: "product_unreadable" };
      const ws = await findInstalledWorkspaceByShop(shop);
      if (!ws) return { status: 200, handled: "product_unknown_shop" };

      if (input.topic === "products/delete") {
        // Inline: one scoped delete, nothing to fetch. A refresh queued earlier for the
        // same product will read "not found" and delete again — harmless.
        const removed = await deleteShopifyProductByShopifyId(ws._id, gid);
        return { status: 200, handled: removed ? "product_deleted" : "product_delete_absent" };
      }

      const enqueue =
        deps.enqueueProductRefresh ??
        ((p: ShopifyProductRefreshPayload) =>
          enqueueWorkspaceJob("shopify.product_refresh", { ...p, workspaceId: p.workspaceId }));
      const queued = await enqueue({
        workspaceId: ws._id,
        jobKey: productRefreshJobKey(input.eventId, gid, now),
        enqueuedAt: now.toISOString(),
        enqueuedByUserId: null,
        shopifyProductId: gid,
        trigger: "webhook",
      });
      if (queued.enqueued || queued.reason === "duplicate") {
        return { status: 200, handled: queued.enqueued ? "product_refresh_queued" : "product_refresh_already_queued" };
      }
      // queue_not_configured / queue_unavailable → refresh inline (one Admin API read).
      const refresh = deps.refreshProductInline ?? ((i) => refreshOneProduct(i));
      const outcome = await refresh({ workspaceId: ws._id, shopifyProductId: gid, now });
      return { status: 200, handled: outcome.ok ? `product_${outcome.outcome}_inline` : "product_refresh_failed_inline" };
    }

    default:
      // A topic we do not subscribe to: acknowledge, do nothing.
      return { status: 200, handled: "ignored_topic" };
  }
}
