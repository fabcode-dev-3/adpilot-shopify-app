import { test } from "node:test";
import assert from "node:assert/strict";

import { describeGoogleConnection, errorRequiresReconnect } from "./connection-state";
import { GOOGLE_ADWORDS_SCOPE, GOOGLE_CONTENT_SCOPE } from "../oauth/scopes";
import type { PublicGoogleConnection } from "./serialize";
import type { ConnectionErrorCode } from "../domain/vocabulary";

function conn(over: Partial<PublicGoogleConnection> = {}): PublicGoogleConnection {
  return {
    platform: "google",
    status: "connected",
    customerId: "1234567890",
    loginCustomerId: null,
    accountName: "Test Account",
    currencyCode: "INR",
    timeZone: "Asia/Calcutta",
    merchantCenterId: null,
    merchantStatus: "absent",
    merchantLinkVerifiedAt: null,
    merchantLastErrorCode: null,
    scopes: [GOOGLE_ADWORDS_SCOPE],
    merchantScopes: [],
    hasCredential: true,
    hasMerchantCredential: false,
    connectedAt: new Date("2026-09-01T00:00:00Z"),
    lastVerifiedAt: new Date("2026-09-04T00:00:00Z"),
    lastErrorCode: null,
    lastErrorAt: null,
    ...over,
  };
}

test("absent: no connection means no Google features, with the reason stated", () => {
  const view = describeGoogleConnection(null);
  assert.equal(view.state, "absent");
  assert.equal(view.accountPicker.available, false);
  assert.ok(view.accountPicker.reason);
  assert.equal(view.merchant.consent.available, false);
  assert.ok(view.merchant.consent.reason);
});

test("connected with an account picked is the healthy state", () => {
  const view = describeGoogleConnection(conn());
  assert.equal(view.state, "connected");
  assert.equal(view.needsReconnect, false);
  assert.equal(view.needsAttention, false);
  assert.equal(view.accountPicker.available, true);
  assert.equal(view.accountPicker.reason, null);
});

test("CONSENT GRANTED BUT NO ACCOUNT PICKED is a real, expected state", () => {
  // Not an error: the picker is a separate, workspace-bound step.
  const view = describeGoogleConnection(conn({ customerId: "" }));
  assert.equal(view.state, "connected_no_account");
  assert.equal(view.needsReconnect, false);
  assert.equal(view.needsAttention, true);
  assert.equal(view.accountPicker.available, true);
});

test("revoked asks for a reconnect", () => {
  const view = describeGoogleConnection(conn({ status: "revoked", hasCredential: false }));
  assert.equal(view.state, "revoked");
  assert.equal(view.needsReconnect, true);
  assert.equal(view.accountPicker.available, false);
});

test("a credential-less row reads as needing a reconnect even if status says connected", () => {
  const view = describeGoogleConnection(conn({ hasCredential: false }));
  assert.equal(view.needsReconnect, true);
});

// ── the rule that matters most ──────────────────────────────────────────────

test("A FAILED READ IS NOT A FINDING: a rate limit does NOT tell the user to reconnect", () => {
  const view = describeGoogleConnection(conn({ status: "error", lastErrorCode: "rate_limited" }));
  assert.equal(view.state, "error");
  assert.equal(view.needsReconnect, false, "a rate limit is not a dead credential");
  assert.equal(view.needsAttention, true);
  // The copy must not conclude anything about the account.
  assert.match(view.detail, /nothing about this account has been concluded/i);
  // ...and the picker stays usable, because nothing about access changed.
  assert.equal(view.accountPicker.available, true);
});

test("an outage and a disabled API also do not demand a reconnect", () => {
  const codes: ConnectionErrorCode[] = [
    "network",
    "service_disabled",
    "account_suspended",
    "unknown",
  ];
  for (const code of codes) {
    const view = describeGoogleConnection(conn({ status: "error", lastErrorCode: code }));
    assert.equal(view.needsReconnect, false, `${code} must not demand a reconnect`);
  }
});

test("a genuinely dead credential DOES demand a reconnect", () => {
  const codes: ConnectionErrorCode[] = [
    "invalid_grant",
    "insufficient_scope",
    "unauthenticated",
    "permission_denied",
  ];
  for (const code of codes) {
    const view = describeGoogleConnection(conn({ status: "error", lastErrorCode: code }));
    assert.equal(view.needsReconnect, true, `${code} should demand a reconnect`);
    assert.equal(view.accountPicker.available, false);
  }
});

test("an UNRECOGNISED error code defaults to NOT requiring a reconnect", () => {
  // Advice derived from something we could not read is worse than no advice.
  assert.equal(errorRequiresReconnect("something_new_from_google"), false);
  assert.equal(errorRequiresReconnect(null), false);
});

// ── availability/reason invariant ───────────────────────────────────────────

test("`reason` is non-null on EXACTLY the unavailable answers, across every state", () => {
  const cases: (PublicGoogleConnection | null)[] = [
    null,
    conn(),
    conn({ customerId: "" }),
    conn({ status: "revoked" }),
    conn({ status: "error", lastErrorCode: "invalid_grant" }),
    conn({ status: "error", lastErrorCode: "rate_limited" }),
    conn({ hasCredential: false }),
    conn({ merchantCenterId: "5790336351" }),
    conn({ merchantCenterId: "5790336351", hasMerchantCredential: true, merchantScopes: [GOOGLE_CONTENT_SCOPE], merchantStatus: "connected" }),
    conn({ merchantStatus: "revoked" }),
    conn({ merchantStatus: "error" }),
  ];

  for (const input of cases) {
    const view = describeGoogleConnection(input);
    for (const [label, availability] of [
      ["accountPicker", view.accountPicker],
      ["merchant.consent", view.merchant.consent],
    ] as const) {
      if (availability.available) {
        assert.equal(availability.reason, null, `${label}: available but carries a reason`);
      } else {
        assert.ok(
          availability.reason && availability.reason.length > 0,
          `${label}: unavailable with NOTHING explaining it — the state this pattern removes`,
        );
      }
    }
    // Every state must produce usable copy.
    assert.ok(view.headline.length > 0);
    assert.ok(view.detail.length > 0);
    assert.ok(view.merchant.headline.length > 0);
    assert.ok(view.merchant.detail.length > 0);
  }
});

// ── merchant: id and consent are separate facts ─────────────────────────────

test("MERCHANT ID WITHOUT CONSENT is its own state — Shopping must not look available", () => {
  const view = describeGoogleConnection(conn({ merchantCenterId: "5790336351" }));
  assert.equal(view.merchant.state, "id_only_no_consent");
  assert.match(view.merchant.detail, /permission to read its product feed has not been granted/i);
});

test("consent without an id asks which account to use", () => {
  const view = describeGoogleConnection(
    conn({ hasMerchantCredential: true, merchantScopes: [GOOGLE_CONTENT_SCOPE] }),
  );
  assert.equal(view.merchant.state, "consent_only_no_id");
});

test("id AND consent together is the only connected merchant state", () => {
  const view = describeGoogleConnection(
    conn({
      merchantCenterId: "5790336351",
      hasMerchantCredential: true,
      merchantScopes: [GOOGLE_CONTENT_SCOPE],
      merchantStatus: "connected",
    }),
  );
  assert.equal(view.merchant.state, "connected");
});

test("a merchant credential whose scopes lack `content` does NOT count as consent", () => {
  // The stored envelope existing is not the same as the scope being granted.
  const view = describeGoogleConnection(
    conn({ merchantCenterId: "5790336351", hasMerchantCredential: true, merchantScopes: [] }),
  );
  assert.equal(view.merchant.state, "id_only_no_consent");
});

test("REVOKING MERCHANT ACCESS SAYS GOOGLE ADS IS UNAFFECTED", () => {
  // The user-visible consequence of keeping two separate tokens rather than one
  // merged incremental-authorization token.
  const view = describeGoogleConnection(conn({ merchantStatus: "revoked" }));
  assert.equal(view.merchant.state, "revoked");
  assert.match(view.merchant.detail, /Google Ads itself is unaffected/i);
  // And the Ads side really is still connected.
  assert.equal(view.state, "connected");
});

test("merchant consent is unavailable while the Ads connection is not usable", () => {
  const overrides: Partial<PublicGoogleConnection>[] = [
    { status: "revoked" },
    { status: "error", lastErrorCode: "invalid_grant" },
    { hasCredential: false },
    { scopes: [] },
  ];
  for (const over of overrides) {
    const view = describeGoogleConnection(conn(over));
    assert.equal(view.merchant.consent.available, false);
    assert.ok(view.merchant.consent.reason);
  }
});
