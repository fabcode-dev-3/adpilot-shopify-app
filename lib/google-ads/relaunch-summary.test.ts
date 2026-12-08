import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildApprovalSummary,
  needsApproval,
  relaunchState,
  RELAUNCH_STATE_VIEW,
  type ApprovalCounts,
} from "./relaunch-summary";
import { relaunchCampaignName, relaunchBudgetName, defaultCampaignName } from "./campaign-plan";

function counts(partial: Partial<ApprovalCounts> = {}): ApprovalCounts {
  return {
    headlineCount: 15,
    descriptionCount: 4,
    copySendable: true,
    sitelinksApproved: 4,
    sitelinksTotal: 4,
    calloutsApproved: 4,
    calloutsTotal: 4,
    snippetsApproved: 3,
    snippetsTotal: 3,
    policyStatus: "passed",
    ...partial,
  };
}

function row(input: ApprovalCounts, label: string) {
  const found = buildApprovalSummary(input).find((entry) => entry.label === label);
  assert.ok(found, `no row labelled ${label}`);
  return found;
}

// ── the counts are REAL, and both halves are shown ──────────────────────────

test("a fully approved build reports the counts a merchant can check", () => {
  assert.equal(row(counts(), "Headlines").value, "15/15 headlines");
  assert.equal(row(counts(), "Descriptions").value, "4/4 descriptions");
  assert.equal(row(counts(), "Sitelinks").value, "4 sitelinks approved");
  assert.equal(row(counts(), "Structured snippets").value, "3 structured snippets approved");
});

test("UNAPPROVED ASSETS ARE COUNTED SEPARATELY AND SAID TO BE DROPPED", () => {
  // The failure this exists to prevent: reading "3 sitelinks" and never
  // learning the other two were left out of the campaign entirely.
  const found = row(counts({ sitelinksApproved: 3, sitelinksTotal: 5 }), "Sitelinks");
  assert.equal(found.value, "3 of 5 sitelinks approved");
  assert.equal(found.tone, "needs_approval");
  assert.match(found.note, /NOT sent/);
});

test("a single approved asset reads as one, not as a plural", () => {
  assert.equal(row(counts({ sitelinksApproved: 1, sitelinksTotal: 1 }), "Sitelinks").value, "1 sitelink approved");
});

test("no assets of a kind is `absent` and says they are optional — never an error", () => {
  const found = row(counts({ sitelinksApproved: 0, sitelinksTotal: 0 }), "Sitelinks");
  assert.equal(found.tone, "absent");
  assert.match(found.note, /optional/);
});

test("copy that does not pass Google's rules is flagged, and empty copy is absent", () => {
  assert.equal(row(counts({ copySendable: false }), "Headlines").tone, "needs_approval");
  assert.equal(row(counts({ headlineCount: 0 }), "Headlines").tone, "absent");
});

// ── the policy review never becomes a gate ──────────────────────────────────

test("an UNREVIEWED policy status is not reported as a problem", () => {
  // "A failed read is never a finding", applied to our own check: nobody has
  // looked at this copy, which is not the same as something being wrong with it.
  const found = row(counts({ policyStatus: "unknown" }), "Policy review");
  assert.equal(found.tone, "ok");
  assert.match(found.note, /blocks nothing/);
});

test("a policy status needing revision is surfaced but still does not block", () => {
  const found = row(counts({ policyStatus: "needs_revision" }), "Policy review");
  assert.equal(found.tone, "needs_approval");
  assert.match(found.note, /does not block/);
});

// ── needsApproval drives a label, and only from approvable things ───────────

test("needsApproval is true when any asset kind has something unapproved", () => {
  assert.equal(needsApproval(counts()), false);
  assert.equal(needsApproval(counts({ sitelinksApproved: 3, sitelinksTotal: 5 })), true);
  assert.equal(needsApproval(counts({ calloutsApproved: 0, calloutsTotal: 2 })), true);
  assert.equal(needsApproval(counts({ snippetsApproved: 2, snippetsTotal: 3 })), true);
});

test("neither unsendable copy nor a policy verdict makes it claim an APPROVAL is missing", () => {
  // Both are real problems and neither is an approval — labelling them as one
  // would send a merchant looking for a tick that does not exist.
  assert.equal(needsApproval(counts({ copySendable: false })), false);
  assert.equal(needsApproval(counts({ policyStatus: "needs_revision" })), false);
});

// ── the state, and the one thing that may offer a relaunch ──────────────────

const base = {
  verifiedDeleted: false,
  statusConfirmedAt: "2026-09-15T10:00:00.000Z",
  awaitingWorker: false,
  replaced: false,
  lastErrorCode: null as string | null,
};

test("ONLY A VERIFIED DELETION READS AS `deleted`", () => {
  assert.equal(relaunchState({ ...base, verifiedDeleted: true }), "deleted");
  assert.equal(relaunchState(base), "live");
});

test("a campaign never confirmed with Google is `unverified`, never `deleted`", () => {
  // The expensive mistake in the other direction: offering a relaunch for a
  // campaign nobody has asked Google about creates a second live campaign.
  assert.equal(relaunchState({ ...base, statusConfirmedAt: null }), "unverified");
});

test("an in-flight submission outranks everything else on screen", () => {
  assert.equal(
    relaunchState({ ...base, verifiedDeleted: true, awaitingWorker: true }),
    "relaunching",
  );
});

test("`relaunched` is reached only by the recorded id having CHANGED", () => {
  assert.equal(
    relaunchState({ ...base, verifiedDeleted: true, awaitingWorker: true, replaced: true }),
    "relaunched",
  );
});

test("a previous failure shows as failed rather than silently as live", () => {
  assert.equal(relaunchState({ ...base, lastErrorCode: "plan_invalid" }), "failed");
});

test("every state has wording, and the deleted one states removal is permanent", () => {
  for (const view of Object.values(RELAUNCH_STATE_VIEW)) {
    assert.ok(view.label.length > 0);
    assert.ok(view.blurb.length > 0);
  }
  assert.match(RELAUNCH_STATE_VIEW.deleted.blurb, /cannot be restored/);
  assert.match(RELAUNCH_STATE_VIEW.live.blurb, /two campaigns/);
});

// ── the names, which are what stop Google refusing the relaunch ─────────────

test("A RELAUNCH DOES NOT REUSE THE DELETED CAMPAIGN'S NAME", () => {
  // Google keeps a REMOVED campaign's name reserved, so sending the same one
  // again is rejected as a duplicate — a relaunch that fails for a reason that
  // has nothing to do with the merchant's campaign.
  const first = defaultCampaignName("pipe-1", "Shopify");
  const second = relaunchCampaignName("pipe-1", "Shopify", 1);
  assert.notEqual(first, second);
  assert.equal(second, "Shopify [pipeline pipe-1] (relaunch 1)");
});

test("the name is DETERMINISTIC per attempt, so a retry adopts rather than duplicates", () => {
  assert.equal(
    relaunchCampaignName("pipe-1", "Shopify", 2),
    relaunchCampaignName("pipe-1", "Shopify", 2),
  );
  assert.notEqual(
    relaunchCampaignName("pipe-1", "Shopify", 2),
    relaunchCampaignName("pipe-1", "Shopify", 3),
  );
});

test("a long label cannot push the unique part off the 255-character limit", () => {
  const label = "x".repeat(400);
  const one = relaunchCampaignName("pipe-1", label, 1);
  const two = relaunchCampaignName("pipe-1", label, 2);
  assert.ok(one.length <= 255);
  assert.ok(two.length <= 255);
  // Truncating BEFORE appending is what keeps these apart; truncating after
  // would make every attempt the same string and collide at Google.
  assert.notEqual(one, two);
  assert.ok(one.endsWith("(relaunch 1)"));
});

test("the budget name is suffixed too — budget names collide on an account as well", () => {
  assert.equal(relaunchBudgetName("pipe-1", 1), "Budget [pipeline pipe-1] (relaunch 1)");
  assert.ok(relaunchBudgetName("pipe-1", 1).length <= 255);
});
