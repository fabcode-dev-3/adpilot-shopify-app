import { withShopifyAccessToken, type ShopifyCallContext, type CredentialDeps } from "./credentials";
import { shopAdminUrl } from "./shop-domain";
import { ShopifyGraphqlError, ShopifyHttpError, type ClassifiedShopifyError } from "./error-details";
import { consumeRateLimit, type RateLimitStore } from "../queue/rate-limit";
import { redisRateLimitStore } from "../queue/rate-limit-redis";
import { releaseWorkspaceCost, reserveWorkspaceCost, type CostLedger } from "../queue/cost";
import { mongoCostLedger } from "../db/repo/usage";

// ─────────────────────────────────────────────────────────────────────────────
// THE ONE ENTRY POINT FOR THE SHOPIFY ADMIN GRAPHQL API (CLAUDE.md §6).
//
// Transport ported unchanged from ../adpilot-saas/lib/shopify/api.ts:
//   · errors carry an HTTP status and nothing else (no URL, body or header);
//   · a 200 with `errors[]` is an ERROR, never "no data" (a revoked token reads as an
//     empty result otherwise).
//
// METERED (ported in Phase 3, as Phase 2 promised, in the same change as the product
// sync): every call takes the per-workspace rate limit (`shopify_admin_read`, Redis,
// fails CLOSED) and the per-workspace operation reservation (`shopify_admin`, MongoDB)
// BEFORE the credential is resolved, and gives the reservation back when the request
// never left. Both stores are injectable for tests; production uses Redis + MongoDB.
//
// There is no generic `graphql(document)` export (SaaS D43 reasoning): each operation
// is a named function.
// ─────────────────────────────────────────────────────────────────────────────

const REQUEST_TIMEOUT_MS = 30_000;

export type ShopifyApiFailureCode = "rate_limited_locally" | "cost_ceiling" | "credential" | "malformed_response";

export type ShopifyApiResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: ShopifyApiFailureCode;
      classified: ClassifiedShopifyError;
      message: string;
      retryAfterMs?: number;
    };

/** Injection points. Production: Redis rate limits, MongoDB ledger, real fetch and clock. */
export interface ShopifyApiDeps extends CredentialDeps {
  rateLimitStore?: RateLimitStore;
  costLedger?: CostLedger;
}

async function sendAdminRequest(
  ctx: ShopifyCallContext,
  document: string,
  variables: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const url = shopAdminUrl(ctx.shopDomain, `/admin/api/${ctx.apiVersion}/graphql.json`);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Shopify-Access-Token": ctx.accessToken,
      },
      body: JSON.stringify({ query: document, variables }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new ShopifyHttpError(0);
  }
  if (!response.ok) {
    const retryAfter = Number(response.headers.get("Retry-After"));
    await response.text().catch(() => "");
    throw new ShopifyHttpError(response.status, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ShopifyHttpError(response.status);
  }
  assertNoGraphqlErrors(payload);
  return payload;
}

export function assertNoGraphqlErrors(payload: unknown): void {
  if (typeof payload !== "object" || payload === null) return;
  const errors = (payload as { errors?: unknown }).errors;
  if (!Array.isArray(errors) || errors.length === 0) return;
  const first = errors[0] as { extensions?: { code?: unknown } } | null;
  const code = typeof first?.extensions?.code === "string" ? first.extensions.code : "UNKNOWN";
  throw new ShopifyGraphqlError(code);
}

async function callShopifyAdmin<T>(
  workspaceId: string,
  document: string,
  variables: Record<string, unknown>,
  parse: (payload: unknown) => T,
  deps: ShopifyApiDeps = {},
  operationUnits = 1,
): Promise<ShopifyApiResult<T>> {
  const units = Math.max(1, Math.round(operationUnits));
  const now = deps.now?.() ?? new Date();
  const ledger = deps.costLedger ?? mongoCostLedger;

  // 1. The per-workspace rate limit, BEFORE the credential, so a throttled workspace
  //    never triggers a token refresh.
  const limit = await consumeRateLimit(deps.rateLimitStore ?? redisRateLimitStore, {
    workspaceId,
    resource: "shopify_admin_read",
    now: now.getTime(),
  });
  if (!limit.allowed) {
    return {
      ok: false,
      code: "rate_limited_locally",
      classified: { code: "rate_limited", message: limit.message, requiresReconnect: false, retryable: true },
      message: limit.message,
      retryAfterMs: limit.retryAfterMs,
    };
  }

  // 2. The per-workspace operation reservation.
  const reservation = await reserveWorkspaceCost(ledger, { workspaceId, provider: "shopify_admin", units, now });
  if (!reservation.allowed) {
    return {
      ok: false,
      code: "cost_ceiling",
      classified: { code: "rate_limited", message: reservation.message, requiresReconnect: false, retryable: false },
      message: reservation.message,
    };
  }

  let spent = false;
  try {
    // 3. The credential boundary: the only module that decrypts.
    const outcome = await withShopifyAccessToken(
      workspaceId,
      (ctx) => {
        spent = true;
        return sendAdminRequest(ctx, document, variables, deps.fetchImpl ?? fetch);
      },
      deps,
    );
    if (!outcome.ok) {
      return { ok: false, code: "credential", classified: outcome.classified, message: outcome.classified.message };
    }
    try {
      return { ok: true, value: parse(outcome.value) };
    } catch {
      const message = "Shopify returned a response this app could not read. Nothing was changed or concluded.";
      return {
        ok: false,
        code: "malformed_response",
        classified: { code: "unknown", message, requiresReconnect: false, retryable: true },
        message,
      };
    }
  } finally {
    // 4. A call that never reached Shopify gives its reservation back.
    if (!spent) {
      await releaseWorkspaceCost(ledger, { workspaceId, provider: "shopify_admin", units, now }).catch(() => undefined);
    }
  }
}

// ── shop details (S8) ────────────────────────────────────────────────────────

export interface ShopInfo {
  name: string;
  currencyCode: string | null;
  /** The primary storefront URL — the store-knowledge crawl target. */
  primaryDomainUrl: string | null;
}

const SHOP_QUERY = `query AdsPilotShop { shop { name currencyCode primaryDomain { url } } }`;

export function parseShopInfo(payload: unknown): ShopInfo {
  const shop = (payload as { data?: { shop?: unknown } })?.data?.shop as
    | { name?: unknown; currencyCode?: unknown; primaryDomain?: { url?: unknown } | null }
    | undefined;
  if (!shop || typeof shop.name !== "string" || shop.name.length === 0) throw new Error("malformed shop");
  const url = shop.primaryDomain?.url;
  return {
    name: shop.name,
    currencyCode: typeof shop.currencyCode === "string" ? shop.currencyCode : null,
    primaryDomainUrl: typeof url === "string" && /^https:\/\//.test(url) ? url : null,
  };
}

export function fetchShopInfo(workspaceId: string, deps: ShopifyApiDeps = {}): Promise<ShopifyApiResult<ShopInfo>> {
  return callShopifyAdmin(workspaceId, SHOP_QUERY, {}, parseShopInfo, deps);
}

// ── products (ported from ../adpilot-saas; only the deps argument is new) ──

/**
 * ONE PAGE of products.
 *
 * FIELDS ARE NAMED EXPLICITLY, never a wildcard: §3.5 rule 1 is "read only the
 * fields the feature needs". Everything here is something a future Meta ad
 * would render or link to — and nothing here is an order, a customer, an
 * inventory movement or a cost price.
 *
 * ── WHY TWO URL FIELDS ──
 *
 * `onlineStoreUrl` is null for a product that is not published to the Online
 * Store sales channel, and a store selling through other channels has ACTIVE,
 * advertisable products for which it is null on every one — which is what made
 * an entire synced catalogue ineligible. `onlineStorePreviewUrl` is the URL
 * Shopify itself supplies for that same product, and `destinationUrl` in
 * `products.ts` prefers the published page whenever there is one. Asking for
 * both here is what lets that preference exist; the alternative was building a
 * URL from the handle, which 404s for exactly those products.
 */
const PRODUCT_FIELDS = `
      id
      title
      handle
      description
      status
      onlineStoreUrl
      onlineStorePreviewUrl
      totalInventory
      featuredImage { url altText }
      images(first: 5) { nodes { url altText } }
      priceRangeV2 {
        minVariantPrice { amount currencyCode }
        maxVariantPrice { amount currencyCode }
      }`;

const PRODUCTS_QUERY = `
query AdsPilotProducts($first: Int!, $after: String) {
  products(first: $first, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {${PRODUCT_FIELDS}
    }
  }
}`.trim();

/**
 * ONE product, for the `products/create|update` webhooks (S10, Phase 5). The SAME
 * field list as the page query, so a webhook refresh and a full sync normalise the
 * same shape and cannot disagree about a product. The webhook body itself is never
 * read for product data (CLAUDE.md §6: the payload is not stored, and the REST
 * shape it uses is not the shape `normalizeProduct` validates).
 */
const PRODUCT_QUERY = `
query AdsPilotProduct($id: ID!) {
  product(id: $id) {${PRODUCT_FIELDS}
  }
}`.trim();

/** Shopify's own ceiling for a connection page is 250. */
export const PRODUCT_PAGE_SIZE = 100;

export interface RawProductPage {
  nodes: unknown[];
  hasNextPage: boolean;
  endCursor: string | null;
}

export async function fetchProductPage(
  options: {
    workspaceId: string;
    /** Null for the first page; otherwise the previous page's `endCursor`. */
    after: string | null;
    pageSize?: number;
  },
  deps: ShopifyApiDeps = {},
): Promise<ShopifyApiResult<RawProductPage>> {
  const first = Math.min(Math.max(1, options.pageSize ?? PRODUCT_PAGE_SIZE), 250);
  return callShopifyAdmin(options.workspaceId, PRODUCTS_QUERY, { first, after: options.after }, parseProductPage, deps, 1);
}

/**
 * VALIDATED, NOT COERCED. A reply whose shape is wrong is a refusal — never an
 * empty page, which the sync would read as "this store has no more products"
 * and stop early on.
 */
export function parseProductPage(payload: unknown): RawProductPage {
  const data = (payload as { data?: { products?: unknown } } | null)?.data?.products;
  if (typeof data !== "object" || data === null) {
    throw new Error("missing products connection");
  }

  const connection = data as {
    nodes?: unknown;
    pageInfo?: { hasNextPage?: unknown; endCursor?: unknown };
  };

  if (!Array.isArray(connection.nodes)) throw new Error("missing nodes");

  const pageInfo = connection.pageInfo;
  if (typeof pageInfo !== "object" || pageInfo === null) throw new Error("missing pageInfo");

  // A NON-BOOLEAN `hasNextPage` IS A REFUSAL, not a falsy default: defaulting
  // it to false would silently truncate a catalogue at page one and report a
  // complete sync.
  if (typeof pageInfo.hasNextPage !== "boolean") throw new Error("missing hasNextPage");

  const endCursor = pageInfo.endCursor;
  if (endCursor !== null && endCursor !== undefined && typeof endCursor !== "string") {
    throw new Error("bad endCursor");
  }

  return {
    nodes: connection.nodes,
    hasNextPage: pageInfo.hasNextPage,
    endCursor: typeof endCursor === "string" ? endCursor : null,
  };
}

// ── one product (products/* webhooks, S10) ──────────────────────────────────

/** `node` is null when Shopify says the product no longer exists. */
export interface RawSingleProduct {
  node: unknown | null;
}

/** Shopify's product GID. Anything else is refused before a request is made. */
export const SHOPIFY_PRODUCT_GID = /^gid:\/\/shopify\/Product\/\d{1,20}$/;

export async function fetchSingleProduct(
  options: { workspaceId: string; shopifyProductId: string },
  deps: ShopifyApiDeps = {},
): Promise<ShopifyApiResult<RawSingleProduct>> {
  if (!SHOPIFY_PRODUCT_GID.test(options.shopifyProductId)) {
    const message = "That is not a Shopify product id. Nothing was requested.";
    return {
      ok: false,
      code: "malformed_response",
      classified: { code: "unknown", message, requiresReconnect: false, retryable: false },
      message,
    };
  }
  return callShopifyAdmin(
    options.workspaceId,
    PRODUCT_QUERY,
    { id: options.shopifyProductId },
    parseSingleProduct,
    deps,
    1,
  );
}

/**
 * VALIDATED, NOT COERCED. `product: null` is Shopify's own "no such product" and is
 * the ONLY thing that becomes `node: null` (which deletes our row). A reply with no
 * `data.product` key at all is a refusal: a failed read is never a finding, and
 * reading it as "deleted" would remove a live product because of a bad response.
 */
export function parseSingleProduct(payload: unknown): RawSingleProduct {
  const data = (payload as { data?: unknown } | null)?.data;
  if (typeof data !== "object" || data === null || !("product" in data)) {
    throw new Error("missing product");
  }
  const node = (data as { product: unknown }).product;
  if (node === null) return { node: null };
  if (typeof node !== "object") throw new Error("bad product");
  return { node };
}
