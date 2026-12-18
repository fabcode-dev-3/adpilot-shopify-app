import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Static source checks (not a live run): a product refresh that cannot be applied is
// recorded in OUR words, shown to the merchant, and forgotten once something works.
const root = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(root, p), "utf8").replace(/\r\n/g, "\n");

test("a failed product refresh records our sentence on the connection, and a good one clears it", () => {
  const src = read("lib/queue/handlers/shopify-product-refresh.ts");
  assert.match(src, /recordShopifyRefreshFailure\(\{[\s\S]*message: result\.classified\.message/);
  assert.match(src, /clearShopifyRefreshFailure\(workspaceId\)/);
});

test("a complete product sync clears an earlier refresh problem", () => {
  const src = read("lib/db/repo/shopify-connections.ts");
  assert.match(src, /input\.complete[\s\S]{0,120}lastRefreshErrorAt: null/);
});

test("the products panel shows the refresh problem with a way forward", () => {
  const src = read("components/settings/ShopifyProductsPanel.tsx");
  assert.match(src, /view\.refreshProblem/);
  assert.match(src, /Press Sync products/);
});
