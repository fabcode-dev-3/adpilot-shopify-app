// Ported from ../adpilot-saas/components/campaigns/negatives-collapse.test.ts (Phase 7).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  NEGATIVES_COLLAPSE_THRESHOLD,
  collapsedNegativesSummary,
  negativesStartCollapsed,
} from "./negatives-collapse";

// ─────────────────────────────────────────────────────────────────────────────
// THE NEGATIVE LIST COLLAPSES. **The rule is pure; the wiring is a scan.**
//
// The panel is `.tsx` and the test runner cannot parse it, which is exactly why
// the rule lives in a `.ts` beside it — a rule written inside the component is
// a rule no test can reach.
// ─────────────────────────────────────────────────────────────────────────────

const PANEL = readFileSync("components/campaigns/NegativeKeywordsPanel.tsx", "utf8");

/** Comments say what the code must not do; only the code is scanned. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

// ── when it starts collapsed ────────────────────────────────────────────────

test("MORE THAN FIVE OPENS COLLAPSED; five or fewer stays open", () => {
  assert.equal(NEGATIVES_COLLAPSE_THRESHOLD, 5);
  for (const count of [0, 1, 4, 5]) {
    assert.equal(negativesStartCollapsed(count), false, `${count} should stay open`);
  }
  for (const count of [6, 7, 40, 200]) {
    assert.equal(negativesStartCollapsed(count), true, `${count} should collapse`);
  }
});

test("the threshold is the BOUNDARY, exactly — 5 open, 6 collapsed", () => {
  // Pinned on its own because an off-by-one here is invisible in the browser
  // until someone happens to have exactly six.
  assert.equal(negativesStartCollapsed(NEGATIVES_COLLAPSE_THRESHOLD), false);
  assert.equal(negativesStartCollapsed(NEGATIVES_COLLAPSE_THRESHOLD + 1), true);
});

// ── what it says while collapsed ────────────────────────────────────────────

test("THE SUMMARY REPORTS THE SPLIT, because the two levels are different criteria", () => {
  const summary = collapsedNegativesSummary(9, 3);
  assert.match(summary, /12 negative keywords/);
  assert.match(summary, /9 on the whole campaign/);
  assert.match(summary, /3 on one ad group only/);
});

test("a single-level list says so rather than printing a zero", () => {
  // "0 on one ad group only" is a measurement nobody needs; the useful sentence
  // is that they are all at one level.
  assert.equal(collapsedNegativesSummary(7, 0), "7 negative keywords, all on the whole campaign.");
  assert.equal(collapsedNegativesSummary(0, 7), "7 negative keywords, all on one ad group only.");
  for (const summary of [collapsedNegativesSummary(7, 0), collapsedNegativesSummary(0, 7)]) {
    assert.ok(!/\b0\b/.test(summary), summary);
  }
});

test("one keyword is singular", () => {
  assert.match(collapsedNegativesSummary(1, 0), /^1 negative keyword,/);
  assert.match(collapsedNegativesSummary(0, 1), /^1 negative keyword,/);
  assert.match(collapsedNegativesSummary(1, 1), /^2 negative keywords/);
});

test("the empty case never reads as a collapsed list hiding something", () => {
  assert.equal(collapsedNegativesSummary(0, 0), "No negative keywords yet.");
});

test("the summary is a COUNT, never the keywords themselves", () => {
  // Collapsed means collapsed: a summary that listed the terms would be the
  // long flat list again, one line shorter.
  const summary = collapsedNegativesSummary(9, 3);
  assert.ok(summary.length < 120, summary);
});

// ── the wiring ──────────────────────────────────────────────────────────────

test("THE PANEL COLLAPSES ONLY THE STORED LIST — the header and both buttons stay", () => {
  const panel = code(PANEL);

  // The control and its two actions live in `CardHeader`, which is rendered
  // unconditionally; only the stored list is behind `listOpen`.
  // Phase 7: `CardHeader title=` is `s-section heading=`, and the header row runs from the
  // section's opening tag to the `s-divider` that closes it (the whole row, not a fragment).
  assert.match(panel, /heading="Negative keywords"/);
  assert.match(panel, /Add with AI/);
  assert.match(panel, /Add manually/);
  const header = /<s-section heading="Negative keywords">[\s\S]*?<s-divider \/>/.exec(panel)?.[0] ?? "";
  assert.ok(header.length > 0, "the header row was not found");
  assert.ok(header.includes("Add with AI"), "the header scan is missing the actions");
  assert.ok(header.includes("Add manually"), "the header scan is missing the actions");
  assert.ok(!/listOpen/.test(header), "the header is hidden when the list collapses");

  // The running count is outside the collapsed region too.
  assert.match(panel, /On this campaign · \{negatives\.length\}/);
});

test("the initial state comes from the RULE, and is not re-derived on every render", () => {
  const panel = code(PANEL);
  assert.match(panel, /useState\(!negativesStartCollapsed\(negatives\.length\)\)/);
  // A `useEffect` syncing this to the prop is the bug the rule's header
  // describes: it would fold the list shut under a merchant who just added one.
  assert.ok(!/useEffect/.test(panel), "the panel re-imposes the collapsed state");
});

test("THE CONTROL IS A REAL BUTTON, and says which state it is in", () => {
  const panel = code(PANEL);
  // Phase 7: the control is a Polaris `s-button` (always a real button). Polaris buttons
  // have no `aria-expanded`/`aria-controls`, so the changing word carries the state.
  const toggle = /<s-button[\s\S]*?onClick=\{\(\) => setListOpen\(\(open\) => !open\)\}[\s\S]*?<\/s-button>/.exec(panel)?.[0] ?? "";
  assert.ok(toggle.length > 0, "the toggle button was not found");
  // A chevron alone is not a label — the word changes with the state.
  assert.match(toggle, /\{listOpen \? "Hide" : "Show"\}/);
  // Phase 7: lucide `ChevronIcon` → the Polaris chevron icon, flipping with the state.
  assert.match(toggle, /icon=\{listOpen \? "chevron-up" : "chevron-down"\}/);
});

test("EXPANDED RENDERS THE EXISTING CARDS UNCHANGED — same component, same handlers", () => {
  const panel = code(PANEL);
  // Both levels still render through `StoredGroup`, and edit and remove are
  // still the panel's own handlers. The collapse wraps them; it does not
  // reimplement them.
  assert.equal((panel.match(/<StoredGroup/g) ?? []).length, 2);
  assert.equal((panel.match(/onEdit=\{openEdit\}/g) ?? []).length, 2);
  assert.equal((panel.match(/onRemove=\{\(row\) => void remove\(row\)\}/g) ?? []).length, 2);
});

test("it is a COLLAPSE, not pagination and not another page", () => {
  const panel = code(PANEL);

  // Scanned as the SHAPES that would actually be pagination, not as words:
  // the first version of this test matched "cursor" and flagged the
  // `cursor-pointer` class that has been on a label here all along. A pattern
  // that fires on a CSS class is a rule that means nothing.
  assert.ok(!/\.slice\(/.test(panel), "the panel truncates the rows");
  assert.ok(!/\bpageSize\b|\bperPage\b|\bsetPage\b|\bpageIndex\b/.test(panel));
  // Expanded shows EVERY row: both lists are handed the full filtered arrays.
  assert.match(panel, /rows=\{campaignLevel\}/);
  assert.match(panel, /rows=\{adGroupLevel\}/);
  // And nothing about how the data is read or written moved.
  // Phase 7: no workspace in the URL (S3).
  assert.match(panel, /const base = `\/api\/pipelines\/\$\{pipelineId\}\/negatives`/);
});
