import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyWebhookHmac } from "./webhook-hmac";
import { TEST_APP, webhookHmac } from "./test-helpers";

const body = '{"shop_id":1,"shop_domain":"demo-shop.myshopify.com"}';

test("a correct HMAC over the raw body verifies", () => {
  assert.equal(verifyWebhookHmac(body, webhookHmac(body), TEST_APP.apiSecret), true);
});

test("forged, missing, wrong-secret and re-serialised bodies are refused", () => {
  assert.equal(verifyWebhookHmac(body, webhookHmac(body, "other-secret"), TEST_APP.apiSecret), false);
  assert.equal(verifyWebhookHmac(body, null, TEST_APP.apiSecret), false);
  assert.equal(verifyWebhookHmac(body, "", TEST_APP.apiSecret), false);
  assert.equal(verifyWebhookHmac(body, "not base64!", TEST_APP.apiSecret), false);
  assert.equal(verifyWebhookHmac(body, webhookHmac(body), ""), false);
  const reserialised = JSON.stringify(JSON.parse(body), null, 2);
  assert.equal(verifyWebhookHmac(reserialised, webhookHmac(body), TEST_APP.apiSecret), false);
});
