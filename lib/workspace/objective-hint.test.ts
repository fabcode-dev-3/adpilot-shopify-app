import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { objectiveHint, DEFAULT_OBJECTIVE } from "./objective-hint";
import { CAMPAIGN_OBJECTIVE_VALUES } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// THE OBJECTIVE SUGGESTION, AND THE LINE IT MUST NOT CROSS.
//
// §1: `businessKind` "is a hint for onboarding copy and ad-copy vocabulary — it
// NEVER gates a feature", and "a `businessKind`-based branch in business logic
// is a bug". Preselecting a dropdown row is the permitted use; removing,
// disabling or refusing an objective because of it would be the bug.
//
// So the tests come in two halves: what it SUGGESTS, and — the half that
// actually matters — that suggesting is all it can do.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

// ── what it suggests ────────────────────────────────────────────────────────

test("A SERVICES BUSINESS IS RECOMMENDED LEADS", () => {
  const hint = objectiveHint("services");
  assert.equal(hint.objective, "leads");
  assert.equal(hint.recommended, true);
  assert.ok(hint.reason);
});

test("the reason is in the DERIVED voice and names what it read", () => {
  // "Two voices, never mixed": ✨ derived says what it came from. A suggestion
  // that just asserted "Leads is best for you" would be an assumption wearing
  // evidence.
  const hint = objectiveHint("services");
  assert.match(hint.reason ?? "", /service-based/);
  // And it says the choice is still the merchant's, because it is.
  assert.match(hint.reason ?? "", /every objective is available/i);
});

test("AN ECOMMERCE BUSINESS GETS THE NEUTRAL DEFAULT, NOT A SALES SUGGESTION", () => {
  // Sales is the obvious parallel and it is the wrong thing to suggest blind:
  // it bids for conversions, so it needs tracking a freshly connected account
  // may not have, and a merchant who takes the suggestion gets a campaign
  // optimising against nothing. Website traffic works on any account.
  const hint = objectiveHint("ecommerce");
  assert.equal(hint.objective, DEFAULT_OBJECTIVE);
  assert.equal(hint.recommended, false);
  assert.equal(hint.reason, null);
});

test("`unknown` RECOMMENDS NOTHING — there is nothing to recommend from", () => {
  // Nothing was measured. A guess presented as a recommendation is the derived
  // voice used for an assumption.
  for (const value of ["unknown", null, undefined, "", "something else"]) {
    const hint = objectiveHint(value);
    assert.equal(hint.objective, DEFAULT_OBJECTIVE, String(value));
    assert.equal(hint.recommended, false, String(value));
    assert.equal(hint.reason, null, String(value));
  }
});

test("every objective it can suggest is a real one", () => {
  for (const value of ["services", "ecommerce", "unknown", null]) {
    assert.ok(
      (CAMPAIGN_OBJECTIVE_VALUES as readonly string[]).includes(objectiveHint(value).objective),
      String(value),
    );
  }
});

// ── the line it must not cross ──────────────────────────────────────────────

test("IT CANNOT REMOVE OR DISABLE AN OBJECTIVE — it returns one, and a sentence", () => {
  // The structural guarantee. There is no list here to filter, no availability
  // to set and no refusal to return, so the worst this module can do wrong is
  // open a dropdown on the wrong row.
  const hint = objectiveHint("services");
  assert.deepEqual(Object.keys(hint).sort(), ["objective", "reason", "recommended"]);

  // CODE SHAPES, not words. The first version of this scan matched the
  // module's own SENTENCE — "every objective is available" — which is the
  // trap this project has now recorded five times: a scanner matching the
  // text it exists to protect. Comments are stripped; a string literal is
  // not, and cannot be, because the sentence is the module's output.
  const hintModule = source("lib/workspace/objective-hint.ts");
  assert.doesNotMatch(hintModule, /available:/, "it must not set an availability");
  assert.doesNotMatch(hintModule, /disabled/, "it must not disable anything");
  assert.doesNotMatch(hintModule, /\.filter\(/, "it has no list of objectives to filter");
  assert.doesNotMatch(hintModule, /CAMPAIGN_OBJECTIVE_VALUES/, "it never enumerates them");
});

test("THE WIZARD CANNOT SEE `businessKind` AT ALL", () => {
  // The hint is resolved on the server and the component is handed an objective
  // and a sentence. A component that cannot read the field cannot branch on it,
  // however much it later grows — which is §1 made mechanical rather than
  // reviewed.
  assert.doesNotMatch(source("components/campaigns/CreateCampaignWizard.tsx"), /businessKind/);
});

test("the recommendation is a LABEL beside the option, never a `disabled`", () => {
  const wizard = source("components/campaigns/CreateCampaignWizard.tsx");
  assert.match(wizard, /recommended/);
  // `disabled` on an option comes from the PLATFORM's availability and nothing
  // else — if the hint ever reached it, an objective would vanish for a whole
  // class of business.
  assert.match(wizard, /disabled=\{!option\.availability\.available\}/);
  assert.doesNotMatch(wizard, /disabled=\{[^}]*objectiveHint/);
});

test("the objective is plain state after the first render — nothing re-applies it", () => {
  // A suggestion that reasserted itself would overwrite the merchant's own
  // choice on the next re-render, which reads as a dropdown that will not stay
  // put.
  const wizard = source("components/campaigns/CreateCampaignWizard.tsx");
  assert.match(wizard, /useState\(objectiveHint\.objective\)/);
  assert.doesNotMatch(wizard, /setObjective\(objectiveHint/);
});

test("nothing that DECIDES anything reads the hint", () => {
  // The launch path, the plan builder and the availability gate all choose and
  // validate objectives. None may consult a suggestion.
  for (const rel of [
    "lib/google-ads/objectives.ts",
    "lib/google-ads/campaign-plan.ts",
    "lib/google-ads/launch.ts",
    "lib/google-ads/launch-readiness.ts",
  ]) {
    assert.doesNotMatch(source(rel), /objectiveHint/, `${rel} must not read the suggestion`);
  }
});
