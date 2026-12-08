// ─────────────────────────────────────────────────────────────────────────────
// A SHOPIFY PRODUCT, NORMALISED. **PURE — no I/O, no clock, no network.**
//
// ── WHAT IS KEPT, AND WHY IT IS ALLOWED TO BE KEPT ──
//
// These are the MERCHANT'S OWN product listings from the merchant's own store —
// the same class of data as `StoreCrawl.extractedProducts`, which this project
// already persists from a crawl of the same business's website. It is not
// platform-authored advertising data, there is no order, customer, inventory
// movement or cost price here, and every field is something a future Meta ad
// would render or link to. §3.5 rule 2 — "prefer derived application state over
// stored platform objects" — is why this is a narrow projection rather than the
// API response.
//
// ── ABSENCE IS ABSENCE, NEVER ZERO ──
//
// A product with no price returns `null`, not `0`. The project rule: "CPA ₹0"
// for a campaign that sold nothing is the shape of a perfect result, and a
// product listed at nothing is the shape of a free one. Anything downstream
// that shows a price must be able to tell "free" from "we do not know".
//
// ── MONEY IS PARSED FROM THE DECIMAL STRING, NOT THROUGH A FLOAT ──
//
// Shopify sends `"19.99"`. `Math.round(Number("19.99") * 1e6)` is correct for
// this value and is the wrong habit: the project stores micros everywhere and a
// float round-trip is exactly how a budget becomes a cent out. The digits are
// read directly.
// ─────────────────────────────────────────────────────────────────────────────

export interface NormalizedProductImage {
  url: string;
  altText: string | null;
}

export interface NormalizedProduct {
  /** Shopify's global id, e.g. `gid://shopify/Product/123`. Stable per store. */
  shopifyProductId: string;
  title: string;
  /** Plain text, as Shopify returns it for `description`. Never HTML. */
  description: string | null;
  handle: string;
  /**
   * Where a click would land. The store's own published product page when
   * Shopify gives one, otherwise the preview URL it gives for a product that is
   * not on the Online Store channel. NULL when Shopify supplied neither — which
   * is a real state, and an ad linking to nothing is worse than an ad this app
   * declined to offer. **Never built from the handle** — see `destinationUrl`.
   */
  productUrl: string | null;
  /** Integer micros of the store's own currency. Null when unknown. */
  priceMinMicros: number | null;
  priceMaxMicros: number | null;
  currencyCode: string | null;
  images: NormalizedProductImage[];
  /** Shopify's own: `ACTIVE` | `ARCHIVED` | `DRAFT`. Kept verbatim. */
  status: string | null;
  /** Null means Shopify did not say — never "none in stock". */
  totalInventory: number | null;
  /** Derived: ACTIVE, with a usable image and a usable destination. See below. */
  availableForAds: boolean;
}

/** How many images are kept per product. Matches the query's own `first: 5`. */
export const MAX_IMAGES_PER_PRODUCT = 5;

const MICROS = 1_000_000;

/**
 * `"19.99"` → `19_990_000`. Returns null for anything that is not a plain
 * decimal amount — never `0`, which would read as free.
 */
export function parseAmountToMicros(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;

  const [whole, fraction = ""] = trimmed.split(".");
  // Six digits of fraction is exactly one micro. More than that is truncated
  // rather than rounded: a price is a figure the merchant set, and inventing a
  // rounding rule for a precision no currency uses would be inventing a value.
  const micros = fraction.slice(0, 6).padEnd(6, "0");
  const value = Number(whole) * MICROS + Number(micros);
  return Number.isSafeInteger(value) ? value : null;
}

function text(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? null : trimmed;
}

// ─────────────────────────────────────────────────────────────────────────────
// THE DESTINATION, IN PREFERENCE ORDER — AND NEVER A FABRICATED ONE.
//
// The first rule required `onlineStoreUrl` specifically, which Shopify returns
// ONLY for a product published to the Online Store sales channel. A store that
// sells through other channels has ACTIVE, perfectly advertisable products with
// a null `onlineStoreUrl` — so every product it synced was stored
// `availableForAds: false` and the picker offered nothing at all.
//
// So the requirement is a USABLE DESTINATION, not one particular field: the
// published product page when there is one, otherwise the preview URL Shopify
// itself supplies for that same product. Both are values Shopify returned.
//
// WHAT IS STILL REFUSED, and this is the half that matters: a URL BUILT FROM
// THE HANDLE. `https://{shop}/products/{handle}` is trivial to assemble and
// 404s for exactly the unpublished products it would be assembled for — a
// fabricated destination, paid for by the click. If Shopify names no URL, this
// returns null and the product is not offered.
// ─────────────────────────────────────────────────────────────────────────────
const DESTINATION_FIELDS = ["onlineStoreUrl", "onlineStorePreviewUrl"] as const;

function destinationUrl(node: Record<string, unknown>): string | null {
  for (const field of DESTINATION_FIELDS) {
    const candidate = text(node[field]);
    // https only, for the same reason an image URL is: this value is rendered
    // in the app and would eventually be sent to Meta.
    if (candidate && candidate.startsWith("https://")) return candidate;
  }
  return null;
}

function imagesFrom(node: Record<string, unknown>): NormalizedProductImage[] {
  const collected: NormalizedProductImage[] = [];
  const seen = new Set<string>();

  const push = (candidate: unknown) => {
    if (typeof candidate !== "object" || candidate === null) return;
    const url = text((candidate as { url?: unknown }).url);
    if (!url || seen.has(url)) return;
    // ONLY AN HTTPS URL IS KEPT. These are rendered in the app and would
    // eventually be sent to Meta; a `javascript:` or `data:` value from a
    // compromised store must not survive normalisation.
    if (!url.startsWith("https://")) return;
    seen.add(url);
    collected.push({ url, altText: text((candidate as { altText?: unknown }).altText) });
  };

  // The featured image first, because it is the one a merchant chose as
  // representative, then the rest in the store's own order.
  push(node.featuredImage);
  const list = (node.images as { nodes?: unknown } | undefined)?.nodes;
  if (Array.isArray(list)) for (const image of list) push(image);

  return collected.slice(0, MAX_IMAGES_PER_PRODUCT);
}

/**
 * One raw GraphQL node → our shape, or NULL when it is not usable.
 *
 * A node with no id or no title is DROPPED rather than stored with a
 * placeholder: a product row that cannot be identified cannot be updated by the
 * next sync or attached to an ad, so keeping it would only inflate a count.
 */
export function normalizeProduct(raw: unknown): NormalizedProduct | null {
  if (typeof raw !== "object" || raw === null) return null;
  const node = raw as Record<string, unknown>;

  const shopifyProductId = text(node.id);
  const title = text(node.title);
  if (!shopifyProductId || !title) return null;

  const priceRange = node.priceRangeV2 as
    | { minVariantPrice?: Record<string, unknown>; maxVariantPrice?: Record<string, unknown> }
    | undefined;

  const priceMinMicros = parseAmountToMicros(priceRange?.minVariantPrice?.amount);
  const priceMaxMicros = parseAmountToMicros(priceRange?.maxVariantPrice?.amount);
  const currencyCode =
    text(priceRange?.minVariantPrice?.currencyCode) ??
    text(priceRange?.maxVariantPrice?.currencyCode);

  const status = text(node.status);
  const productUrl = destinationUrl(node);
  const images = imagesFrom(node);
  const inventory = node.totalInventory;

  return {
    shopifyProductId,
    title,
    description: text(node.description),
    handle: text(node.handle) ?? "",
    productUrl,
    priceMinMicros,
    priceMaxMicros,
    currencyCode,
    images,
    status,
    totalInventory: typeof inventory === "number" && Number.isFinite(inventory) ? inventory : null,
    // ── THE ONE JUDGEMENT: ACTIVE + A USABLE IMAGE + A USABLE DESTINATION ──
    //
    // Each of the three is something the ad itself needs, and none of them can
    // be supplied later by this app:
    //
    //   ACTIVE      the merchant's own word for "this is on sale". A DRAFT or
    //               ARCHIVED product is one they took down.
    //   an image    a single-image Meta ad with no image is not an ad, and
    //               `images` here has already dropped anything that is not an
    //               https URL — so this is "one image we could actually render",
    //               not "the node mentioned a picture".
    //   a destination  see `destinationUrl`. Real, or the product is not offered.
    //
    // INVENTORY IS DELIBERATELY NOT PART OF IT — a store may sell out and
    // restock, and `totalInventory` is null on products that do not track stock
    // at all, so requiring it would hide every made-to-order and digital
    // product.
    availableForAds: status === "ACTIVE" && images.length > 0 && productUrl !== null,
  };
}

/** A page of nodes → usable products, with the unusable ones counted. */
export function normalizeProductPage(nodes: readonly unknown[]): {
  products: NormalizedProduct[];
  skipped: number;
} {
  const products: NormalizedProduct[] = [];
  let skipped = 0;
  for (const node of nodes) {
    const normalized = normalizeProduct(node);
    if (normalized) products.push(normalized);
    else skipped += 1;
  }
  return { products, skipped };
}
