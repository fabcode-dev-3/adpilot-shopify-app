import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildLaunchSummary,
  describeLocations,
  launchState,
  LAUNCH_STATE_VIEW,
  type LaunchSummaryInput,
} from "./launch-summary";

function input(partial: Partial<LaunchSummaryInput> = {}): LaunchSummaryInput {
  return {
    name: "Shopify Development — Search",
    campaignType: "rsa",
    objective: "leads",
    budgetDailyMicros: 500_000_000,
    currencyCode: "INR",
    locationCode: 2356,
    additionalLocationCodes: [],
    languageCodes: [1000],
    adGroups: [{ name: "Shopify Development", keywordCount: 12 }],
    keywordCount: 12,
    headlineCount: 15,
    descriptionCount: 4,
    copySendable: true,
    approvedSitelinks: 2,
    approvedCallouts: 4,
    approvedSnippets: 1,
    unapprovedAssets: 3,
    policyStatus: "passed",
    ...partial,
  };
}

function rowFor(label: string, partial: Partial<LaunchSummaryInput> = {}) {
  return buildLaunchSummary(input(partial)).find((row) => row.label === label);
}

// ── the configuration is read, never invented ───────────────────────────────

test("the campaign's own name, type and objective are shown", () => {
  assert.equal(rowFor("Campaign name")?.value, "Shopify Development — Search");
  assert.equal(rowFor("Campaign type")?.value, "Search — responsive search ad");
  assert.equal(rowFor("Objective")?.value, "Leads");
});

test("the budget is formatted in the connected account's currency", () => {
  const row = rowFor("Daily budget");
  assert.ok(row);
  assert.ok(row.value.includes("500"));
  assert.ok(!row.value.includes("NaN"));
});

test("an unknown account currency shows a bare number and says why", () => {
  const row = rowFor("Daily budget", { currencyCode: null });
  assert.ok(row?.value.includes("500"));
  assert.ok(/currency is not known/.test(row?.note ?? ""));
});

test("the bidding strategy comes from the objective, not from a stored guess", () => {
  assert.equal(rowFor("Bidding", { objective: "leads" })?.value, "Maximise conversions");
  assert.equal(rowFor("Bidding", { objective: "sales" })?.value, "Maximise conversions");
  assert.equal(rowFor("Bidding", { objective: "website_traffic" })?.value, "Maximise clicks");
});

test("a geo target is named, and several are listed", () => {
  assert.equal(describeLocations(2356, []).absent, false);
  assert.ok(describeLocations(2356, []).value.length > 0);
  assert.ok(describeLocations(2356, [2840]).value.includes(","));
});

test("no geo target is shown as NOT SET rather than filled with a default", () => {
  const row = rowFor("Locations", { locationCode: null, additionalLocationCodes: [] });
  assert.equal(row?.absent, true);
  assert.equal(row?.value, "Not set");
  assert.ok(/never assumed/.test(row?.note ?? ""));
});

test("an unknown geo code still renders rather than blanking the row", () => {
  assert.ok(describeLocations(999_999, []).value.includes("999999"));
});

// ── what the campaign contains ──────────────────────────────────────────────

test("ad groups are listed with their keyword counts", () => {
  assert.equal(rowFor("Ad groups")?.value, "Shopify Development (12)");
});

test("an empty structure is marked absent, not shown as a value", () => {
  assert.equal(rowFor("Ad groups", { adGroups: [] })?.absent, true);
  assert.equal(rowFor("Keywords", { keywordCount: 0 })?.absent, true);
  assert.equal(rowFor("Ad copy", { headlineCount: 0 })?.absent, true);
});

test("ad copy shows real counts and whether it passes the local rules", () => {
  assert.equal(rowFor("Ad copy")?.value, "15 headlines · 4 descriptions");
  assert.ok(/AutoAds AI checks them locally/.test(rowFor("Ad copy")?.note ?? ""));
  assert.ok(/does not yet pass/i.test(rowFor("Ad copy", { copySendable: false })?.note ?? ""));
});

// ── a group-based campaign describes itself by group ────────────────────────

test("PER-AD-GROUP COPY REPLACES the legacy headline/description row when present", () => {
  const row = rowFor("Ad copy", {
    adGroupCopy: [
      { name: "Shopify Development", written: true },
      { name: "Shopify Migrations", written: false },
    ],
  });
  assert.equal(row?.value, "1 of 2 ad groups written");
  assert.equal(row?.absent, false);
  assert.match(row?.note ?? "", /every ad group needs its own/i);
  // Still exactly one "Ad copy" row — this REPLACES, it does not add a second.
  assert.equal(
    buildLaunchSummary(
      input({
        adGroupCopy: [{ name: "A", written: true }],
      }),
    ).filter((r) => r.label === "Ad copy").length,
    1,
  );
});

test("every group written is not marked absent, and carries no note", () => {
  const row = rowFor("Ad copy", {
    adGroupCopy: [
      { name: "A", written: true },
      { name: "B", written: true },
    ],
  });
  assert.equal(row?.value, "2 of 2 ad groups written");
  assert.equal(row?.absent, false);
  assert.equal(row?.note, undefined);
});

test("no group written yet is marked absent, same styling as the legacy zero case", () => {
  const row = rowFor("Ad copy", { adGroupCopy: [{ name: "A", written: false }] });
  assert.equal(row?.value, "0 of 1 ad groups written");
  assert.equal(row?.absent, true);
});

test("a group-based campaign with no ad groups yet says so rather than dividing by zero", () => {
  const row = rowFor("Ad copy", { adGroupCopy: [] });
  assert.equal(row?.value, "No ad groups yet");
  assert.equal(row?.absent, true);
});

test("ABSENT adGroupCopy keeps the legacy row byte-for-byte — every build made before it existed", () => {
  // No `adGroupCopy` in the input at all (the default `input()` helper), so
  // this is the exact assertion the pre-existing "ad copy shows real counts"
  // test above already makes — repeated here as the explicit regression this
  // change must not touch.
  assert.equal(rowFor("Ad copy")?.value, "15 headlines · 4 descriptions");
  assert.equal(rowFor("Ad copy", { adGroupCopy: undefined })?.value, "15 headlines · 4 descriptions");
});

test("a non-search campaign is not described with keywords or an RSA", () => {
  const labels = buildLaunchSummary(input({ campaignType: "shopping" })).map((r) => r.label);
  assert.ok(!labels.includes("Keywords"));
  assert.ok(!labels.includes("Ad copy"));
  assert.ok(labels.includes("Daily budget"));
});

// ── approval is never overstated ────────────────────────────────────────────

test("only APPROVED extensions are counted, and the rest are named as unsent", () => {
  const row = rowFor("Extensions");
  assert.ok(row?.value.startsWith("7 approved"));
  assert.ok(/3 more/.test(row?.note ?? ""));
  assert.ok(/never sent/.test(row?.note ?? ""));
});

test("no approved extensions reads as none approved, and is not an error", () => {
  const row = rowFor("Extensions", {
    approvedSitelinks: 0,
    approvedCallouts: 0,
    approvedSnippets: 0,
    unapprovedAssets: 0,
  });
  assert.equal(row?.value, "None approved");
  // A campaign without extensions is valid, so this must not be styled as missing.
  assert.notEqual(row?.absent, true);
});

test("an unreviewed policy status is not presented as a failure", () => {
  const row = rowFor("Policy review", { policyStatus: "unknown" });
  assert.equal(row?.value, "Not reviewed yet");
  assert.ok(/not the same as a review that failed/.test(row?.note ?? ""));
});

test("the paused fact is a row, not a footnote", () => {
  const row = rowFor("Created as");
  assert.equal(row?.value, "Paused");
  assert.ok(/Nothing spends/.test(row?.note ?? ""));
});

// ── the launch lifecycle ────────────────────────────────────────────────────

test("a stored campaign is the only thing that means LAUNCHED", () => {
  assert.equal(
    launchState({ hasCampaign: true, stage: "launch_pending", blockers: 0, awaitingWorker: true }),
    "launched",
  );
  assert.equal(
    launchState({ hasCampaign: false, stage: "launched", blockers: 0, awaitingWorker: false }),
    "launched",
  );
});

test("submitting is NOT launching — the worker has not finished", () => {
  assert.equal(
    launchState({ hasCampaign: false, stage: "copy_ready", blockers: 0, awaitingWorker: true }),
    "submitted",
  );
  assert.equal(
    launchState({ hasCampaign: false, stage: "launch_pending", blockers: 0, awaitingWorker: false }),
    "submitted",
  );
  assert.ok(/has not confirmed anything yet/.test(LAUNCH_STATE_VIEW.submitted.blurb));
});

test("a failed stage is reported as failed, with nothing created", () => {
  assert.equal(
    launchState({ hasCampaign: false, stage: "launch_failed", blockers: 0, awaitingWorker: false }),
    "failed",
  );
  assert.ok(/no campaign was created/.test(LAUNCH_STATE_VIEW.failed.blurb));
});

test("blockers outrank readiness", () => {
  assert.equal(
    launchState({ hasCampaign: false, stage: "copy_ready", blockers: 2, awaitingWorker: false }),
    "needs_attention",
  );
  assert.equal(
    launchState({ hasCampaign: false, stage: "copy_ready", blockers: 0, awaitingWorker: false }),
    "ready",
  );
});

test("READY never claims Google has accepted anything", () => {
  assert.ok(/Google has not seen the campaign yet/.test(LAUNCH_STATE_VIEW.ready.blurb));
});

test("every state has a label and a blurb", () => {
  for (const view of Object.values(LAUNCH_STATE_VIEW)) {
    assert.ok(view.label.length > 0);
    assert.ok(view.blurb.length > 20);
  }
});
