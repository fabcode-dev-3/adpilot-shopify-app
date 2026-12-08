import { test } from "node:test";
import assert from "node:assert/strict";

import { describeMetaConnection, type MetaConnectionState } from "./meta-connection-state";
import type { PublicMetaConnection } from "./serialize";
import { META_REQUIRED_SCOPES } from "../meta-ads/scopes";

const NOW = new Date("2026-09-07T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

function conn(overrides: Partial<PublicMetaConnection> = {}): PublicMetaConnection {
  return {
    platform: "meta",
    status: "connected",
    adAccountId: "1234567890",
    pageId: "9876543210",
    accountName: "Pixelfex Ads",
    currencyCode: "INR",
    timeZone: "Asia/Kolkata",
    scopes: [...META_REQUIRED_SCOPES],
    hasCredential: true,
    connectedAt: new Date("2026-08-01T00:00:00.000Z"),
    lastVerifiedAt: NOW,
    lastErrorCode: null,
    lastErrorAt: null,
    tokenExpiresAt: new Date(NOW.getTime() + 45 * DAY),
    ...overrides,
  } as PublicMetaConnection;
}

/** Every state this machine can produce, for the exhaustive invariant below. */
const ALL_VIEWS: { label: MetaConnectionState; connection: PublicMetaConnection | null }[] = [
  { label: "absent", connection: null },
  { label: "revoked", connection: conn({ status: "revoked" }) },
  { label: "revoked", connection: conn({ hasCredential: false }) },
  { label: "expired", connection: conn({ tokenExpiresAt: new Date(NOW.getTime() - DAY) }) },
  { label: "error", connection: conn({ status: "error", lastErrorCode: "rate_limited" }) },
  { label: "insufficient_scope", connection: conn({ scopes: ["ads_management"] }) },
  { label: "connected_no_account", connection: conn({ adAccountId: null }) },
  { label: "connected_no_page", connection: conn({ pageId: null }) },
  { label: "expiring_soon", connection: conn({ tokenExpiresAt: new Date(NOW.getTime() + 3 * DAY) }) },
  { label: "connected", connection: conn() },
  { label: "connected", connection: conn({ tokenExpiresAt: null }) },
];

// ── THE INVARIANT EVERY AVAILABILITY ANSWER IN THIS PROJECT HOLDS ──────────

test("`reason` IS NON-NULL EXACTLY ON THE UNAVAILABLE ANSWERS, IN EVERY STATE", () => {
  // The property the whole available/reason pattern rests on: a disabled
  // control can never render with nothing explaining it.
  for (const { label, connection } of ALL_VIEWS) {
    const view = describeMetaConnection(connection, NOW);
    for (const [name, availability] of [
      ["accountPicker", view.accountPicker],
      ["pagePicker", view.pagePicker],
      ["campaigns", view.campaigns],
    ] as const) {
      assert.equal(
        availability.reason === null,
        availability.available,
        `${label}/${name}: reason and available disagree`,
      );
      if (!availability.available) {
        assert.ok(
          (availability.reason ?? "").length > 25,
          `${label}/${name}: reason too thin`,
        );
      }
    }
    assert.ok(view.headline.length > 3, `${label}: no headline`);
    assert.ok(view.detail.length > 30, `${label}: no detail`);
  }
});

test("every expected state is reachable — the machine is not collapsing cases", () => {
  const produced = new Set(
    ALL_VIEWS.map(({ connection }) => describeMetaConnection(connection, NOW).state),
  );
  for (const expected of [
    "absent",
    "revoked",
    "expired",
    "error",
    "insufficient_scope",
    "connected_no_account",
    "connected_no_page",
    "expiring_soon",
    "connected",
  ] as const) {
    assert.ok(produced.has(expected), `state "${expected}" is unreachable`);
  }
});

// ── the three states Google has no equivalent of ───────────────────────────

test("A NARROWED GRANT IS ITS OWN STATE, not `error`", () => {
  // Meta's consent screen has per-permission toggles, so a connect can succeed
  // and still be unusable. Reporting it as an error would send the merchant
  // looking for an outage.
  const view = describeMetaConnection(conn({ scopes: ["ads_management"] }), NOW);
  assert.equal(view.state, "insufficient_scope");
  assert.equal(view.needsReconnect, true);
  assert.match(view.detail, /unticking one is what produces this/i);
  // Ads permission IS present, so the ad-account picker still works…
  assert.equal(view.accountPicker.available, true);
  // …but the Pages permission is not, so that picker cannot.
  assert.equal(view.pagePicker.available, false);
  assert.match(view.pagePicker.reason ?? "", /Pages permission/i);
});

test("A MISSING PAGE IS ITS OWN STATE — reconnecting would fix nothing", () => {
  const view = describeMetaConnection(conn({ pageId: null }), NOW);
  assert.equal(view.state, "connected_no_page");
  assert.equal(view.needsReconnect, false, "a reconnect does not pick a Page");
  assert.equal(view.pagePicker.available, true);
  assert.equal(view.campaigns.available, false);
  assert.match(view.campaigns.reason ?? "", /Page/);
});

test("EXPIRING SOON STILL ALLOWS CAMPAIGNS — it works today", () => {
  // Refusing a week early would cost the merchant a week to prevent nothing.
  const view = describeMetaConnection(
    conn({ tokenExpiresAt: new Date(NOW.getTime() + 3 * DAY) }),
    NOW,
  );
  assert.equal(view.state, "expiring_soon");
  assert.equal(view.campaigns.available, true);
  assert.equal(view.needsReconnect, false);
  assert.equal(view.needsAttention, true, "it still needs a human before it breaks");
  assert.equal(view.daysUntilExpiry, 3);
  assert.match(view.detail, /nothing is paused automatically/i);
});

test("the 60-day expiry is explained, because it is not obvious", () => {
  const expired = describeMetaConnection(
    conn({ tokenExpiresAt: new Date(NOW.getTime() - DAY) }),
    NOW,
  );
  assert.equal(expired.state, "expired");
  assert.match(expired.detail, /60 days/);
  assert.equal(expired.campaigns.available, false);
});

// ── absence is never a finding ─────────────────────────────────────────────

test("AN ABSENT EXPIRY IS `unknown`, NOT HEALTHY AND NOT EXPIRED", () => {
  // Meta does not always report one. "We were not told" is a different fact
  // from "it is fine", and a null must not be read as an epoch.
  const view = describeMetaConnection(conn({ tokenExpiresAt: null }), NOW);
  assert.equal(view.state, "connected");
  assert.equal(view.daysUntilExpiry, null, "must not be 0 as a stand-in");
  assert.match(view.detail, /did not report an expiry/i);
});

test("an ERROR state concludes nothing about the account", () => {
  const view = describeMetaConnection(
    conn({ status: "error", lastErrorCode: "rate_limited" }),
    NOW,
  );
  assert.equal(view.state, "error");
  assert.equal(view.needsReconnect, false, "an outage is not a dead credential");
  assert.match(view.detail, /nothing about your account has been concluded/i);
  assert.match(view.detail, /temporary/i);
  assert.match(view.campaigns.reason ?? "", /Google campaigns are unaffected/i);
});

// ── the disconnect truth ───────────────────────────────────────────────────

test("A REVOKED CONNECTION SAYS LIVE CAMPAIGNS KEEP SPENDING", () => {
  // §5.1's central warning. Deleting a credential does not stop a campaign.
  for (const connection of [conn({ status: "revoked" }), conn({ hasCredential: false })]) {
    const view = describeMetaConnection(connection, NOW);
    assert.equal(view.state, "revoked");
    assert.match(view.detail, /still running and still spending/i);
  }
});

test("Meta being unavailable always says Google is unaffected", () => {
  // A merchant blocked on Meta should know they are not blocked on everything.
  for (const connection of [null, conn({ status: "error", lastErrorCode: "network" })]) {
    const reason = describeMetaConnection(connection, NOW).campaigns.reason ?? "";
    assert.match(reason, /Google/, reason);
  }
});

test("a healthy connection reports its remaining days and names the account", () => {
  const view = describeMetaConnection(conn(), NOW);
  assert.equal(view.state, "connected");
  assert.equal(view.daysUntilExpiry, 45);
  assert.match(view.headline, /Pixelfex Ads/);
  assert.equal(view.campaigns.available, true);
  assert.equal(view.needsAttention, false);
});

test("A FRESHLY CONNECTED WORKSPACE HAS NEITHER VALUE SET, AND SAYS SO", () => {
  // The state the connect callback leaves behind: a valid credential, no ad
  // account, no Page. `adAccountId`/`pageId` were typed non-nullable until
  // Step 6a, which made the type claim a value that is genuinely absent here.
  const fresh = describeMetaConnection(conn({ adAccountId: null, pageId: null }), NOW);
  assert.equal(fresh.state, "connected_no_account");
  assert.equal(fresh.campaigns.available, false);
  assert.match(fresh.campaigns.reason ?? "", /ad account/i);
});

test("BOTH PICKERS ARE AVAILABLE ON A FRESH CONNECTION — the deadlock, pinned", () => {
  // This asserted `pagePicker.available === false` until the picker was first
  // used against a real connection, and that answer deadlocked the flow: the
  // `pages` route gates its list on this, while `select` — the only writer —
  // requires BOTH ids in one atomic call. A freshly connected Workspace could
  // therefore never save anything, and Settings kept saying "not chosen yet"
  // after a connect that had succeeded.
  const fresh = describeMetaConnection(conn({ adAccountId: null, pageId: null }), NOW);
  assert.equal(fresh.accountPicker.available, true);
  assert.equal(
    fresh.pagePicker.available,
    true,
    "a Page list comes from the credential, not from an ad account",
  );

  // The state that DOES gate the Page picker is a narrowed grant — the only
  // legitimate reason not to offer it.
  const noPagesScope = describeMetaConnection(
    conn({ scopes: ["ads_management", "business_management"] }),
    NOW,
  );
  assert.equal(noPagesScope.pagePicker.available, false);
  assert.match(noPagesScope.pagePicker.reason ?? "", /Pages permission/i);
});

test("a connection with an account but no Page still reports connected_no_page", () => {
  // The state did not stop existing: a re-pick can still leave it, and it is
  // reported rather than treated as an anomaly.
  const noPage = describeMetaConnection(conn({ pageId: null }), NOW);
  assert.equal(noPage.state, "connected_no_page");
  assert.equal(noPage.pagePicker.available, true);
  assert.equal(noPage.campaigns.available, false);
  assert.match(noPage.campaigns.reason ?? "", /Page/);
});
