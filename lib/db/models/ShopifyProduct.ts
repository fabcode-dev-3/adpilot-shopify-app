import mongoose, { Schema, type InferSchemaType } from "mongoose";

// ─────────────────────────────────────────────────────────────────────────────
// ONE PRODUCT FROM A WORKSPACE'S CONNECTED SHOPIFY STORE.
//
// ── WHY THIS MAY BE PERSISTED AT ALL ──
//
// These are the MERCHANT'S OWN listings from the merchant's own store — the
// same class of data as `StoreCrawl.extractedProducts`, which this project
// already stores from a crawl of the same business's website. There is no
// order, customer, inventory movement or cost price here, and §3.5 rule 2 is
// satisfied by this being a NARROW PROJECTION rather than the API response:
// every field is one a future Meta ad would render or link to.
//
// ── THE TENANT KEY IS `workspaceId`, AND THE UNIQUE KEY LEADS WITH IT ──
//
// `{workspaceId, shopifyProductId}` UNIQUE. A Shopify product id is unique
// within a store, NOT across stores — and two Workspaces may legitimately
// connect the same store (the connection model records why). Without the tenant
// in the key, the second workspace to sync would collide with the first and
// either fail or overwrite it, which is the cross-workspace leak invariant 5
// forbids.
//
// ── `syncBatchId` IS HOW A DELETED PRODUCT DISAPPEARS ──
//
// Every row touched by a sync carries that run's id. Rows still carrying an
// older one are products the store no longer returned, and they are removed at
// the end of a COMPLETE run. The alternative — delete-everything-then-insert —
// would leave a workspace with no products at all if the run failed halfway,
// which is worse than a slightly stale catalogue.
//
// ── NO RAW API RESPONSE, AND NO PRICE IS EVER INVENTED ──
//
// Absent money is `null`, never `0`: "unset is never zero" applied to a
// merchant's own shelf. A reader showing a price must be able to tell "free"
// from "we do not know".
// ─────────────────────────────────────────────────────────────────────────────

const productImageSchema = new Schema(
  {
    url: { type: String, required: true },
    altText: { type: String, default: undefined },
  },
  { _id: false },
);

const shopifyProductSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  workspaceId: { type: String, required: true, ref: "Workspace", index: true },

  /** Shopify's global id, e.g. `gid://shopify/Product/123`. */
  shopifyProductId: { type: String, required: true },

  title: { type: String, required: true },
  description: { type: String, default: undefined },
  handle: { type: String, default: undefined },
  /** Absent when the product is not published to the online store. */
  productUrl: { type: String, default: undefined },

  /** Integer micros of `currencyCode`. Absent means NOT KNOWN, never free. */
  priceMinMicros: { type: Number, default: undefined },
  priceMaxMicros: { type: Number, default: undefined },
  currencyCode: { type: String, default: undefined },

  images: { type: [productImageSchema], default: [] },

  /** Shopify's own value: ACTIVE | ARCHIVED | DRAFT. Kept verbatim. */
  status: { type: String, default: undefined },
  /** Absent means Shopify did not say — never "none in stock". */
  totalInventory: { type: Number, default: undefined },
  /** Derived by `normalizeProduct`: ACTIVE and publicly reachable. */
  availableForAds: { type: Boolean, required: true, default: false },

  /** The sync run that last wrote this row. See the header. */
  syncBatchId: { type: String, required: true },
  /** When this row was last confirmed present in the store. */
  syncedAt: { type: Date, required: true, default: Date.now },
  /**
   * Set ONLY by a `products/create|update` webhook refresh (S10, Phase 5). A full sync's
   * cleanup spares a row refreshed at or after the run started, so a product created
   * in the admin WHILE a sync is walking the catalogue is not deleted by that sync's
   * end-of-run cleanup. Absent on rows only a sync has written.
   */
  webhookRefreshedAt: { type: Date, default: undefined },
  createdAt: { type: Date, required: true, default: Date.now },
});

// UNIQUE, AND THE TENANT LEADS IT. See the header for why the product id alone
// is not enough.
shopifyProductSchema.index({ workspaceId: 1, shopifyProductId: 1 }, { unique: true });
// The listing read: this workspace's offerable products, newest sync first.
shopifyProductSchema.index({ workspaceId: 1, availableForAds: 1, title: 1 });

// DO NOT ADD: variants beyond the price range, inventory levels or locations,
// cost prices, order or customer data of any kind (no scope is requested for
// it), the raw API response (AVOID), SKUs or barcodes (nothing here needs one,
// and they are the fields most likely to be someone's supplier data).

export type ShopifyProductAttrs = InferSchemaType<typeof shopifyProductSchema>;

export const ShopifyProduct =
  (mongoose.models.ShopifyProduct as mongoose.Model<ShopifyProductAttrs>) ||
  mongoose.model<ShopifyProductAttrs>(
    "ShopifyProduct",
    shopifyProductSchema,
    "shopify_products",
  );
