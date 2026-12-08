import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { adGroupPlanPayload } from "./ad-group-payload";
import { planAdGroups } from "./ad-group-plan";

// ─────────────────────────────────────────────────────────────────────────────
// THE KEYWORDS STEP SAVES THE PLAN IT SHOWED. **PURE.**
//
// The blocker this closes: `PUT /ad-groups` was implemented and tested and
// NOTHING CALLED IT, so no real campaign ever had a `PipelineAdGroup` row and
// the per-ad-group Ad Copy screen could only be reached by seeding the
// database. The transform below is the whole client-side addition — the
// grouping itself still happens once, on the server, in `planAdGroups`.
// ─────────────────────────────────────────────────────────────────────────────

const WORKSPACE = readFileSync("components/campaigns/keywords/KeywordsWorkspace.tsx", "utf8");

/** Comments say what the code must not do; only the code is scanned. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

// ── the transform ───────────────────────────────────────────────────────────

const PROPOSAL = [
  {
    name: "Shopify Development",
    finalUrl: "https://example.com/development",
    keywords: [{ _id: "k1" }, { _id: "k2" }],
  },
  { name: "Shopify Migrations", finalUrl: null, keywords: [{ _id: "k3" }] },
];

test("THE SAVED GROUPS MATCH THE ANALYSIS PLAN, in its own order", () => {
  const payload = adGroupPlanPayload(PROPOSAL);

  assert.deepEqual(payload.groups, [
    { name: "Shopify Development", finalUrl: "https://example.com/development" },
    { name: "Shopify Migrations", finalUrl: null },
  ]);
});

test("EVERY KEYWORD KEEPS ITS GROUP", () => {
  const payload = adGroupPlanPayload(PROPOSAL);

  assert.deepEqual(payload.assignments, [
    { keywordId: "k1", groupName: "Shopify Development" },
    { keywordId: "k2", groupName: "Shopify Development" },
    { keywordId: "k3", groupName: "Shopify Migrations" },
  ]);
  // Nothing is invented and nothing is dropped.
  assert.equal(
    payload.assignments.length,
    PROPOSAL.reduce((n, g) => n + g.keywords.length, 0),
  );
});

test("ORDER IS CARRIED, NEVER RE-SORTED — the route numbers positions from it", () => {
  const reversed = [PROPOSAL[1], PROPOSAL[0]];
  assert.deepEqual(
    adGroupPlanPayload(reversed).groups.map((g) => g.name),
    ["Shopify Migrations", "Shopify Development"],
  );
});

test("a group with no keywords is dropped rather than saved as an instant blocker", () => {
  const payload = adGroupPlanPayload([...PROPOSAL, { name: "Empty", keywords: [] }]);
  assert.deepEqual(payload.groups.map((g) => g.name), [
    "Shopify Development",
    "Shopify Migrations",
  ]);
});

test("an empty proposal produces an empty payload, which the caller must NOT save", () => {
  // `replaceAdGroupPlan` treats an empty list as "clear the plan", which would
  // delete groups — and their ad copy — that a previous run stored.
  assert.deepEqual(adGroupPlanPayload([]).groups, []);
  assert.match(code(WORKSPACE), /if \(payload\.groups\.length === 0\) return true;/);
});

test("names are trimmed consistently in both halves, so an assignment always resolves", () => {
  const payload = adGroupPlanPayload([{ name: "  Padded  ", keywords: [{ _id: "k1" }] }]);
  assert.equal(payload.groups[0].name, "Padded");
  assert.equal(payload.assignments[0].groupName, "Padded");
});

// ── it is the SERVER'S grouping, reshaped ───────────────────────────────────

test("the payload round-trips `planAdGroups`' own output unchanged", () => {
  // Proof that the transform is a reshape rather than a second grouping: feed
  // it the real planner's result and every group and keyword comes through.
  const plan = planAdGroups([
    { _id: "k1", text: "shopify development agency", matchType: "exact", verdict: "include", enabled: true, priorityScore: 80, adGroupName: "Shopify Development", landingPageUrl: null },
    { _id: "k2", text: "hire shopify developer", matchType: "exact", verdict: "include", enabled: true, priorityScore: 70, adGroupName: "Shopify Development", landingPageUrl: null },
    { _id: "k3", text: "magento to shopify migration", matchType: "exact", verdict: "include", enabled: true, priorityScore: 60, adGroupName: "Shopify Migrations", landingPageUrl: null },
  ]);

  const payload = adGroupPlanPayload(
    plan.groups.map((group) => ({
      name: group.name,
      finalUrl: group.finalUrl,
      keywords: group.keywords.map((keyword) => ({ _id: keyword._id })),
    })),
  );

  assert.deepEqual(payload.groups.map((g) => g.name), plan.groups.map((g) => g.name));
  assert.equal(
    payload.assignments.length,
    plan.groups.reduce((n, g) => n + g.keywords.length, 0),
  );
});

// ── the wiring ──────────────────────────────────────────────────────────────

test("CONTINUE SAVES THE PLAN THROUGH THE EXISTING ROUTE, then navigates", () => {
  const source = code(WORKSPACE);
  assert.match(source, /fetch\(`\$\{base\}\/ad-groups`, \{ cache: "no-store" \}\)/);
  assert.match(source, /fetch\(`\$\{base\}\/ad-groups`, \{\s*method: "PUT"/);
  assert.match(source, /adGroupPlanPayload\(/);
  // Save first, navigate second, and only on success.
  assert.match(source, /if \(!\(await saveAdGroupPlan\(\)\)\) return;\s*router\.push\(/);
});

test("A FAILED SAVE DOES NOT ADVANCE, and shows the server's own sentence", () => {
  const source = code(WORKSPACE);
  // Both failure paths report through the existing `readError` + `setError`.
  assert.match(source, /setError\(await readError\(read, "The ad groups could not be read back\."\)\)/);
  assert.match(source, /setError\(await readError\(saved, "The ad groups could not be saved\."\)\)/);
  // …and each returns false, which is what stops the navigation.
  const saver = /async function saveAdGroupPlan\(\)[\s\S]*?\n  \}/.exec(source)?.[0] ?? "";
  assert.equal((saver.match(/return false;/g) ?? []).length, 2);
  assert.ok(!/router\.push/.test(saver), "the saver must not navigate");
});

test("THE CLIENT ADDS NO SECOND GROUPING RULE", () => {
  const source = code(WORKSPACE);
  assert.ok(!source.includes("groupKeywordsForLaunch"), "the client is grouping keywords itself");
  assert.ok(!source.includes("planAdGroups"), "the client is planning ad groups itself");
});

test("it goes through the guarded route, never near a repository or a model", () => {
  const source = code(WORKSPACE);
  assert.ok(!source.includes("replaceAdGroupPlan"));
  assert.ok(!source.includes("setKeywordAdGroups"));
  assert.ok(!source.includes("db/repo"));
});

test("the Continue gate is UNCHANGED — the same predicate still decides", () => {
  const source = code(WORKSPACE);
  assert.match(source, /const continueBlocker = continueBlockedReason\(\{/);
  // `manualSaving` joined the condition: a manual paste still being saved must not be
  // continued past. The predicate itself is still the only thing deciding readiness.
  assert.match(source, /disabled=\{continueBlocker !== null \|\| busy !== "idle" \|\| manualSaving\}/);
});

test("ANALYSIS IS UNTOUCHED — it does not save the plan", () => {
  // The grouping buckets ENABLED keywords, so it depends on the ticks. Saving
  // at analysis time would store a plan the merchant then changes by unticking
  // a row, and the ad copy step would be written against the wrong structure.
  const analyze = /async function analyze\(\)[\s\S]*?\r?\n  \}\r?\n/.exec(code(WORKSPACE))?.[0] ?? "";
  assert.ok(analyze.length > 0, "the analyze function was not found");
  assert.ok(!analyze.includes("saveAdGroupPlan"), "analysis is saving the plan");
  assert.ok(!analyze.includes("ad-groups"), "analysis is calling the ad-groups route");
});
