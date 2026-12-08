import { test } from "node:test";
import assert from "node:assert/strict";

import { displayHost, displayPath, PLACEHOLDER_HOST } from "./ad-preview-url";

test("a searcher sees the hostname, never the scheme or the full URL", () => {
  assert.equal(displayHost("https://www.example.com/collections/rings?a=1"), "example.com");
  assert.equal(displayHost("http://example.com"), "example.com");
});

test("a subdomain is kept, because it is a different destination", () => {
  assert.equal(displayHost("https://shopifyexpert.example.com/"), "shopifyexpert.example.com");
});

test("no website on file shows a placeholder rather than an empty line", () => {
  assert.equal(displayHost(null), PLACEHOLDER_HOST);
  assert.equal(displayHost("   "), PLACEHOLDER_HOST);
});

test("a half-typed URL degrades rather than blanking the preview", () => {
  assert.equal(displayHost("www.example.com/x"), "example.com");
  assert.equal(displayHost("example.com"), "example.com");
});

test("the path is shown when there is one worth showing", () => {
  assert.equal(displayPath("https://example.com/shopify-development"), "/shopify-development");
});

test("a bare or trailing slash is nothing, and renders as nothing", () => {
  assert.equal(displayPath("https://example.com/"), "");
  assert.equal(displayPath("https://example.com"), "");
  assert.equal(displayPath("https://example.com/services/"), "/services");
});

test("no landing page means no path", () => {
  assert.equal(displayPath(null), "");
  assert.equal(displayPath("not a url"), "");
});
