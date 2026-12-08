import { test } from "node:test";
import assert from "node:assert/strict";

import {
  AD_GROUP_PRIORITIES,
  UNGROUPED,
  selectedAdGroupCount,
  summarizeAdGroups,
} from "./ad-group-summary";
import type { GroupedKeyword } from "./ad-group-summary";

// ─────────────────────────────────────────────────────────────────────────────
// THE CARDS COME FROM THE CLASSIFICATION AND FROM NOWHERE ELSE.
//
// No fixed group count, no invented grouping rule, no merging: a group exists
// because the classifier named it. These tests pin that, and the three counts a
// merchant reads off each card.
// ─────────────────────────────────────────────────────────────────────────────

let seq = 0;
function kw(over: Partial<GroupedKeyword> = {}): GroupedKeyword {
  seq += 1;
  return {
    _id: `k${seq}`,
    enabled: false,
    verdict: "include",
    priorityLabel: "high",
    adGroupName: "Shopify Development",
    ...over,
  };
}

// ── the number of groups is whatever the classifier produced ────────────────

test("the group count is DYNAMIC — it is the number of names the classifier used", () => {
  const one = summarizeAdGroups([kw({ adGroupName: "A" }), kw({ adGroupName: "A" })]);
  assert.equal(one.length, 1);

  const seven = summarizeAdGroups(
    ["A", "B", "C", "D", "E", "F", "G"].map((name) => kw({ adGroupName: name })),
  );
  assert.equal(seven.length, 7);
  assert.deepEqual(
    seven.map((g) => g.name),
    ["A", "B", "C", "D", "E", "F", "G"],
  );
});

test("no groups at all when nothing was grouped — not a fabricated card", () => {
  assert.deepEqual(summarizeAdGroups([kw({ adGroupName: null })]), []);
  assert.deepEqual(summarizeAdGroups([]), []);
});

test("ungrouped keywords are left out rather than gathered into a pseudo-group", () => {
  const groups = summarizeAdGroups([
    kw({ adGroupName: "Real Group" }),
    kw({ adGroupName: UNGROUPED }),
    kw({ adGroupName: null }),
    kw({ adGroupName: "   " }),
  ]);

  assert.equal(groups.length, 1);
  assert.equal(groups[0].name, "Real Group");
  assert.equal(groups[0].keywords.length, 1);
});

test("groups keep first-seen order, so a verdict change does not reshuffle the cards", () => {
  const groups = summarizeAdGroups([
    kw({ adGroupName: "Zebra" }),
    kw({ adGroupName: "Alpha" }),
    kw({ adGroupName: "Zebra" }),
  ]);
  assert.deepEqual(
    groups.map((g) => g.name),
    ["Zebra", "Alpha"],
  );
});

test("the name is the classifier's own, verbatim", () => {
  const groups = summarizeAdGroups([kw({ adGroupName: "Madhubani Canvas Art" })]);
  assert.equal(groups[0].name, "Madhubani Canvas Art");
});

// ── the three counts ────────────────────────────────────────────────────────

test("included / review / excluded are three different decisions", () => {
  const [group] = summarizeAdGroups([
    kw({ enabled: true, verdict: "include" }),
    kw({ enabled: true, verdict: "review" }),
    kw({ enabled: false, verdict: "include" }),
    kw({ enabled: false, verdict: "review" }),
    kw({ enabled: false, verdict: "exclude" }),
    kw({ enabled: false, verdict: "exclude" }),
  ]);

  // "Included" means IN THE CAMPAIGN, which is `enabled` — a ticked reserve
  // keyword counts, and an unticked INCLUDE verdict does not.
  assert.equal(group.included, 2);
  assert.equal(group.review, 2);
  assert.equal(group.excluded, 2);
  assert.equal(group.keywords.length, 6);
});

test("an excluded keyword is never counted as review, whatever its enabled flag", () => {
  const [group] = summarizeAdGroups([kw({ enabled: false, verdict: "exclude" })]);
  assert.equal(group.review, 0);
  assert.equal(group.excluded, 1);
  assert.equal(group.included, 0);
});

test("an unclassified keyword counts as review — it is addable, not refused", () => {
  const [group] = summarizeAdGroups([kw({ enabled: false, verdict: null })]);
  assert.equal(group.review, 1);
  assert.equal(group.excluded, 0);
});

// ── selection ───────────────────────────────────────────────────────────────

test("a group is selected when ANY of its keywords is in the campaign", () => {
  const [off] = summarizeAdGroups([kw({ enabled: false }), kw({ enabled: false })]);
  assert.equal(off.selected, false);

  const [on] = summarizeAdGroups([kw({ enabled: false }), kw({ enabled: true })]);
  assert.equal(on.selected, true);
});

test("the header tally counts selected GROUPS, not keywords", () => {
  const groups = summarizeAdGroups([
    kw({ adGroupName: "A", enabled: true }),
    kw({ adGroupName: "A", enabled: true }),
    kw({ adGroupName: "B", enabled: false }),
    kw({ adGroupName: "C", enabled: true }),
  ]);
  assert.equal(groups.length, 3);
  assert.equal(selectedAdGroupCount(groups), 2);
});

// ── what a group tick acts on ───────────────────────────────────────────────

test("a group tick acts on everything EXCEPT the excluded", () => {
  const rows = [
    kw({ _id: "inc", verdict: "include" }),
    kw({ _id: "rev", verdict: "review" }),
    kw({ _id: "unc", verdict: null }),
    kw({ _id: "exc", verdict: "exclude" }),
  ];
  const [group] = summarizeAdGroups(rows);

  // The reference learned this the hard way: filtering to INCLUDE left every
  // reserve keyword looking untouched after the server had ticked it.
  assert.deepEqual(group.toggleableIds, ["inc", "rev", "unc"]);
});

test("the toggleable set and the review count use the SAME predicate", () => {
  const rows = [
    kw({ enabled: true, verdict: "include" }),
    kw({ enabled: false, verdict: "review" }),
    kw({ enabled: false, verdict: null }),
    kw({ enabled: false, verdict: "exclude" }),
  ];
  const [group] = summarizeAdGroups(rows);

  // review = toggleable that are not yet enabled, so the card's number and the
  // rows the tick moves cannot disagree.
  assert.equal(group.toggleableIds.length, group.included + group.review);
});

test("a group of nothing but exclusions cannot be ticked", () => {
  const [group] = summarizeAdGroups([kw({ verdict: "exclude" }), kw({ verdict: "exclude" })]);
  assert.deepEqual(group.toggleableIds, []);
  assert.equal(group.selected, false);
});

// ── priority badges ─────────────────────────────────────────────────────────

test("priority counts are over the classifier's INCLUDE verdicts", () => {
  const [group] = summarizeAdGroups([
    kw({ verdict: "include", priorityLabel: "critical" }),
    kw({ verdict: "include", priorityLabel: "critical" }),
    kw({ verdict: "include", priorityLabel: "high" }),
    kw({ verdict: "include", priorityLabel: "medium" }),
    // Not INCLUDE: these describe what the analysis judged worth buying.
    kw({ verdict: "review", priorityLabel: "critical" }),
    kw({ verdict: "exclude", priorityLabel: "high" }),
    kw({ verdict: "include", priorityLabel: null }),
  ]);

  assert.deepEqual(group.priorityCounts, { critical: 2, high: 1, medium: 1, low: 0 });
});

test("every priority the vocabulary has a badge for is counted", () => {
  const [group] = summarizeAdGroups(
    AD_GROUP_PRIORITIES.map((p) => kw({ verdict: "include", priorityLabel: p })),
  );
  for (const p of AD_GROUP_PRIORITIES) {
    assert.equal(group.priorityCounts[p], 1, `${p} must be counted`);
  }
});

// ── isolation ───────────────────────────────────────────────────────────────

test("only the rows handed in form the groups — nothing is read from anywhere else", () => {
  // The caller scopes rows to one workspace and one pipeline; this function is
  // pure over what it is given, so it cannot reach another tenant's keywords.
  const groups = summarizeAdGroups([kw({ adGroupName: "Only Mine" })]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].keywords.length, 1);
});
