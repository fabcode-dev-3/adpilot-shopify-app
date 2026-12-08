import { test } from "node:test";
import assert from "node:assert/strict";

import { syncShopifyProducts, MAX_PAGES, type SyncPorts } from "./sync";
import {
  normalizeProduct,
  normalizeProductPage,
  parseAmountToMicros,
  MAX_IMAGES_PER_PRODUCT,
} from "./products";
import { parseProductPage, assertNoGraphqlErrors } from "./api";
import {
  classifyShopifyError,
  ShopifyGraphqlError,
  ShopifyHttpError,
} from "./error-details";
import type { NormalizedProduct } from "./products";
import type { ShopifyApiResult, RawProductPage } from "./api";

// ─────────────────────────────────────────────────────────────────────────────
// THE PRODUCT SYNC, FROM FIXTURES.
//
// The walk, the failure paths and the delete rule are all reachable here
// because `syncShopifyProducts` takes injectable ports — which is the whole
// reason it does. Nothing below touches a database, a network or a clock.
//
// THE PROPERTY THIS FILE EXISTS FOR, above every other: **a failed read is
// never a finding.** Only a run that provably walked the whole catalogue may
// delete anything, and a revoked token must never arrive as an empty store.
// ─────────────────────────────────────────────────────────────────────────────

function node(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `gid://shopify/Product/${id}`,
    title: `Product ${id}`,
    handle: `product-${id}`,
    description: "A description.",
    status: "ACTIVE",
    onlineStoreUrl: `https://shop.example.com/products/product-${id}`,
    totalInventory: 5,
    featuredImage: { url: `https://cdn.example.com/${id}.jpg`, altText: "front" },
    images: { nodes: [{ url: `https://cdn.example.com/${id}-b.jpg`, altText: null }] },
    priceRangeV2: {
      minVariantPrice: { amount: "19.99", currencyCode: "GBP" },
      maxVariantPrice: { amount: "29.99", currencyCode: "GBP" },
    },
    ...over,
  };
}

interface Recorder {
  ports: SyncPorts;
  upserts: { batch: string; products: NormalizedProduct[] }[];
  deletes: { batch: string }[];
  cursors: (string | null)[];
}

function recorder(pages: ShopifyApiResult<RawProductPage>[]): Recorder {
  const upserts: { batch: string; products: NormalizedProduct[] }[] = [];
  const deletes: { batch: string }[] = [];
  const cursors: (string | null)[] = [];
  let index = 0;

  return {
    upserts,
    deletes,
    cursors,
    ports: {
      fetchPage: async ({ after }) => {
        cursors.push(after);
        const page = pages[Math.min(index, pages.length - 1)];
        index += 1;
        return page;
      },
      upsertPage: async (_workspaceId, products, syncBatchId) => {
        upserts.push({ batch: syncBatchId, products: [...products] });
        return { written: products.length };
      },
      deleteNotInBatch: async (_workspaceId, syncBatchId) => {
        deletes.push({ batch: syncBatchId });
        return 3;
      },
    },
  };
}

function page(nodes: unknown[], hasNextPage: boolean, endCursor: string | null) {
  return { ok: true as const, value: { nodes, hasNextPage, endCursor } };
}

const RUN = { workspaceId: "ws-a", syncBatchId: "batch-1", now: new Date("2026-09-22T10:00:00Z") };

// ── a successful sync ────────────────────────────────────────────────────────

test("A SUCCESSFUL SYNC writes every product and reports a complete run", async () => {
  const rec = recorder([page([node("1"), node("2")], false, "c1")]);
  const outcome = await syncShopifyProducts(RUN, rec.ports);

  assert.equal(outcome.ok, true);
  assert.equal(outcome.ok && outcome.complete, true);
  assert.equal(outcome.ok && outcome.pages, 1);
  assert.equal(outcome.ok && outcome.written, 2);
  assert.equal(outcome.ok && outcome.truncated, false);
  assert.equal(rec.upserts.length, 1);
  assert.equal(rec.upserts[0].products.length, 2);
});

test("a store with no products is a COMPLETE run, not a failure", async () => {
  const rec = recorder([page([], false, null)]);
  const outcome = await syncShopifyProducts(RUN, rec.ports);
  assert.equal(outcome.ok && outcome.complete, true);
  assert.equal(outcome.ok && outcome.written, 0);
  // And it IS authoritative, so stale rows go.
  assert.equal(rec.deletes.length, 1);
});

// ── pagination ───────────────────────────────────────────────────────────────

test("PAGINATION WALKS EVERY PAGE and follows the cursor it was given", async () => {
  const rec = recorder([
    page([node("1")], true, "cursor-1"),
    page([node("2")], true, "cursor-2"),
    page([node("3")], false, "cursor-3"),
  ]);
  const outcome = await syncShopifyProducts(RUN, rec.ports);

  assert.equal(outcome.ok && outcome.pages, 3);
  assert.equal(outcome.ok && outcome.written, 3);
  assert.equal(outcome.ok && outcome.complete, true);
  // The first request carries no cursor; each later one carries the previous
  // page's `endCursor`. A sync that re-sent `null` would read page one forever.
  assert.deepEqual(rec.cursors, [null, "cursor-1", "cursor-2"]);
});

test("every page is written with the SAME batch id", async () => {
  const rec = recorder([
    page([node("1")], true, "c1"),
    page([node("2")], false, "c2"),
  ]);
  await syncShopifyProducts(RUN, rec.ports);
  assert.deepEqual(rec.upserts.map((u) => u.batch), ["batch-1", "batch-1"]);
  // And the delete names that batch, so it removes what this run did not touch.
  assert.deepEqual(rec.deletes, [{ batch: "batch-1" }]);
});

test("A CURSOR THAT DOES NOT ADVANCE ENDS THE WALK, and forbids the delete", async () => {
  // `hasNextPage: true` with the same cursor would loop until the job timed
  // out, having spent the whole Admin API allowance.
  const rec = recorder([page([node("1")], true, null)]);
  const outcome = await syncShopifyProducts(RUN, rec.ports);

  assert.equal(outcome.ok && outcome.truncated, true);
  assert.equal(outcome.ok && outcome.complete, false);
  assert.deepEqual(rec.deletes, [], "an unfinished walk must delete nothing");
});

test("the page ceiling stops the walk and reports it as INCOMPLETE", async () => {
  // Never `hasNextPage: false` — the provider-bug case.
  const rec = recorder([page([node("1")], true, "c1"), page([node("2")], true, "c2")]);
  // The recorder repeats its last page, but each carries a DIFFERENT cursor
  // only on the first two; make the cursor advance so only MAX_PAGES stops it.
  let n = 0;
  rec.ports.fetchPage = async () => {
    n += 1;
    return page([node(String(n))], true, `cursor-${n}`);
  };

  const outcome = await syncShopifyProducts(RUN, rec.ports);
  assert.equal(outcome.ok && outcome.pages, MAX_PAGES);
  assert.equal(outcome.ok && outcome.truncated, true);
  assert.equal(outcome.ok && outcome.complete, false);
  assert.deepEqual(rec.deletes, [], "a truncated walk must delete nothing");
});

// ── failure ──────────────────────────────────────────────────────────────────

test("A MID-WALK FAILURE KEEPS THE PAGES ALREADY WRITTEN and deletes nothing", async () => {
  let call = 0;
  const rec = recorder([]);
  rec.ports.fetchPage = async () => {
    call += 1;
    if (call === 1) return page([node("1"), node("2")], true, "c1");
    return {
      ok: false,
      code: "credential",
      classified: classifyShopifyError(new ShopifyHttpError(503)),
      message: "unreachable",
    };
  };

  const outcome = await syncShopifyProducts(RUN, rec.ports);
  assert.equal(outcome.ok, false);
  assert.equal(!outcome.ok && outcome.pages, 1);
  assert.equal(!outcome.ok && outcome.written, 2);
  // Fresher data is still better data — the first page stays.
  assert.equal(rec.upserts.length, 1);
  // THE CRITICAL ONE: a run that saw 1 of 9 pages must not delete pages 2–9.
  assert.deepEqual(rec.deletes, []);
});

test("a failure on the FIRST page writes nothing and deletes nothing", async () => {
  const rec = recorder([
    {
      ok: false,
      code: "credential",
      classified: classifyShopifyError(new ShopifyGraphqlError("UNAUTHENTICATED")),
      message: "revoked",
    },
  ]);
  const outcome = await syncShopifyProducts(RUN, rec.ports);
  assert.equal(outcome.ok, false);
  assert.equal(!outcome.ok && outcome.classified.requiresReconnect, true);
  assert.deepEqual(rec.upserts, []);
  assert.deepEqual(rec.deletes, []);
});

// ── a revoked token is not an empty store ────────────────────────────────────

test("A 200 CARRYING `errors[]` IS REFUSED — the most damaging way to be wrong", () => {
  // Shopify answers an authorization failure on the GraphQL endpoint with HTTP
  // 200. A transport that only checked the status would read a revoked token as
  // an empty catalogue, and a COMPLETE run on an empty catalogue deletes every
  // product row the workspace holds.
  assert.throws(
    () =>
      assertNoGraphqlErrors({
        errors: [{ message: "Access denied", extensions: { code: "ACCESS_DENIED" } }],
      }),
    ShopifyGraphqlError,
  );
  // A clean 200 passes, so the check is not vacuous.
  assert.doesNotThrow(() => assertNoGraphqlErrors({ data: { products: { nodes: [] } } }));
});

test("only the machine CODE is taken from an errors[] body, never its prose", () => {
  try {
    assertNoGraphqlErrors({
      errors: [
        {
          message: "Field 'secretInternalThing' doesn't exist on type 'QueryRoot'",
          extensions: { code: "ACCESS_DENIED" },
        },
      ],
    });
    assert.fail("expected a refusal");
  } catch (err) {
    assert.ok(err instanceof ShopifyGraphqlError);
    assert.equal(err.code, "ACCESS_DENIED");
    assert.doesNotMatch(err.message, /secretInternalThing/);
  }
});

// ── the page parser refuses rather than defaulting ───────────────────────────

test("A MALFORMED PAGE IS A REFUSAL, never an empty one", () => {
  // An empty page would read as "no more products" and stop the walk early —
  // and the run would then report itself complete and delete the rest.
  for (const bad of [
    null,
    {},
    { data: {} },
    { data: { products: {} } },
    { data: { products: { nodes: [] } } },
    { data: { products: { nodes: [], pageInfo: {} } } },
    { data: { products: { nodes: "not an array", pageInfo: { hasNextPage: false } } } },
  ]) {
    assert.throws(() => parseProductPage(bad), `should refuse ${JSON.stringify(bad)}`);
  }
});

test("a well-formed page parses, including a null end cursor", () => {
  const parsed = parseProductPage({
    data: { products: { nodes: [node("1")], pageInfo: { hasNextPage: false, endCursor: null } } },
  });
  assert.equal(parsed.nodes.length, 1);
  assert.equal(parsed.hasNextPage, false);
  assert.equal(parsed.endCursor, null);
});

// ── normalisation ────────────────────────────────────────────────────────────

test("a product normalises to every field the brief asked for", () => {
  const product = normalizeProduct(node("1"));
  assert.ok(product);
  assert.equal(product.shopifyProductId, "gid://shopify/Product/1");
  assert.equal(product.title, "Product 1");
  assert.equal(product.description, "A description.");
  assert.equal(product.handle, "product-1");
  assert.equal(product.productUrl, "https://shop.example.com/products/product-1");
  assert.equal(product.priceMinMicros, 19_990_000);
  assert.equal(product.priceMaxMicros, 29_990_000);
  assert.equal(product.currencyCode, "GBP");
  assert.equal(product.images.length, 2);
  assert.equal(product.status, "ACTIVE");
  assert.equal(product.totalInventory, 5);
  assert.equal(product.availableForAds, true);
});

test("ABSENT MONEY IS NULL, NEVER ZERO", () => {
  // "Unset is never zero". A product listed at nothing is a free one; a product
  // whose price we could not read is not.
  const product = normalizeProduct(node("1", { priceRangeV2: undefined }));
  assert.equal(product?.priceMinMicros, null);
  assert.equal(product?.priceMaxMicros, null);
  assert.equal(product?.currencyCode, null);
  // And a genuine zero survives as zero.
  assert.equal(parseAmountToMicros("0.00"), 0);
  assert.equal(parseAmountToMicros("19.99"), 19_990_000);
  assert.equal(parseAmountToMicros("1234.5"), 1_234_500_000);
  for (const bad of ["", "abc", "-1.00", "1,99", null, undefined, 19.99]) {
    assert.equal(parseAmountToMicros(bad), null, String(bad));
  }
});

// ── eligibility: ACTIVE + a usable image + a usable destination ──────────────

test("ACTIVE + image + URL is the ONLY combination that is offered to ads", () => {
  // 1. all three present.
  const product = normalizeProduct(node("1"));
  assert.equal(product?.availableForAds, true);

  // 2. no usable image — an image the normaliser dropped is not an image, so
  //    a node that "has" pictures which are all javascript:/http:/data: is the
  //    same case as one with none.
  const noImages = { featuredImage: null, images: { nodes: [] } };
  assert.equal(normalizeProduct(node("1", noImages))?.availableForAds, false);
  assert.equal(
    normalizeProduct(
      node("1", {
        featuredImage: { url: "javascript:alert(1)", altText: null },
        images: { nodes: [{ url: "http://cdn.example.com/insecure.jpg", altText: null }] },
      }),
    )?.availableForAds,
    false,
  );

  // 3. not ACTIVE, with an image and a URL.
  for (const status of ["DRAFT", "ARCHIVED", "active", null]) {
    assert.equal(normalizeProduct(node("1", { status }))?.availableForAds, false, String(status));
  }

  // 4. no destination Shopify named. A URL is NEVER built from the handle —
  //    `https://{shop}/products/{handle}` 404s for exactly the unpublished
  //    products it would be built for, and the click is paid for.
  const noUrl = { onlineStoreUrl: null, onlineStorePreviewUrl: null };
  assert.equal(normalizeProduct(node("1", noUrl))?.availableForAds, false);
  assert.equal(normalizeProduct(node("1", noUrl))?.productUrl, null);
  // An http: or otherwise unusable destination is no destination.
  const insecure = { onlineStoreUrl: "http://shop.example.com/p", onlineStorePreviewUrl: null };
  assert.equal(normalizeProduct(node("1", insecure))?.availableForAds, false);
  assert.equal(normalizeProduct(node("1", insecure))?.productUrl, null);
});

test("THE PUBLISHED PRODUCT PAGE IS PREFERRED, and the preview URL is the fallback", () => {
  // The regression this rule exists for: ACTIVE products whose `onlineStoreUrl`
  // is null because they are not on the Online Store channel. They used to be
  // ineligible to a product, which emptied the picker for a whole catalogue.
  const unpublished = normalizeProduct(
    node("1", {
      onlineStoreUrl: null,
      onlineStorePreviewUrl: "https://shop.example.com/products/product-1?preview=1",
    }),
  );
  assert.equal(unpublished?.availableForAds, true);
  assert.equal(unpublished?.productUrl, "https://shop.example.com/products/product-1?preview=1");

  // When Shopify names both, the REAL published page wins — a preview URL never
  // displaces a product page a customer can actually reach.
  const published = normalizeProduct(
    node("1", { onlineStorePreviewUrl: "https://shop.example.com/products/product-1?preview=1" }),
  );
  assert.equal(published?.productUrl, "https://shop.example.com/products/product-1");
});

test("the eligibility rule changes NOTHING else about a product", () => {
  // The fields a merchant sees and an ad renders are untouched by the rule —
  // only `availableForAds` and the source of `productUrl` moved.
  const before = normalizeProduct(node("1"));
  const withPreview = normalizeProduct(
    node("1", { onlineStorePreviewUrl: "https://shop.example.com/products/product-1?preview=1" }),
  );
  assert.ok(before && withPreview);
  assert.deepEqual(
    { ...withPreview, availableForAds: before.availableForAds, productUrl: before.productUrl },
    before,
  );
  assert.equal(before.shopifyProductId, "gid://shopify/Product/1");
  assert.equal(before.title, "Product 1");
  assert.equal(before.description, "A description.");
  assert.equal(before.handle, "product-1");
  assert.equal(before.priceMinMicros, 19_990_000);
  assert.equal(before.priceMaxMicros, 29_990_000);
  assert.equal(before.currencyCode, "GBP");
  assert.equal(before.status, "ACTIVE");
  assert.equal(before.totalInventory, 5);
  assert.equal(before.images.length, 2);
});


test("availability does NOT depend on inventory", () => {
  // `totalInventory` is null on made-to-order and digital products, so
  // requiring it would hide every one of them.
  assert.equal(normalizeProduct(node("1", { totalInventory: null }))?.availableForAds, true);
  assert.equal(normalizeProduct(node("1", { totalInventory: 0 }))?.availableForAds, true);
  assert.equal(normalizeProduct(node("1", { totalInventory: null }))?.totalInventory, null);
});

test("ONLY HTTPS IMAGE URLS SURVIVE, and duplicates are collapsed", () => {
  const product = normalizeProduct(
    node("1", {
      featuredImage: { url: "javascript:alert(1)", altText: "x" },
      images: {
        nodes: [
          { url: "https://cdn.example.com/a.jpg", altText: "a" },
          { url: "https://cdn.example.com/a.jpg", altText: "duplicate" },
          { url: "http://cdn.example.com/insecure.jpg", altText: "b" },
          { url: "data:image/png;base64,AAAA", altText: "c" },
        ],
      },
    }),
  );
  assert.deepEqual(product?.images, [{ url: "https://cdn.example.com/a.jpg", altText: "a" }]);
});

test("the image list is capped", () => {
  const many = Array.from({ length: 20 }, (_, i) => ({
    url: `https://cdn.example.com/${i}.jpg`,
    altText: null,
  }));
  const product = normalizeProduct(node("1", { featuredImage: null, images: { nodes: many } }));
  assert.equal(product?.images.length, MAX_IMAGES_PER_PRODUCT);
});

test("an unusable node is DROPPED and counted, never stored with a placeholder", () => {
  const { products, skipped } = normalizeProductPage([
    node("1"),
    { id: null, title: "No id" },
    { id: "gid://shopify/Product/2" },
    "not an object",
    null,
  ]);
  assert.equal(products.length, 1);
  assert.equal(skipped, 4);
});

// ── classification ───────────────────────────────────────────────────────────

test("A REVOKED OR UNINSTALLED APP IS REPORTED AS NEEDING A RECONNECT", () => {
  for (const err of [new ShopifyHttpError(401), new ShopifyHttpError(404)]) {
    const classified = classifyShopifyError(err);
    assert.equal(classified.requiresReconnect, true);
    assert.equal(classified.retryable, false);
  }
  assert.equal(classifyShopifyError(new ShopifyGraphqlError("UNAUTHENTICATED")).requiresReconnect, true);
  assert.equal(classifyShopifyError(new ShopifyGraphqlError("ACCESS_DENIED")).code, "insufficient_scope");
});

test("AN OUTAGE IS NEVER REPORTED AS A DISCONNECTION", () => {
  // Reporting a 503 as "you are disconnected" sends a merchant to reconnect a
  // connection that is perfectly fine.
  for (const err of [new ShopifyHttpError(500), new ShopifyHttpError(503), new Error("timeout")]) {
    const classified = classifyShopifyError(err);
    assert.equal(classified.requiresReconnect, false, `${err}`);
    assert.equal(classified.retryable, true, `${err}`);
  }
  const throttled = classifyShopifyError(new ShopifyHttpError(429));
  assert.equal(throttled.requiresReconnect, false);
  assert.equal(throttled.retryable, true);
});

test("an unseen status is NAMED, never diagnosed", () => {
  const classified = classifyShopifyError(new ShopifyHttpError(418));
  assert.equal(classified.code, "unknown");
  assert.equal(classified.requiresReconnect, false);
  assert.match(classified.message, /418/);
});

test("NO CLASSIFIED MESSAGE CARRIES A TOKEN, A URL OR A BODY", () => {
  const errors = [
    new ShopifyHttpError(401),
    new ShopifyHttpError(500),
    new ShopifyGraphqlError("ACCESS_DENIED"),
    new Error("connect ECONNREFUSED 1.2.3.4:443"),
  ];
  for (const err of errors) {
    const message = classifyShopifyError(err).message;
    assert.doesNotMatch(message, /shpat_|Bearer|X-Shopify-Access-Token/i);
    assert.doesNotMatch(message, /https?:\/\//);
    assert.doesNotMatch(message, /ECONNREFUSED|1\.2\.3\.4/);
  }
  // The exception messages themselves carry no URL or body either.
  assert.doesNotMatch(new ShopifyHttpError(401).message, /https?:\/\//);
  assert.doesNotMatch(new ShopifyGraphqlError("ACCESS_DENIED").message, /https?:\/\//);
});
