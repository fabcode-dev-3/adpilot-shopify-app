import { test } from "node:test";
import assert from "node:assert/strict";

import {
  metaObjectiveMapping,
  metaObjectiveAvailability,
  metaObjectiveOptions,
  metaObjectivePrerequisite,
  metaObjectiveSelectable,
  defaultMetaObjective,
} from "./objectives";

// ─────────────────────────────────────────────────────────────────────────────
// THE META OBJECTIVE GATE.
//
// Two properties are load-bearing and everything else here supports them:
//
//   1. THE REFUSAL BLAMES US, NOT THE MERCHANT'S ACCOUNT. Sales and Leads are
//      refused because THIS codebase has no pixel and no lead form — not
//      because anything is wrong with their Meta account. Saying otherwise
//      would be a finding we have not earned, which is the same rule as "a
//      failed read is never a finding" applied to our own gaps.
//   2. NOTHING THAT NEEDS A `promoted_object` IS EVER SENDABLE. Sending
//      OUTCOME_SALES with no promoted object is worse than refusing: Meta
//      accepts it and the ad set then optimises against nothing while spending.
// ─────────────────────────────────────────────────────────────────────────────

test("website_traffic maps to OUTCOME_TRAFFIC + LINK_CLICKS and needs no promoted object", () => {
  const mapping = metaObjectiveMapping("website_traffic");
  assert.equal(mapping.objective, "OUTCOME_TRAFFIC");
  // LINK_CLICKS, not LANDING_PAGE_VIEWS: the latter needs a pixel-confirmed
  // page load, which quietly reintroduces the dependency this gate exists for.
  assert.equal(mapping.optimizationGoal, "LINK_CLICKS");
  assert.equal(mapping.billingEvent, "IMPRESSIONS");
  assert.equal(mapping.requiresPromotedObject, false);
});

test("leads and sales both declare they need a promoted object", () => {
  assert.equal(metaObjectiveMapping("leads").requiresPromotedObject, true);
  assert.equal(metaObjectiveMapping("sales").requiresPromotedObject, true);
  assert.equal(metaObjectiveMapping("leads").objective, "OUTCOME_LEADS");
  assert.equal(metaObjectiveMapping("sales").objective, "OUTCOME_SALES");
});

test("EVERY OBJECTIVE NEEDING A PROMOTED OBJECT IS REFUSED — no exceptions", () => {
  // The property, rather than the two cases: an objective added later that
  // needs a promoted object is refused by default rather than by remembering.
  for (const objective of ["website_traffic", "leads", "sales"] as const) {
    const mapping = metaObjectiveMapping(objective);
    const verdict = metaObjectiveAvailability(objective);
    assert.equal(
      verdict.available,
      !mapping.requiresPromotedObject,
      `${objective}: availability must be the inverse of needing a promoted object`,
    );
  }
});

test("THE REFUSAL SAYS IT IS OUR LIMITATION, NOT THE MERCHANT'S ACCOUNT — for Leads", () => {
  // Sales is no longer our limitation: a Pixel can be selected, so its refusal
  // names that step instead (tested below). Leads still has no lead-form path.
  for (const objective of ["leads"] as const) {
    const verdict = metaObjectiveAvailability(objective);
    assert.equal(verdict.available, false);
    assert.ok(verdict.reason);
    assert.match(
      verdict.reason,
      /limitation here, not a problem with your Meta account/,
      `${objective} must not blame the merchant's account`,
    );
  }
});

test("every refusal names what DOES work — website traffic, and Google", () => {
  // The single most useful sentence in a refusal: the merchant is not stuck.
  // The Google side's availability tests assert the same property, and two of
  // five reasons there were missing it until a test said so.
  for (const objective of ["leads", "sales"] as const) {
    const reason = metaObjectiveAvailability(objective).reason ?? "";
    assert.match(reason, /Website traffic/i, `${objective} must name the objective that works`);
    assert.match(reason, /Google .* unaffected/i, `${objective} must say Google is unaffected`);
  }
});

test("the two refusals name DIFFERENT missing infrastructure", () => {
  // A generic "not supported" would hide that one needs a pixel and the other
  // needs a lead form — which are different things to go and build.
  const sales = metaObjectiveAvailability("sales").reason ?? "";
  const leads = metaObjectiveAvailability("leads").reason ?? "";
  assert.match(sales, /Pixel/);
  assert.match(leads, /lead form/i);
  assert.notEqual(sales, leads);
});

test("an available objective carries NO reason — the invariant both sides share", () => {
  const verdict = metaObjectiveAvailability("website_traffic");
  assert.equal(verdict.available, true);
  assert.equal(verdict.reason, null);
});

test("the picker offers all three, each with its SELECTION verdict and launch prerequisite", () => {
  const options = metaObjectiveOptions();
  assert.equal(options.length, 3);
  assert.deepEqual(
    options.map((o) => o.objective),
    ["website_traffic", "sales", "leads"],
  );
  for (const option of options) {
    assert.ok(option.label.length > 0, "every option is labelled");
    // The UI renders what the function returned and never re-decides the rule.
    assert.deepEqual(option.availability, metaObjectiveSelectable(option.objective));
    assert.equal(option.prerequisite, metaObjectivePrerequisite(option.objective));
  }
});

test("TRAFFIC AND SALES ARE SELECTABLE; LEADS IS NOT", () => {
  assert.equal(metaObjectiveSelectable("website_traffic").available, true);
  assert.equal(metaObjectiveSelectable("sales").available, true);
  const leads = metaObjectiveSelectable("leads");
  assert.equal(leads.available, false);
  assert.match(leads.reason ?? "", /lead form/i);
});

test("SALES IS SELECTABLE BUT ITS LAUNCH STAYS GATED ON A PIXEL — never faked available", () => {
  // Selection opened up; the launch gate did not move (D47).
  assert.equal(metaObjectiveAvailability("sales").available, false);
  const prerequisite = metaObjectivePrerequisite("sales") ?? "";
  assert.match(prerequisite, /Meta Pixel/);
  assert.match(prerequisite, /launch/i);
  assert.doesNotMatch(prerequisite, /not available/i);
  // Traffic needs nothing; Leads is refused outright, so it has no prerequisite.
  assert.equal(metaObjectivePrerequisite("website_traffic"), null);
  assert.equal(metaObjectivePrerequisite("leads"), null);
});

test("THE MAPPING SENT TO META IS UNCHANGED for Traffic and Sales", () => {
  assert.deepEqual(
    [metaObjectiveMapping("website_traffic").objective, metaObjectiveMapping("website_traffic").optimizationGoal],
    ["OUTCOME_TRAFFIC", "LINK_CLICKS"],
  );
  assert.deepEqual(
    [metaObjectiveMapping("sales").objective, metaObjectiveMapping("sales").optimizationGoal],
    ["OUTCOME_SALES", "OFFSITE_CONVERSIONS"],
  );
});

test("THE DEFAULT IS NEVER AN OBJECTIVE THE MERCHANT WOULD THEN BE REFUSED", () => {
  const objective = defaultMetaObjective();
  assert.equal(metaObjectiveAvailability(objective).available, true);
});

test("billing is per impression for every objective, so no branch can pick another", () => {
  for (const objective of ["website_traffic", "leads", "sales"] as const) {
    assert.equal(metaObjectiveMapping(objective).billingEvent, "IMPRESSIONS");
  }
});
