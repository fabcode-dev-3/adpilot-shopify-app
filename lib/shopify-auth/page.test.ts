import { test } from "node:test";
import assert from "node:assert/strict";
import { bounceUrl, passThroughParams } from "./page";

test("passThroughParams drops id_token and an old shopify-reload, keeps the rest", () => {
  const p = passThroughParams({
    shop: "demo-shop.myshopify.com",
    host: "abc",
    id_token: "secret",
    "shopify-reload": "/x",
    multi: ["a", "b"],
  });
  assert.equal(p.get("id_token"), null);
  assert.equal(p.get("shopify-reload"), null);
  assert.equal(p.get("multi"), null);
  assert.equal(p.get("shop"), "demo-shop.myshopify.com");
  assert.equal(p.get("host"), "abc");
});

test("bounceUrl sends the same path and params back as shopify-reload, never the token", () => {
  const url = bounceUrl("/app", { shop: "demo-shop.myshopify.com", host: "abc", id_token: "tok.en.x" });
  assert.equal(url.startsWith("/bounce?"), true);
  assert.equal(url.includes("tok.en.x"), false);
  const sp = new URLSearchParams(url.slice("/bounce?".length));
  assert.equal(sp.get("shop"), "demo-shop.myshopify.com");
  assert.equal(sp.get("shopify-reload"), "/app?shop=demo-shop.myshopify.com&host=abc");
});

test("bounceUrl without params reloads the bare path", () => {
  assert.equal(bounceUrl("/app", {}), "/bounce?shopify-reload=%2Fapp");
});

test("bounceUrl refuses anything but a rooted same-origin path", () => {
  assert.throws(() => bounceUrl("https://evil.example.com/app", {}));
  assert.throws(() => bounceUrl("//evil.example.com/app", {}));
  assert.throws(() => bounceUrl("app", {}));
});
