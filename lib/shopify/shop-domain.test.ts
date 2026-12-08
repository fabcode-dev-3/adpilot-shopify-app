import { test } from "node:test";
import assert from "node:assert/strict";

import {
  assertShopDomain,
  checkShopDomain,
  shopAdminUrl,
  ShopDomainError,
  MAX_SHOP_SUBDOMAIN_LENGTH,
} from "./shop-domain";

// ─────────────────────────────────────────────────────────────────────────────
// THE SHOP DOMAIN GUARD. Ported from ../adpilot-saas/lib/shopify/shop-domain.test.ts.
//
// The SaaS file also tested its Shopify OAuth code-grant flow (authorization URL, redirect
// HMAC, scope parsing). That flow does not exist here (S4: managed install + token
// exchange), so those tests were not ported. The domain guard matters MORE here: every
// shop domain reaching the token endpoint comes from a session token or webhook header,
// and an unvalidated one would be an SSRF that POSTs SHOPIFY_API_SECRET to its host.
// ─────────────────────────────────────────────────────────────────────────────


test("a real shop domain is accepted and reported in both parts", () => {
  const checked = checkShopDomain("my-store.myshopify.com");
  assert.equal(checked.ok, true);
  assert.equal(checked.ok && checked.domain, "my-store.myshopify.com");
  assert.equal(checked.ok && checked.subdomain, "my-store");
});

test("A HOST THAT IS NOT SHOPIFY'S IS REFUSED — the SSRF this guard exists for", () => {
  // Every one of these, unvalidated, becomes a URL this server POSTs the app
  // secret to. None may pass, and none may be "repaired" into something that
  // does.
  for (const hostile of [
    "evil.example.com",
    "https://evil.example.com",
    "evil.example.com/my-store.myshopify.com",
    "my-store.myshopify.com.evil.example.com",
    "myshopify.com",
    "attacker.com#my-store.myshopify.com",
    "attacker.com?x=my-store.myshopify.com",
    "my-store.myshopify.com@evil.example.com",
    "user:pass@my-store.myshopify.com",
    "my-store.myshopify.com:8080",
    "localhost",
    "127.0.0.1",
    "169.254.169.254",
    "my-store.myshopify.com/admin/oauth/access_token?x=",
  ]) {
    const checked = checkShopDomain(hostile);
    assert.equal(checked.ok, false, `must refuse: ${hostile}`);
  }
});

test("the guard REFUSES rather than sanitising", () => {
  // A rewritten value is a DIFFERENT value. Nothing may come back as a domain
  // other than the one that was checked — so a hostile input can never be
  // repaired into a passing one.
  for (const input of ["evil.com", "a..myshopify.com", "-a.myshopify.com"]) {
    const checked = checkShopDomain(input);
    assert.equal(checked.ok, false, input);
  }
  // The one accepted tidy-up is a scheme and a trailing slash, and it happens
  // BEFORE the suffix check, so it cannot launder anything past it.
  const tidied = checkShopDomain("https://My-Store.myshopify.com/");
  assert.equal(tidied.ok && tidied.domain, "my-store.myshopify.com");
});

test("LOWERCASING CANNOT TURN A REFUSAL INTO A PASS", () => {
  // The only normalisation this guard performs. If any input failed lowercased
  // but passed as typed, the normalisation would be doing work it should not.
  const inputs = [
    "EVIL.COM",
    "My-Store.myshopify.com",
    "MY-STORE.MYSHOPIFY.COM",
    "Evil.Example.Com",
    "-A.MyShopify.com",
    "a.myshopify.com.EVIL.io",
  ];
  for (const input of inputs) {
    const asTyped = checkShopDomain(input);
    const lowered = checkShopDomain(input.toLowerCase());
    assert.equal(asTyped.ok, lowered.ok, `case changed the verdict for ${input}`);
  }
});

test("a malformed subdomain is refused, including the DNS-illegal shapes", () => {
  for (const bad of [
    ".myshopify.com",
    "-store.myshopify.com",
    "store-.myshopify.com",
    "sto--re.myshopify.com".replace("--", "--"), // interior double hyphen
    "a.b.myshopify.com",
    "st ore.myshopify.com",
    "store_name.myshopify.com",
    "stóre.myshopify.com",
  ]) {
    const checked = checkShopDomain(bad);
    assert.equal(checked.ok, false, `must refuse: ${bad}`);
  }
});

test("an over-long subdomain is refused at the DNS label limit", () => {
  const ok = `${"a".repeat(MAX_SHOP_SUBDOMAIN_LENGTH)}.myshopify.com`;
  const tooLong = `${"a".repeat(MAX_SHOP_SUBDOMAIN_LENGTH + 1)}.myshopify.com`;
  assert.equal(checkShopDomain(ok).ok, true);
  const refused = checkShopDomain(tooLong);
  assert.equal(refused.ok, false);
  assert.equal(refused.ok === false && refused.code, "too_long");
});

test("absent, empty and non-string inputs are refused rather than coerced", () => {
  for (const empty of [null, undefined, "", "   ", 42, {}, [], true]) {
    assert.equal(checkShopDomain(empty).ok, false, String(empty));
  }
});

test("NO REFUSAL MESSAGE ECHOES WHAT WAS TYPED", () => {
  // A refused domain is still something a merchant entered, and an error page
  // that reflects it back is a reflected-content surface for no benefit.
  const checked = checkShopDomain("evil.example.com/<script>");
  assert.equal(checked.ok, false);
  assert.equal(checked.ok === false && checked.message.includes("evil.example.com"), false);
  assert.equal(checked.ok === false && checked.message.includes("<script>"), false);
});

test("assertShopDomain throws a typed error carrying the code, not the value", () => {
  assert.throws(
    () => assertShopDomain("evil.example.com"),
    (err: unknown) => err instanceof ShopDomainError && err.code === "wrong_suffix",
  );
  assert.equal(assertShopDomain("shop.myshopify.com"), "shop.myshopify.com");
});

// ── URL construction ─────────────────────────────────────────────────────────

test("shopAdminUrl VALIDATES ITS OWN INPUT — there is no ordering a caller can get wrong", () => {
  assert.throws(() => shopAdminUrl("evil.example.com", "/admin/oauth/access_token"), ShopDomainError);
  assert.equal(
    shopAdminUrl("shop.myshopify.com", "/admin/oauth/access_token"),
    "https://shop.myshopify.com/admin/oauth/access_token",
  );
});

test("AN ABSOLUTE PATH CANNOT SMUGGLE A DIFFERENT HOST past shopAdminUrl", () => {
  // `new URL(path, origin)` honours an absolute URL and drops the origin — the
  // trap `appUrl` records. Concatenation after both halves are checked cannot,
  // and a path that is not rooted is refused outright.
  assert.throws(() => shopAdminUrl("shop.myshopify.com", "https://evil.example.com/x"), ShopDomainError);
  assert.throws(() => shopAdminUrl("shop.myshopify.com", "//evil.example.com/x"), ShopDomainError);
  const built = shopAdminUrl("shop.myshopify.com", "/admin/x");
  assert.equal(new URL(built).host, "shop.myshopify.com");
});
