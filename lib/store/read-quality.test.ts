import test from "node:test";
import assert from "node:assert/strict";
import { assessReadQuality, thinReadMessage } from "./read-quality";

test("one page and no items is a thin read", () => {
  assert.deepEqual(assessReadQuality({ pageCount: 1, productCount: 0 }), {
    thin: true,
    passwordProtected: false,
  });
});

test("a read with several pages, or with items, is not thin", () => {
  assert.equal(assessReadQuality({ pageCount: 12, productCount: 0 }).thin, false);
  assert.equal(assessReadQuality({ pageCount: 1, productCount: 3 }).thin, false);
});

test("UNKNOWN COUNTS ARE NOT THIN — a row with nothing recorded says nothing either way", () => {
  assert.equal(assessReadQuality({ pageCount: null, productCount: null }).thin, false);
  assert.equal(assessReadQuality({ pageCount: 1, productCount: undefined }).thin, false);
});

test("Shopify's password page is recognised by its path", () => {
  const q = assessReadQuality({
    pageCount: 1,
    productCount: 0,
    firstPage: { url: "https://shop.myshopify.com/password", markdown: "" },
  });
  assert.equal(q.passwordProtected, true);
});

test("Shopify's password page is recognised by its wording", () => {
  const q = assessReadQuality({
    pageCount: 1,
    productCount: 0,
    firstPage: { url: "https://shop.example", markdown: "# Opening soon\nEnter store using password" },
  });
  assert.equal(q.passwordProtected, true);
});

test("A PASSWORD HINT IS NEVER RAISED ON A READ THAT FOUND CONTENT", () => {
  const q = assessReadQuality({
    pageCount: 8,
    productCount: 20,
    firstPage: { url: "https://shop.example/password", markdown: "Enter store using password" },
  });
  assert.deepEqual(q, { thin: false, passwordProtected: false });
});

test("the message names the password page only when it was recognised", () => {
  assert.match(thinReadMessage({ thin: true, passwordProtected: true }), /password page/i);
  assert.doesNotMatch(thinReadMessage({ thin: true, passwordProtected: false }), /behind a password page/i);
});
