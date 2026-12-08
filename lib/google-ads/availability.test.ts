import { test } from "node:test";
import assert from "node:assert/strict";

import {
  campaignTypeAvailability,
  campaignTypeOptions,
  hasAnyBuildableCampaignType,
  requiresMerchantCenter,
  campaignTypeLabel,
} from "./availability";
import { CAMPAIGN_TYPE_VALUES, type CampaignType } from "../domain/vocabulary";
import type {
  GoogleConnectionView,
  GoogleConnectionState,
  MerchantAccessState,
} from "../workspace/connection-state";

function view(
  state: GoogleConnectionState,
  merchantState: MerchantAccessState = "absent",
): GoogleConnectionView {
  return {
    state,
    headline: "h",
    detail: "d",
    needsReconnect: false,
    needsAttention: false,
    accountPicker: { available: state === "connected", reason: null },
    merchant: {
      state: merchantState,
      headline: "h",
      detail: "d",
      consent: { available: false, reason: "r" },
    },
  };
}

const ALL_GOOGLE_STATES: GoogleConnectionState[] = [
  "absent",
  "connected_no_account",
  "connected",
  "error",
  "revoked",
];
const ALL_MERCHANT_STATES: MerchantAccessState[] = [
  "absent",
  "id_only_no_consent",
  "consent_only_no_id",
  "connected",
  "error",
  "revoked",
];

// ── the Search-only Workspace, which is the whole product story ─────────────

test("SEARCH IS AVAILABLE ON A CONNECTED WORKSPACE WITH NO MERCHANT CENTER", () => {
  // The Workspace B shape from CLAUDE.md's table: Google Ads connected, no
  // Merchant Center, Search only. If this ever fails, the services/lead-gen
  // half of the product is broken.
  for (const merchantState of ALL_MERCHANT_STATES) {
    const verdict = campaignTypeAvailability("rsa", view("connected", merchantState));
    assert.equal(verdict.available, true, `merchant=${merchantState}`);
    assert.equal(verdict.reason, null);
  }
});

test("Search NEVER requires Merchant Center", () => {
  assert.equal(requiresMerchantCenter("rsa"), false);
  assert.equal(requiresMerchantCenter("shopping"), true);
  assert.equal(requiresMerchantCenter("pmax"), true);
});

// ── the ecommerce Workspace ─────────────────────────────────────────────────

test("Shopping and PMax unlock on a connected feed — and nothing else does", () => {
  // The Workspace A shape: everything available.
  for (const type of CAMPAIGN_TYPE_VALUES) {
    assert.equal(
      campaignTypeAvailability(type, view("connected", "connected")).available,
      true,
      type,
    );
  }

  // And they are unavailable in EVERY other merchant state.
  for (const merchantState of ALL_MERCHANT_STATES.filter((s) => s !== "connected")) {
    for (const type of ["shopping", "pmax"] as const) {
      assert.equal(
        campaignTypeAvailability(type, view("connected", merchantState)).available,
        false,
        `${type}/${merchantState}`,
      );
    }
  }
});

test("PMax IS GATED even though it can technically launch asset-only", () => {
  // The reference's 2026-08-27 decision, and the reasoning carries: a
  // Performance Max campaign without a product feed is a shopping-less PMax,
  // which is not what a merchant picking it expects.
  assert.equal(campaignTypeAvailability("pmax", view("connected", "absent")).available, false);
});

// ── Google Ads gates everything, and the ORDER is the message ───────────────

test("NO CONNECTION BLOCKS EVERY TYPE, INCLUDING SEARCH", () => {
  for (const state of ["absent", "connected_no_account", "error", "revoked"] as const) {
    for (const type of CAMPAIGN_TYPE_VALUES) {
      const verdict = campaignTypeAvailability(type, view(state, "connected"));
      assert.equal(verdict.available, false, `${type}/${state}`);
    }
  }
});

test("A DISCONNECTED WORKSPACE ASKING FOR SHOPPING IS TOLD TO CONNECT GOOGLE ADS", () => {
  // Not told about Merchant Center, which it cannot act on yet. Each refusal
  // names the ONE next action.
  const verdict = campaignTypeAvailability("shopping", view("absent", "absent"));
  assert.equal(verdict.available, false);
  assert.match(verdict.reason ?? "", /Connect a Google Ads account/i);
  assert.equal(
    /Merchant Center/i.test(verdict.reason ?? ""),
    false,
    "it named a step the merchant cannot take yet",
  );
});

test("an ERROR state refuses without concluding anything about the account", () => {
  // "A failed read is never a finding", at the altitude where it is easiest to
  // break: we refuse to BUILD because we cannot trust the read, and we say
  // exactly that.
  const verdict = campaignTypeAvailability("rsa", view("error"));
  assert.equal(verdict.available, false);
  assert.match(verdict.reason ?? "", /could not be read/i);
  assert.match(verdict.reason ?? "", /Nothing has been concluded/i);
});

test("`connected_no_account` says PICK AN ACCOUNT, not RECONNECT", () => {
  // The authorization is fine; only the selection is missing. Telling the
  // merchant to reconnect would send them through a consent screen for nothing.
  const verdict = campaignTypeAvailability("rsa", view("connected_no_account"));
  assert.match(verdict.reason ?? "", /Choose which Google Ads account/i);
  assert.equal(/[Rr]econnect/.test(verdict.reason ?? ""), false);
});

// ── the merchant half has FIVE distinct refusals ────────────────────────────

test("EACH MERCHANT STATE GIVES A DISTINCT, ACTIONABLE REASON", () => {
  // A generic "Merchant Center required" would be actionable in none of them:
  // an id with no consent and a consent with no id are different problems with
  // different fixes.
  const reasons = new Map<MerchantAccessState, string>();

  for (const merchantState of ALL_MERCHANT_STATES.filter((s) => s !== "connected")) {
    const verdict = campaignTypeAvailability("shopping", view("connected", merchantState));
    assert.equal(verdict.available, false, merchantState);
    reasons.set(merchantState, verdict.reason ?? "");
  }

  assert.equal(new Set(reasons.values()).size, reasons.size, "two merchant states share a reason");

  assert.match(reasons.get("absent") ?? "", /none linked/i);
  assert.match(reasons.get("id_only_no_consent") ?? "", /separate authorization/i);
  assert.match(reasons.get("consent_only_no_id") ?? "", /no Merchant Center ID recorded/i);
  assert.match(reasons.get("error") ?? "", /could not be read/i);
  assert.match(reasons.get("revoked") ?? "", /has been removed/i);
});

test("EVERY merchant refusal reassures that Search still works", () => {
  // The single most useful sentence in this whole module: a merchant blocked on
  // Shopping should know they are not blocked on everything.
  for (const merchantState of ALL_MERCHANT_STATES.filter((s) => s !== "connected")) {
    const reason =
      campaignTypeAvailability("shopping", view("connected", merchantState)).reason ?? "";
    assert.match(reason, /Search/, merchantState);
  }
});

test("the refusal names the type it is refusing", () => {
  const shopping = campaignTypeAvailability("shopping", view("connected", "absent")).reason ?? "";
  const pmax = campaignTypeAvailability("pmax", view("connected", "absent")).reason ?? "";
  assert.match(shopping, /Shopping/);
  assert.match(pmax, /Performance Max/);
  assert.notEqual(shopping, pmax, "the copy must never be generic across types");
});

// ── THE INVARIANT ───────────────────────────────────────────────────────────

test("`reason` IS NON-NULL EXACTLY ON THE UNAVAILABLE ANSWERS, ACROSS EVERY STATE", () => {
  // 5 connection states × 6 merchant states × 3 types = 90 combinations. This
  // is the property the whole `available`/`reason` pattern rests on: a disabled
  // control can never render with nothing explaining it.
  let checked = 0;

  for (const state of ALL_GOOGLE_STATES) {
    for (const merchantState of ALL_MERCHANT_STATES) {
      for (const type of CAMPAIGN_TYPE_VALUES) {
        const verdict = campaignTypeAvailability(type, view(state, merchantState));
        assert.equal(
          verdict.reason === null,
          verdict.available,
          `${type}/${state}/${merchantState}: reason and available disagree`,
        );
        if (!verdict.available) {
          assert.ok(
            (verdict.reason ?? "").length > 30,
            `${type}/${state}/${merchantState}: reason too thin`,
          );
        }
        checked += 1;
      }
    }
  }

  // 5 connection states × 6 merchant states × every campaign type (4 since App).
  const expected = 5 * 6 * CAMPAIGN_TYPE_VALUES.length;
  assert.equal(checked, expected, `expected ${expected} combinations, checked ${checked}`);
});

// ── the picker ──────────────────────────────────────────────────────────────

test("the picker returns EVERY type, so a disabled card carries its reason", () => {
  // A missing option teaches a merchant nothing, and the Search-vs-Shopping
  // story is something they need to be told.
  const options = campaignTypeOptions(view("connected", "absent"));
  assert.equal(options.length, CAMPAIGN_TYPE_VALUES.length);
  assert.deepEqual(options.map((o) => o.type), [...CAMPAIGN_TYPE_VALUES]);
  // With Google Ads connected and no Merchant Center, exactly the types that
  // need no product feed are available: Search, App, Local store visits and YouTube.
  assert.deepEqual(
    options.filter((o) => o.availability.available).map((o) => o.type),
    ["rsa", "app", "local", "youtube"],
  );
  for (const option of options) {
    assert.equal(option.label, campaignTypeLabel(option.type));
    // "App" is Google's own name for the type, and the shortest label.
    assert.ok(option.label.length >= 3);
  }
});

test("hasAnyBuildableCampaignType is true for Search-only and false when disconnected", () => {
  assert.equal(hasAnyBuildableCampaignType(view("connected", "absent")), true);
  assert.equal(hasAnyBuildableCampaignType(view("absent", "connected")), false);
  assert.equal(hasAnyBuildableCampaignType(view("revoked", "connected")), false);
});

// ── §1: capability comes from connections, never from businessKind ──────────

test("AVAILABILITY DEPENDS ON NOTHING BUT THE CONNECTION", () => {
  // §1: "what a Workspace can do is derived entirely from what is actually
  // connected to it" — a businessKind branch in this logic would be a bug. The
  // function's signature is the enforcement: it takes no workspace, no
  // businessKind and no environment, so it CANNOT branch on one.
  const connected = view("connected", "connected");
  const first = campaignTypeOptions(connected);
  const second = campaignTypeOptions(connected);
  assert.deepEqual(first, second);

  // And every type is decided by the two states alone.
  for (const type of CAMPAIGN_TYPE_VALUES as readonly CampaignType[]) {
    assert.deepEqual(
      campaignTypeAvailability(type, view("connected", "connected")),
      campaignTypeAvailability(type, view("connected", "connected")),
    );
  }
});
