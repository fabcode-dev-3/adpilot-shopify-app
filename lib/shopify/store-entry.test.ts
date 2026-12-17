import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { parseStoreInput, storeAppUrl } from "./store-entry";
import { readSourceText } from "../testing/source-scan";

const ROOT = join(import.meta.dirname, "..", "..");
const CLIENT = "610a74ca458fbe44d0f061616fbaf379";

test("every way a merchant writes their store resolves to the same handle", () => {
  for (const input of [
    "plus-test-exzt8fri",
    "plus-test-exzt8fri.myshopify.com",
    "  PLUS-TEST-EXZT8FRI.MYSHOPIFY.COM  ",
    "https://plus-test-exzt8fri.myshopify.com",
    "http://plus-test-exzt8fri.myshopify.com/admin/products?x=1#top",
    "https://admin.shopify.com/store/plus-test-exzt8fri",
    "admin.shopify.com/store/plus-test-exzt8fri/apps/anything",
  ]) {
    const r = parseStoreInput(input);
    assert.equal(r.ok, true, input);
    if (r.ok) {
      assert.equal(r.handle, "plus-test-exzt8fri", input);
      assert.equal(r.domain, "plus-test-exzt8fri.myshopify.com", input);
    }
  }
});

test("a custom domain is refused with the way to find the Shopify address", () => {
  const r = parseStoreInput("https://www.my-shop.com/collections");
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.message, /\.myshopify\.com/);
});

test("empty, non-string and malformed input is refused", () => {
  for (const input of [undefined, null, 42, "", "   ", "a b", "-bad", "bad-", "x".repeat(400), ".myshopify.com", "my_store"]) {
    assert.equal(parseStoreInput(input).ok, false, String(input));
  }
});

test("no part of the input can choose the host: the result is rebuilt from a validated handle", () => {
  // Credentials, ports and look-alike hosts are refused or reduced to a plain handle.
  for (const hostile of [
    "https://evil.example.com@good.myshopify.com",
    "good.myshopify.com:8080",
    "evil.example.com/good.myshopify.com",
    "evil.com#good.myshopify.com",
    "good.myshopify.com.evil.com",
    "//evil.example.com",
  ]) {
    const r = parseStoreInput(hostile);
    if (r.ok) {
      const url = storeAppUrl(r.domain, CLIENT);
      assert.match(url, /^https:\/\/[a-z0-9-]+\.myshopify\.com\/admin\/apps\//, hostile);
      assert.doesNotMatch(url, /evil/, hostile);
    }
  }
  assert.equal(parseStoreInput("https://evil.example.com@good.myshopify.com").ok, false);
  assert.equal(parseStoreInput("good.myshopify.com.evil.com").ok, false);
});

test("the link is the store's own admin, at this app", () => {
  assert.equal(
    storeAppUrl("plus-test-exzt8fri.myshopify.com", CLIENT),
    `https://plus-test-exzt8fri.myshopify.com/admin/apps/${CLIENT}`,
  );
  assert.throws(() => storeAppUrl("plus-test-exzt8fri.myshopify.com", "bad id/../x"));
  assert.throws(() => storeAppUrl("evil.example.com", CLIENT));
});

// ── the entry page ─────────────────────────────────────────────────────────

test("the entry page still forwards Shopify's own loads, and shows the landing page to everyone else", () => {
  const page = readSourceText(join(ROOT, "app/page.tsx"));
  // Shopify opens the app URL with `shop`, `host`, `embedded` and `id_token`: any of them means
  // "the admin is loading me", and the query string must reach /app intact (it carries id_token).
  for (const key of ["shop", "host", "embedded", "id_token"]) assert.match(page, new RegExp(`"${key}"`), key);
  assert.match(page, /redirect\(qs \? `\/app\?\$\{qs\}` : "\/app"\)/);
  assert.match(page, /<LandingPage/);
});

test("the store field only opens the app and can be switched off; the page names no unverified claim", () => {
  const page = readSourceText(join(ROOT, "app/page.tsx"));
  // The landing page links to the App Store listing instead of asking for a store address (requirement 2.3.1).
  assert.match(page, /https:\/\/apps\.shopify\.com\/autoads-ai/);
  assert.doesNotMatch(readSourceText(join(ROOT, "components/landing/LandingPage.tsx")), /StoreEntryForm/);
  // The visible copy only: comments (which explain these very rules) are stripped first.
  const landing = readSourceText(join(ROOT, "components/landing/LandingPage.tsx"))
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
  // No statistics, testimonials, promised results or "official" claims (Shopify listing rules,
  // requirement 1.1.4). ("a guarantee" appears legitimately, as something the copy layer BLOCKS.)
  assert.doesNotMatch(landing, /\d+\s*%|testimonial|official partner|we guarantee|guaranteed|best-selling|#1\b/i);
  // Honest about spend: ads are paid to Google and Meta, campaigns are created paused.
  assert.match(landing, /paused/i);
  const form = readSourceText(join(ROOT, "components/landing/StoreEntryForm.tsx"));
  assert.match(form, /parseStoreInput/);
  assert.match(form, /storeAppUrl/);
});
