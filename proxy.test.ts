import { test } from "node:test";
import assert from "node:assert/strict";
import { frameAncestors } from "./proxy";

test("a valid shop param scopes frame-ancestors to that shop and the admin", () => {
  assert.equal(
    frameAncestors("demo-shop.myshopify.com"),
    "frame-ancestors https://demo-shop.myshopify.com https://admin.shopify.com;",
  );
});

test("a missing or hostile shop param falls back to the generic Shopify pattern", () => {
  const generic = "frame-ancestors https://*.myshopify.com https://admin.shopify.com;";
  assert.equal(frameAncestors(null), generic);
  assert.equal(frameAncestors("evil.example.com"), generic);
  assert.equal(frameAncestors("demo.myshopify.com https://evil.example.com"), generic);
  assert.equal(frameAncestors("demo.myshopify.com;script-src *"), generic);
});
