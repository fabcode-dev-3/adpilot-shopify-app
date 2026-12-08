import { test } from "node:test";
import assert from "node:assert/strict";

import { planAdGroups, MAX_AD_GROUPS_PER_LAUNCH, FALLBACK_AD_GROUP } from "./ad-group-plan";

// ─────────────────────────────────────────────────────────────────────────────
// THE GROUPING COMES FROM THE ANALYSIS, AND FROM NOWHERE ELSE.
//
// The classifier assigns an `ad_group` to every keyword in the same call that
// assigns its verdict and score, and later batches are handed the names the
// earlier ones used so one taxonomy covers the whole run. `planAdGroups` folds
// those names into groups on the SERVER.
//
// These tests pin that the structure a merchant approves is the structure the
// launch builds from — the two read the same field, and nothing regroups in the
// browser.
// ─────────────────────────────────────────────────────────────────────────────

function kw(over: Partial<Parameters<typeof planAdGroups>[0][number]> & { _id: string }) {
  return {
    text: over._id,
    matchType: "exact" as const,
    verdict: "include" as const,
    enabled: true,
    priorityScore: 50,
    adGroupName: null,
    landingPageUrl: null,
    ...over,
  };
}

test("groups come from the classifier's OWN ad group names", () => {
  const plan = planAdGroups([
    kw({ _id: "a", adGroupName: "Running Shoes" }),
    kw({ _id: "b", adGroupName: "Running Shoes" }),
    kw({ _id: "c", adGroupName: "Trail Runners" }),
  ]);
  assert.deepEqual(plan.groups.map((g) => g.name).sort(), ["Running Shoes", "Trail Runners"]);
  assert.equal(plan.groups.find((g) => g.name === "Running Shoes")?.keywords.length, 2);
});

test("ONLY ENABLED keywords form a group", () => {
  // A reserved keyword keeps its name so ticking it later drops it into the
  // right place, but it must not make a group exist — an ad group holding
  // nothing that will launch is one Google accepts and which then serves no ads.
  const plan = planAdGroups([
    kw({ _id: "a", adGroupName: "Live" }),
    kw({ _id: "b", adGroupName: "Reserved Only", enabled: false }),
  ]);
  assert.deepEqual(plan.groups.map((g) => g.name), ["Live"]);
  assert.equal(plan.ungrouped.length, 1);
});

test("a keyword the classifier left ungrouped still lands somewhere nameable", () => {
  // Dropping it would silently shrink the launch set the merchant approved.
  const plan = planAdGroups([kw({ _id: "a", adGroupName: null })]);
  assert.equal(plan.groups.length, 1);
  assert.equal(plan.groups[0].name, FALLBACK_AD_GROUP);
});

test("too many groups is REFUSED with a reason, not silently truncated", () => {
  const many = Array.from({ length: MAX_AD_GROUPS_PER_LAUNCH + 3 }, (_, i) =>
    kw({ _id: `k${i}`, adGroupName: `Group ${i}` }),
  );
  const plan = planAdGroups(many);
  assert.ok(plan.refusals.some((r) => r.kind === "too_many_groups"));
  // Every group is still returned — the merchant merges them, the app does not
  // choose which ones to discard.
  assert.equal(plan.groups.length, MAX_AD_GROUPS_PER_LAUNCH + 3);
});

test("a group's landing page is one member's URL, never a vote or a default", () => {
  // Picking the most common of several would silently send a group somewhere a
  // minority of its keywords named.
  const plan = planAdGroups([
    kw({ _id: "a", adGroupName: "Shoes", landingPageUrl: null }),
    kw({ _id: "b", adGroupName: "Shoes", landingPageUrl: "https://example.com/shoes" }),
  ]);
  assert.equal(plan.groups[0].finalUrl, "https://example.com/shoes");
});

test("a group with no resolved page keeps NULL rather than inheriting the campaign's", () => {
  // Null is what lets the review screen say which groups actually got a page of
  // their own. Defaulting it here would hide that.
  const plan = planAdGroups([kw({ _id: "a", adGroupName: "Shoes" })]);
  assert.equal(plan.groups[0].finalUrl, null);
});

test("the grouped set and the launchable set are the SAME keywords", () => {
  // The structure the merchant approves must be the structure that launches.
  const rows = [
    kw({ _id: "a", adGroupName: "One" }),
    kw({ _id: "b", adGroupName: "Two" }),
    kw({ _id: "c", adGroupName: "Two", enabled: false }),
  ];
  const plan = planAdGroups(rows);
  const grouped = plan.groups.flatMap((g) => g.keywords.map((k) => k._id)).sort();
  const launchable = rows.filter((r) => r.enabled).map((r) => r._id).sort();
  assert.deepEqual(grouped, launchable);
});

test("positions are stable and start at zero, so a re-render cannot reshuffle groups", () => {
  const plan = planAdGroups([
    kw({ _id: "a", adGroupName: "Alpha" }),
    kw({ _id: "b", adGroupName: "Beta" }),
  ]);
  assert.deepEqual(plan.groups.map((g) => g.position), [0, 1]);
});
