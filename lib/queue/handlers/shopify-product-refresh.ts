import { fetchSingleProduct, type ShopifyApiDeps } from "../../shopify/api";
import { normalizeProduct } from "../../shopify/products";
import type { ClassifiedShopifyError } from "../../shopify/error-details";
import {
  recordShopifyRefreshFailure,
  clearShopifyRefreshFailure,
} from "../../db/repo/shopify-connections";
import {
  upsertSingleProduct,
  deleteShopifyProductByShopifyId,
} from "../../db/repo/shopify-products";
import type { JobHandler } from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// Refresh ONE product after a `products/create|update` webhook (S10, Phase 5).
//
// The product is READ FROM SHOPIFY rather than taken from the webhook body: the body
// is never stored or parsed for product data (CLAUDE.md §6), and this way a webhook
// refresh and a full sync go through the same query and the same normaliser. Reading
// the CURRENT state also makes out-of-order deliveries harmless: whichever refresh
// runs last writes what the store holds now.
//
//   · Shopify says the product does not exist → our row is removed.
//   · The node cannot be normalised (no title) → nothing is written; the full sync
//     applies the same rule.
//   · A revoked credential is `not_authorized` (not retried), as in the full sync.
//
// `refreshOneProduct` is also called INLINE by the webhook when the queue is not
// configured or Redis does not answer, so an edit is never dropped for want of a worker.
// ─────────────────────────────────────────────────────────────────────────────

export type ProductRefreshOutcome =
  | { ok: true; outcome: "written"; availableForAds: boolean }
  | { ok: true; outcome: "removed"; removed: number }
  | { ok: true; outcome: "skipped" }
  | { ok: false; classified: ClassifiedShopifyError };

export async function refreshOneProduct(
  input: { workspaceId: string; shopifyProductId: string; now: Date },
  deps: ShopifyApiDeps = {},
): Promise<ProductRefreshOutcome> {
  const { workspaceId, shopifyProductId, now } = input;
  const result = await fetchSingleProduct({ workspaceId, shopifyProductId }, deps);
  if (!result.ok) {
    // Tell the merchant (Settings → Products) in OUR words why the edit was not applied.
    // A bookkeeping write must never turn a clean failure into a thrown one.
    await recordShopifyRefreshFailure({
      workspaceId,
      code: result.classified.code,
      message: result.classified.message,
      now,
    }).catch(() => false);
    return { ok: false, classified: result.classified };
  }
  await clearShopifyRefreshFailure(workspaceId).catch(() => undefined);

  if (result.value.node === null) {
    const removed = await deleteShopifyProductByShopifyId(workspaceId, shopifyProductId);
    return { ok: true, outcome: "removed", removed };
  }

  const product = normalizeProduct(result.value.node);
  // A node for a DIFFERENT id is treated like an unusable one: never written under
  // the id the webhook named.
  if (!product || product.shopifyProductId !== shopifyProductId) {
    return { ok: true, outcome: "skipped" };
  }

  await upsertSingleProduct(workspaceId, product, now);
  return { ok: true, outcome: "written", availableForAds: product.availableForAds };
}

export function createShopifyProductRefreshHandler(
  deps: ShopifyApiDeps = {},
): JobHandler<"shopify.product_refresh"> {
  return async (ctx) => {
    const { workspaceId, shopifyProductId, trigger } = ctx.payload;
    const result = await refreshOneProduct({ workspaceId, shopifyProductId, now: ctx.now }, deps);

    if (!result.ok) {
      const detail = { trigger, code: result.classified.code };
      if (result.classified.retryable && !result.classified.requiresReconnect) {
        return { ok: false, failure: { kind: "platform", code: result.classified.code }, detail };
      }
      return { ok: false, failure: { kind: "not_authorized" }, detail };
    }

    const detail: Record<string, unknown> = { trigger, outcome: result.outcome };
    if (result.outcome === "written") detail.availableForAds = result.availableForAds;
    if (result.outcome === "removed") detail.removed = result.removed;
    return { ok: true, detail };
  };
}

export const shopifyProductRefreshHandler = createShopifyProductRefreshHandler();
