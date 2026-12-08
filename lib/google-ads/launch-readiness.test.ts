import { test } from "node:test";
import assert from "node:assert/strict";

import { reviewLaunch, summarizeReadiness } from "./launch-readiness";

/**
 * A build that is otherwise ready. Every test below changes ONE thing, so a
 * finding can only come from the thing that changed.
 */
function ready(partial: Partial<Parameters<typeof reviewLaunch>[0]> = {}) {
  return {
    campaignType: "rsa" as const,
    objective: "leads" as const,
    adGroups: [{ name: "Shopify Development", keywordCount: 9, finalUrl: "https://example.com" }],
    headlines: Array.from({ length: 15 }, (_, i) => `Headline number ${i + 1}`),
    descriptions: Array.from({ length: 4 }, (_, i) => `Description ${i + 1} explains a benefit.`),
    keywordCount: 9,
    reservedKeywordCount: 0,
    negativeCount: 4,
    sitelinkCount: 4,
    calloutCount: 4,
    snippetCount: 2,
    unapprovedAssetCount: 0,
    locationCodes: [2124],
    languageCodes: [1000],
    budgetDailyMicros: 7_800_000_000,
    budgetVerdict: { severity: "ok" as const, message: "Fine." },
    budgetBlockers: [],
    policyStatus: "passed" as const,
    connectionStatus: "connected" as const,
    connectionCustomerId: "123-456-7890",
    merchantCenterId: null,
    createdPaused: true,
    ...partial,
  };
}

function blockers(input: Parameters<typeof reviewLaunch>[0]) {
  return reviewLaunch(input).filter((finding) => finding.severity === "blocker");
}

// ── the connection is a launch requirement, not a detail ────────────────────

test("NO CONNECTION blocks the launch", () => {
  // The failure this exists to prevent: a review reporting "0 blocking" for a
  // campaign with nowhere to go, the job enqueued, the worker refusing, and the
  // build left reading "Launching…" with no way back.
  const found = blockers(ready({ connectionStatus: null, connectionCustomerId: null }));
  assert.equal(found.length, 1);
  assert.equal(found[0].area, "connection");
  assert.match(found[0].message, /No Google Ads account is connected/);
  assert.ok(found[0].fix);
});

test("a REVOKED connection blocks the launch", () => {
  const found = blockers(ready({ connectionStatus: "revoked" }));
  assert.equal(found.length, 1);
  assert.match(found[0].message, /revoked/);
});

test("a connection in ERROR blocks the launch", () => {
  const found = blockers(ready({ connectionStatus: "error" }));
  assert.equal(found.length, 1);
  assert.match(found[0].message, /error state/);
});

test("a connection with no customer ID blocks the launch", () => {
  // Connected, and still nowhere to create the campaign.
  const found = blockers(ready({ connectionCustomerId: "   " }));
  assert.equal(found.length, 1);
  assert.match(found[0].message, /customer ID/);
});

test("a healthy connection produces no connection finding at all", () => {
  assert.equal(
    reviewLaunch(ready()).filter((finding) => finding.area === "connection").length,
    0,
  );
});

test("the connection blocker counts in the summary, so the button is disabled", () => {
  // The modal enables Launch only at `blockers === 0`, so this is the link
  // between the check and the control.
  const summary = summarizeReadiness(reviewLaunch(ready({ connectionStatus: null })));
  assert.ok(summary.blockers >= 1);
});

test("it is reported FIRST — nothing else matters without an account", () => {
  const findings = reviewLaunch(
    ready({ connectionStatus: null, adGroups: [], headlines: [], descriptions: [] }),
  );
  assert.equal(findings[0].area, "connection");
});
