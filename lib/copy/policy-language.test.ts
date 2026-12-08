import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { PERFORMANCE_CHECK_KEYS } from "./policy-checks";
import { describeCheck, describeIssueAction, describeIssueTarget } from "./policy-language";

// ─────────────────────────────────────────────────────────────────────────────
// THE REVIEW READS AS ENGLISH. **PURE.**
//
// A presentation layer over the existing verdict: it must cover every key the
// reviewer can emit, add nothing to the vocabulary, and degrade rather than
// break on a key it has never seen.
// ─────────────────────────────────────────────────────────────────────────────

test("EVERY CHECK THE REVIEWER CAN EMIT HAS PLAIN WORDS — none falls through", () => {
  for (const key of PERFORMANCE_CHECK_KEYS) {
    const { label, fix } = describeCheck(key);
    // The de-underscored key IS the fallback, so a key with no entry would
    // come back as itself. That is the thing this test exists to catch.
    assert.notEqual(label, key.replace(/_/g, " "), key);
    assert.ok(label.length > 0, key);
    assert.ok(fix && fix.length > 0, `${key} has no "what to change"`);
  }
});

test("THE TECHNICAL NAMES NEVER REACH A LABEL", () => {
  const labels = PERFORMANCE_CHECK_KEYS.map((key) => describeCheck(key).label.toLowerCase());
  for (const jargon of ["groundedness", "message match", "cta", "urgency integrity", "_"]) {
    assert.ok(!labels.some((label) => label.includes(jargon)), jargon);
  }
});

test("an UNKNOWN key degrades to the old wording rather than blanking or throwing", () => {
  // A check added to the reviewer before this map is a key this map has never
  // seen, and it arrives from Mongo typed `string`.
  assert.deepEqual(describeCheck("some_new_check"), { label: "some new check", fix: null });
  assert.deepEqual(describeCheck(""), { label: "", fix: null });
});

test("a BLOCKING issue says it stops the launch; a warning says it does not", () => {
  assert.match(describeIssueAction("block"), /cannot launch/i);
  assert.match(describeIssueAction("warn"), /will not stop/i);
  // An unrecognised severity is treated as the softer one rather than
  // claiming a launch is blocked when nothing said so.
  assert.equal(describeIssueAction("whatever"), describeIssueAction("warn"));
});

test("a flagged line is named by its position, and a set-level finding is not", () => {
  assert.equal(describeIssueTarget("headline", 0), "Headline 1");
  assert.equal(describeIssueTarget("description", 3), "Description 4");
  // index -1 is about the SET. Naming a line there points at copy that is fine.
  assert.equal(describeIssueTarget("headline", -1), "This ad as a whole");
});

test("IT IS PRESENTATION ONLY — it adds no check and no severity of its own", () => {
  // Comments stripped first, and matched on SHAPES rather than words: the
  // first version of this scan flagged the `severity: string` parameter of
  // `describeIssueAction` and the word "blocking" in its own prose. A pattern
  // that fires on a type annotation is a rule that means nothing.
  const source = readFileSync("lib/copy/policy-language.ts", "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

  // No detection, no gating, no network, no storage.
  assert.ok(!/\bfetch\(/.test(source));
  assert.ok(!/process\.env/.test(source));
  assert.ok(!/from "\.\.\/db\//.test(source));
  // It never CONSTRUCTS a verdict or a finding — it only describes one.
  assert.ok(!/severity:\s*["']/.test(source), "it is assigning a severity");
  assert.ok(!/\bseverity ===/.test(source.replace(/severity === "block"/g, "")));
  // And it declares no check list of its own: every key it names must already
  // exist in `policy-checks.ts`, which the coverage test above proves.
  assert.ok(!/PERFORMANCE_CHECK_KEYS\s*=/.test(source));
});
