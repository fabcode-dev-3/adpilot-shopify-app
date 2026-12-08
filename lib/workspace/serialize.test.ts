import { test } from "node:test";
import assert from "node:assert/strict";

import { toPublicGoogleConnection, toPublicMetaConnection } from "./serialize";

// A document shaped like what Mongo returns, carrying credentials that MUST NOT
// appear in the public projection.
const ENVELOPE = {
  keyVersion: 2,
  iv: "SECRET_IV_VALUE",
  tag: "SECRET_TAG_VALUE",
  ciphertext: "SECRET_CIPHERTEXT_VALUE",
};

const googleDoc = {
  _id: "conn-1",
  workspaceId: "ws-1",
  customerId: "1234567890",
  loginCustomerId: "9876543210",
  currencyCode: "INR",
  timeZone: "Asia/Calcutta",
  accountName: "Test Account",
  refreshTokenEnc: ENVELOPE,
  scopes: ["https://www.googleapis.com/auth/adwords"],
  consentedAt: new Date("2026-09-01T00:00:00Z"),
  merchantCenterId: "5790336351",
  merchantRefreshTokenEnc: ENVELOPE,
  merchantScopes: ["https://www.googleapis.com/auth/content"],
  merchantConsentedAt: new Date("2026-09-02T00:00:00Z"),
  merchantLinkVerifiedAt: new Date("2026-09-02T00:00:00Z"),
  status: "connected",
  lastVerifiedAt: new Date("2026-09-03T00:00:00Z"),
  lastErrorCode: undefined,
  lastErrorAt: undefined,
  merchantStatus: "connected",
  merchantLastErrorCode: undefined,
  merchantLastErrorAt: undefined,
  connectedAt: new Date("2026-09-01T00:00:00Z"),
  connectedByUserId: "user-1",
  updatedAt: new Date("2026-09-03T00:00:00Z"),
} as never;

const metaDoc = {
  _id: "conn-2",
  workspaceId: "ws-1",
  adAccountId: "act-1",
  pageId: "page-1",
  currencyCode: "INR",
  timeZone: "Asia/Calcutta",
  accountName: "Meta Account",
  accessTokenEnc: ENVELOPE,
  scopes: ["ads_management"],
  consentedAt: new Date("2026-09-01T00:00:00Z"),
  tokenExpiresAt: new Date("2026-11-01T00:00:00Z"),
  status: "connected",
  lastVerifiedAt: null,
  connectedAt: new Date("2026-09-01T00:00:00Z"),
  connectedByUserId: "user-1",
  updatedAt: new Date("2026-09-01T00:00:00Z"),
} as never;

const SECRET_MARKERS = [
  "SECRET_IV_VALUE",
  "SECRET_TAG_VALUE",
  "SECRET_CIPHERTEXT_VALUE",
  "ciphertext",
  "refreshTokenEnc",
  "accessTokenEnc",
  "merchantRefreshTokenEnc",
  "keyVersion",
];

test("the Google public projection contains NO credential material of any kind", () => {
  const blob = JSON.stringify(toPublicGoogleConnection(googleDoc));
  for (const marker of SECRET_MARKERS) {
    assert.equal(blob.includes(marker), false, `public projection leaked "${marker}"`);
  }
});

test("the Meta public projection contains NO credential material of any kind", () => {
  const blob = JSON.stringify(toPublicMetaConnection(metaDoc));
  for (const marker of SECRET_MARKERS) {
    assert.equal(blob.includes(marker), false, `public projection leaked "${marker}"`);
  }
});

test("credential PRESENCE is reported as a boolean — and reports false when absent", () => {
  const withCreds = toPublicGoogleConnection(googleDoc);
  assert.equal(withCreds.hasCredential, true);
  assert.equal(withCreds.hasMerchantCredential, true);

  const revoked = toPublicGoogleConnection({
    ...(googleDoc as unknown as Record<string, unknown>),
    refreshTokenEnc: undefined,
    merchantRefreshTokenEnc: undefined,
  } as never);
  assert.equal(revoked.hasCredential, false);
  assert.equal(revoked.hasMerchantCredential, false);
});

test("the projection is an ALLOW-LIST: an unknown field added to the document does not appear", () => {
  // The property that makes D7 worth the extra code. A future schema field is
  // invisible until someone names it in the projection.
  const withFutureField = toPublicGoogleConnection({
    ...(googleDoc as unknown as Record<string, unknown>),
    someFutureSecretField: "LEAK_ME",
  } as never);
  assert.equal(JSON.stringify(withFutureField).includes("LEAK_ME"), false);
  assert.equal(JSON.stringify(withFutureField).includes("someFutureSecretField"), false);
});

test("the operational fields the UI needs DO survive, so the projection is not vacuous", () => {
  const pub = toPublicGoogleConnection(googleDoc);
  assert.equal(pub.customerId, "1234567890");
  assert.equal(pub.merchantCenterId, "5790336351");
  assert.equal(pub.currencyCode, "INR");
  assert.equal(pub.timeZone, "Asia/Calcutta");
  assert.equal(pub.status, "connected");
  assert.equal(pub.merchantStatus, "connected");
  assert.deepEqual(pub.scopes, ["https://www.googleapis.com/auth/adwords"]);
  assert.deepEqual(pub.merchantScopes, ["https://www.googleapis.com/auth/content"]);
});

test("absent optional fields become null, never undefined — so JSON carries the key", () => {
  // `undefined` disappears from JSON, which makes a missing field and a field
  // that was never read indistinguishable to a client. Null says "read, absent".
  const pub = toPublicGoogleConnection({
    ...(googleDoc as unknown as Record<string, unknown>),
    loginCustomerId: undefined,
    accountName: undefined,
    merchantCenterId: undefined,
  } as never);
  const parsed = JSON.parse(JSON.stringify(pub)) as Record<string, unknown>;
  assert.equal("loginCustomerId" in parsed, true);
  assert.equal(parsed.loginCustomerId, null);
  assert.equal(parsed.accountName, null);
  assert.equal(parsed.merchantCenterId, null);
});
