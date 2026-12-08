import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// ─────────────────────────────────────────────────────────────────────────────
// "REVIEW AND LAUNCH", TRIMMED TO MATCH THE PER-AD-GROUP ARCHITECTURE.
//
// A `.tsx` source scan, the technique this project uses everywhere a UI
// property matters and no test runner can parse the component. What this
// modal must be now: a summary of the campaign and its problems, not a second
// editor — the merchant closes it and uses the builder screen that fixes
// whatever it names.
//
// `RelaunchReviewModal` reuses `FindingGroups` and MUST NOT be affected by
// this — the tests below pin that its two call sites are untouched, alongside
// the ones proving the launch modal's own call site dropped the navigation.
// ─────────────────────────────────────────────────────────────────────────────

const MODAL = readFileSync("components/campaigns/LaunchReviewModal.tsx", "utf8");
const RELAUNCH_MODAL = readFileSync("components/campaigns/RelaunchReviewModal.tsx", "utf8");
const READINESS = readFileSync("lib/google-ads/launch-readiness.ts", "utf8");

/** Comments say what the code must not do; only the code is scanned. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

// ── what stays ───────────────────────────────────────────────────────────────

test("the status badge and the blocking/warning/note counts are still shown", () => {
  const modal = code(MODAL);
  // Phase 7: the SaaS <Badge> is the Polaris <s-badge> (same tone map, same label).
  assert.match(modal, /<s-badge tone=\{TONE\[state\]\}>\{view\.label\}<\/s-badge>/);
  assert.match(modal, /\{summary\.blockers\} blocking · \{summary\.warnings\} warnings · \{summary\.notes\} notes/);
});

test("the short intro sentence is still shown", () => {
  assert.match(code(MODAL), /\{view\.blurb\}/);
});

test("the 'what will be created' configuration table is still shown, and it is the compact one", () => {
  const modal = code(MODAL);
  assert.match(modal, /What will be created/);
  assert.match(modal, /\{configuration\.map/);
  // Compact: a label/value dl, not a second form with inputs.
  assert.ok(!/<TextInput|<Select\b|<Field\b/.test(modal), "the configuration section grew editable fields");
  // Phase 7: the same guard for the Polaris input elements.
  assert.ok(!/<s-text-field|<s-select\b|<s-number-field/.test(modal), "the configuration section grew editable fields");
});

test("blocking findings are still summarized as a card list", () => {
  const modal = code(MODAL);
  assert.match(modal, /Needs attention before launch/);
  assert.match(modal, /<FindingGroups\s/);
  assert.match(modal, /findings=\{blockers\}/);
});

// ── what was removed ────────────────────────────────────────────────────────

test("THE 'WORTH KNOWING BEFORE YOU LAUNCH' SECTION IS GONE", () => {
  const modal = code(MODAL);
  assert.ok(!modal.includes("Worth knowing before you launch"));
  // And its data — the catch-all non-blocking list — is gone with it, not
  // merely hidden behind a flag.
  assert.ok(!/const rest = findings\.filter/.test(modal));
  // EXACTLY TWO FINDING LISTS, and each is named: what blocks, and policy.
  // Counted by their `findings=` source rather than by tag count, so adding a
  // third list of something else fails here rather than passing quietly.
  const sources = modal.match(/findings=\{(\w+)\}/g) ?? [];
  assert.deepEqual(sources, ["findings={blockers}", "findings={policyFindings}"]);
});

test("POLICY IS NOT LISTED TWICE — the blockers list excludes it", () => {
  assert.match(code(MODAL), /f\.severity === "blocker" && f\.area !== "policy"/);
});

test("THE LAUNCH MODAL'S FINDING CARDS CARRY NO FIX-IT NAVIGATION", () => {
  const modal = code(MODAL);
  const call = /<FindingGroups[\s\S]*?\/>/.exec(modal)?.[0] ?? "";
  assert.ok(call.length > 0, "the FindingGroups call was not found");
  assert.match(call, /showFix=\{false\}/);
});

// ── RelaunchReviewModal is UNTOUCHED by this ────────────────────────────────

test("RelaunchReviewModal's two FindingGroups calls keep their fix-it navigation, unchanged", () => {
  const modal = code(RELAUNCH_MODAL);
  const calls = modal.match(/<FindingGroups[\s\S]*?\/>/g) ?? [];
  assert.equal(calls.length, 2, "expected exactly the two known call sites");
  for (const call of calls) {
    assert.ok(!/showFix=\{false\}/.test(call), "a relaunch call site lost its navigation");
  }
});

// ── the default preserves every OTHER caller, so this was additive ─────────

test("showFix DEFAULTS TO TRUE, so a caller that does not pass it is unchanged", () => {
  assert.match(code(MODAL), /showFix = true/);
});

// ── the policy gate ─────────────────────────────────────────────────────────

test("LAUNCH IS DISABLED WHILE ANY GROUP'S POLICY REVIEW IS UNRESOLVED", () => {
  const modal = code(MODAL);
  // `state === "ready"` already requires zero blockers, and an unresolved
  // verdict is now one — so the server holds the gate. This restates it, and
  // the restatement can only ever agree: it never enables anything.
  assert.match(modal, /const policyBlocking = policyFindings\.some\(\(f\) => f\.severity === "blocker"\)/);
  assert.match(modal, /!launching && !loading && !policyBlocking/);
  assert.match(modal, /disabled=\{!canLaunch\}/);
});

test("A BLOCKED LAUNCH SAYS 'Changes required before launch', and names the groups", () => {
  const modal = code(MODAL);
  assert.match(modal, /Changes required before launch/);
  // The heading only claims that when something actually blocks.
  assert.match(modal, /policyBlocking\s*\?\s*"Changes required before launch"/);
  // Which ad groups comes from the findings themselves — `checkPolicy` writes
  // `Ad group "<name>": …` into every gated message, so the list names them
  // without this modal parsing anything out of a sentence.
  assert.match(modal, /findings=\{policyFindings\}/);
  assert.match(code(READINESS), /const who = label \? `Ad group "\$\{label\}": ` : "";/);
});

test("the disabled button explains itself rather than sitting dead", () => {
  assert.match(code(MODAL), /policyBlocking && !launching\s*\n?\s*\?\s*"Every ad group's copy has to pass/);
});

test("A CLEARED CAMPAIGN IS LAUNCHABLE — no policy finding, nothing added to the gate", () => {
  // The other half of the gate. `reviewLaunch` adds no `area: "policy"`
  // finding for a current+passed group (pinned in group-readiness.test.ts),
  // so `policyFindings` is empty, `policyBlocking` is false, and `canLaunch`
  // falls back to exactly the conditions it had before this rule existed.
  const modal = code(MODAL);
  assert.match(modal, /const policyFindings = findings\.filter\(\(f\) => f\.area === "policy"\)/);
  assert.match(modal, /\(state === "ready" \|\| stalled\)/);
});
