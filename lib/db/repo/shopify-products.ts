import { connectMongo } from "../mongo";
import { ShopifyProduct, type ShopifyProductAttrs } from "../models";
import { toSetUnset } from "../update";
import type { NormalizedProduct } from "../../shopify/products";

// ─────────────────────────────────────────────────────────────────────────────
// THE ONLY CALLER OF THE `ShopifyProduct` MODEL (D9, lint-enforced).
//
// EVERY function takes `workspaceId` FIRST and every query filters on it. There
// is no read by `_id` alone anywhere here — a document id is never an
// authorization check (invariant 3).
// ─────────────────────────────────────────────────────────────────────────────

export interface ProductPageUpsertResult {
  written: number;
}

/**
 * Write one page of products.
 *
 * ONE `bulkWrite` OF UPSERTS, filtered on `{workspaceId, shopifyProductId}` —
 * which is the unique key, so a product that already exists is UPDATED in place
 * and keeps its `_id`. That matters because Phase 3's product selector will
 * reference these rows: a sync that minted a new `_id` for an unchanged product
 * would silently break every selection a merchant had made.
 *
 * `$setOnInsert` carries `_id` and `createdAt`, because an upsert's insert is
 * performed by Mongo from the filter plus the operators — the schema default
 * never runs on that path.
 */
export async function upsertProductPage(
  workspaceId: string,
  products: readonly NormalizedProduct[],
  syncBatchId: string,
  now: Date,
): Promise<ProductPageUpsertResult> {
  await connectMongo();
  if (products.length === 0) return { written: 0 };

  // ── THE NATIVE DRIVER, DELIBERATELY ──────────────────────────────────────
  //
  // `Model.collection.bulkWrite` rather than `Model.bulkWrite`, the same escape
  // `lib/db/verify-write.ts` takes and for a related reason: Mongoose types a
  // sub-document array as a `DocumentArray`, which a plain array literal is not
  // assignable to inside a bulk operation — and this IS a bulk write on purpose,
  // so a hundred-product page is one round trip instead of a hundred.
  //
  // The trade is that schema defaults and casting do not run, so **every field
  // is supplied explicitly below**, including `_id`, `createdAt` and
  // `availableForAds`. The values come from `NormalizedProduct`, which is
  // already a validated closed shape — there is nothing here for a cast to fix.
  const operations = products.map(
    (product) => {
      // AN OPTIONAL FIELD THE STORE NO LONGER SENDS IS CLEARED, not left
      // behind. `toSetUnset` is the project's own helper for exactly this: a
      // `$set: { field: undefined }` is SILENTLY DROPPED by Mongo, so a price
      // removed in Shopify would otherwise survive forever in our copy.
      const { $set: cleared = {}, $unset } = toSetUnset({
        description: product.description,
        productUrl: product.productUrl,
        priceMinMicros: product.priceMinMicros,
        priceMaxMicros: product.priceMaxMicros,
        currencyCode: product.currencyCode,
        status: product.status,
        totalInventory: product.totalInventory,
      });

      return {
        updateOne: {
          // THE UNIQUE KEY, so a product that already exists is UPDATED IN
          // PLACE and keeps its `_id`. Phase 3's product selector will
          // reference these rows: a sync that minted a new id for an unchanged
          // product would silently break every selection a merchant had made.
          filter: { workspaceId, shopifyProductId: product.shopifyProductId },
          update: {
            $set: {
              ...cleared,
              title: product.title,
              handle: product.handle,
              images: product.images.map((image) => ({
                url: image.url,
                altText: image.altText ?? undefined,
              })),
              // `$set`, NOT `$setOnInsert` — so a row written under an older
              // eligibility rule is RECOMPUTED by the next sync rather than
              // keeping a stale verdict forever. That is the whole backfill:
              // no migration, nothing destructive, and it only ever runs when
              // the merchant (or the sync job) asks for a sync.
              availableForAds: product.availableForAds,
              syncBatchId,
              syncedAt: now,
            },
            // The id is generated HERE rather than left to the schema default,
            // because an upsert's insert is performed by Mongo from the filter
            // plus these operators — the model's `default` never runs.
            $setOnInsert: {
              _id: crypto.randomUUID(),
              workspaceId,
              shopifyProductId: product.shopifyProductId,
              createdAt: now,
            },
            ...($unset ? { $unset } : {}),
          },
          upsert: true,
        },
      };
    },
  );

  await ShopifyProduct.collection.bulkWrite(operations, { ordered: false });

  return { written: products.length };
}

/**
 * Remove products the store no longer returns.
 *
 * CALLED ONLY AFTER A COMPLETE RUN. A partial run has not seen the whole
 * catalogue, so every product it did not reach still carries an older batch id
 * — and deleting those would wipe most of a workspace's catalogue because one
 * page failed.
 */
export async function deleteProductsNotInBatch(
  workspaceId: string,
  syncBatchId: string,
  runStartedAt?: Date,
): Promise<number> {
  await connectMongo();
  const res = await ShopifyProduct.deleteMany({
    workspaceId,
    syncBatchId: { $ne: syncBatchId },
    // PHASE 5 (S10): a row a webhook refreshed after this run started is current —
    // the product was created or edited in the admin while the walk was under way,
    // possibly on a page the walk had already passed. It is spared, not deleted.
    ...(runStartedAt
      ? {
          $or: [
            { webhookRefreshedAt: { $exists: false } },
            { webhookRefreshedAt: { $lt: runStartedAt } },
          ],
        }
      : {}),
  });
  return res.deletedCount ?? 0;
}

/**
 * ONE product from a `products/create|update` webhook refresh (S10, Phase 5).
 *
 * The same field set as `upsertProductPage` on the same unique key, so the row keeps
 * its `_id`. Two differences, both deliberate:
 *   · `syncBatchId` is NOT changed on an existing row (only set on insert, to
 *     `"webhook"`): rewriting it would make a running sync's batch bookkeeping lie.
 *   · `webhookRefreshedAt` is stamped, which is what spares the row from a
 *     concurrent sync's cleanup (`deleteProductsNotInBatch`).
 */
export async function upsertSingleProduct(
  workspaceId: string,
  product: NormalizedProduct,
  now: Date,
): Promise<void> {
  await connectMongo();
  const { $set: cleared = {}, $unset } = toSetUnset({
    description: product.description,
    productUrl: product.productUrl,
    priceMinMicros: product.priceMinMicros,
    priceMaxMicros: product.priceMaxMicros,
    currencyCode: product.currencyCode,
    status: product.status,
    totalInventory: product.totalInventory,
  });
  await ShopifyProduct.collection.updateOne(
    { workspaceId, shopifyProductId: product.shopifyProductId },
    {
      $set: {
        ...cleared,
        title: product.title,
        handle: product.handle,
        images: product.images.map((image) => ({ url: image.url, altText: image.altText ?? undefined })),
        availableForAds: product.availableForAds,
        syncedAt: now,
        webhookRefreshedAt: now,
      },
      $setOnInsert: {
        _id: crypto.randomUUID(),
        workspaceId,
        shopifyProductId: product.shopifyProductId,
        syncBatchId: "webhook",
        createdAt: now,
      },
      ...($unset ? { $unset } : {}),
    },
    { upsert: true },
  );
}

/** `products/delete`, or a refresh that found the product gone. Scoped to the workspace. */
export async function deleteShopifyProductByShopifyId(
  workspaceId: string,
  shopifyProductId: string,
): Promise<number> {
  await connectMongo();
  const res = await ShopifyProduct.deleteOne({ workspaceId, shopifyProductId });
  return res.deletedCount ?? 0;
}

export async function listShopifyProducts(
  workspaceId: string,
  options: { availableOnly?: boolean; limit?: number } = {},
): Promise<ShopifyProductAttrs[]> {
  await connectMongo();
  const filter: Record<string, unknown> = { workspaceId };
  if (options.availableOnly) filter.availableForAds = true;

  return ShopifyProduct.find(filter)
    .sort({ title: 1 })
    .limit(Math.min(Math.max(1, options.limit ?? 200), 1000))
    .lean<ShopifyProductAttrs[]>();
}

/**
 * One product, scoped to the workspace that owns it.
 *
 * `{_id, workspaceId}` — never `_id` alone. A document id is not an
 * authorization check (invariant 3), and this is the read that turns a
 * reference from a request body into a row.
 */
export async function findShopifyProductForWorkspace(
  workspaceId: string,
  productId: string,
): Promise<ShopifyProductAttrs | null> {
  await connectMongo();
  return ShopifyProduct.findOne({ _id: productId, workspaceId }).lean<ShopifyProductAttrs>();
}

export async function countShopifyProducts(
  workspaceId: string,
): Promise<{ total: number; available: number }> {
  await connectMongo();
  const [total, available] = await Promise.all([
    ShopifyProduct.countDocuments({ workspaceId }),
    ShopifyProduct.countDocuments({ workspaceId, availableForAds: true }),
  ]);
  return { total, available };
}

/** Full removal. Called by the cascade, and by a disconnect. */
export async function deleteShopifyProductsForWorkspace(
  workspaceId: string,
): Promise<number> {
  await connectMongo();
  const res = await ShopifyProduct.deleteMany({ workspaceId });
  return res.deletedCount ?? 0;
}
