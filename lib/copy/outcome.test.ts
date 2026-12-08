import { test } from "node:test";
import assert from "node:assert/strict";

import {
  pickBetterOutcome,
  selectOutcome,
  defectCount,
  isSavable,
  derivePolicyStatus,
  buildPersistedPolicy,
  verdictMismatches,
  reconcileGroundednessCheck,
  type AttemptOutcome,
} from "./outcome";
import {
  hasUnresolvedFindings,
  buildRegenerationFeedback,
  isRequiredPerformanceCheck,
  performanceCheckKeys,
  type PolicyReviewResult,
} from "./policy-checks";
import { RSA_TARGET_HEADLINES, RSA_TARGET_DESCRIPTIONS } from "./draft";

function review(partial: Partial<PolicyReviewResult> = {}): PolicyReviewResult {
  return {
    pass: true,
    summary: "Clean.",
    issues: [],
    qualityRating: "strong",
    qualityReasoning: "Reads well.",
    performanceChecks: performanceCheckKeys().map((check) => ({
      check,
      passed: true,
      note: "Fine.",
    })),
    ...partial,
  };
}

function failing(key: string): PolicyReviewResult {
  return review({
    performanceChecks: performanceCheckKeys().map((check) => ({
      check,
      passed: check !== key,
      note: check === key ? "Failed." : "Fine.",
    })),
  });
}

function outcome(partial: Partial<AttemptOutcome> = {}): AttemptOutcome {
  return {
    attempt: 1,
    headlines: Array.from({ length: RSA_TARGET_HEADLINES }, (_, i) => `Headline ${i + 1}`),
    descriptions: Array.from({ length: RSA_TARGET_DESCRIPTIONS }, (_, i) => `Description ${i + 1}`),
    lineIssues: [],
    groundingIssues: [],
    shortfall: [],
    review: review(),
    ...partial,
  };
}

// ── savability ──────────────────────────────────────────────────────────────

test("a set is savable only at exactly 15 headlines and 4 descriptions", () => {
  assert.equal(isSavable(outcome()), true);
  assert.equal(isSavable(outcome({ headlines: ["one"] })), false);
  assert.equal(isSavable(outcome({ descriptions: [] })), false);
});

// ── selection ───────────────────────────────────────────────────────────────

test("a savable set always beats an unsavable one, whatever its defects", () => {
  const short = outcome({ attempt: 2, headlines: ["one"] });
  const complete = outcome({ attempt: 1, lineIssues: [], groundingIssues: [], review: failing("differentiation") });
  assert.equal(pickBetterOutcome(short, complete), complete);
  assert.equal(pickBetterOutcome(complete, short), complete);
});

test("a later attempt does NOT win just for being later — regeneration is not monotonic", () => {
  const good = outcome({ attempt: 2 });
  const worse = outcome({ attempt: 3, review: review({ pass: false, issues: [
    { field: "headline", index: 0, text: "Headline 1", reason: "Unsupported claim.", severity: "block" },
  ] }) });
  assert.equal(selectOutcome([outcome({ attempt: 1, review: failing("message_match") }), good, worse]), good);
});

test("an exact tie keeps the earlier attempt, so selection is deterministic", () => {
  const first = outcome({ attempt: 1 });
  const second = outcome({ attempt: 2 });
  assert.equal(pickBetterOutcome(first, second), first);
});

test("a failed required check counts as a defect; an advisory one does not", () => {
  assert.equal(defectCount(outcome({ review: failing("differentiation") })), 1);
  assert.equal(defectCount(outcome({ review: failing("cta_clarity") })), 0);
  assert.equal(defectCount(outcome({ review: failing("readability") })), 0);
});

// ── the advisory carve-out ──────────────────────────────────────────────────

test("cta_clarity runs and is reported, but never gates", () => {
  assert.ok(performanceCheckKeys().includes("cta_clarity"));
  assert.equal(isRequiredPerformanceCheck("cta_clarity"), false);
  assert.equal(hasUnresolvedFindings(failing("cta_clarity")), false);
});

test("an unknown check key read back out of storage is simply not required", () => {
  assert.equal(isRequiredPerformanceCheck("some_old_key"), false);
});

// ── status derivation ───────────────────────────────────────────────────────

test("a blocking policy issue is manual_review", () => {
  const status = derivePolicyStatus({
    review: review({ pass: false, issues: [
      { field: "headline", index: 0, text: "Best Prices Guaranteed", reason: "Unsubstantiated.", severity: "block" },
    ] }),
    groundingIssueCount: 0,
  });
  assert.equal(status, "manual_review");
});

test("a surviving deterministic grounding finding is manual_review", () => {
  assert.equal(derivePolicyStatus({ review: review(), groundingIssueCount: 1 }), "manual_review");
});

test("a failed groundedness check is a truth problem, not a craft one", () => {
  assert.equal(derivePolicyStatus({ review: failing("groundedness"), groundingIssueCount: 0 }), "manual_review");
});

test("a failed craft check is needs_revision — a rewrite fixes it", () => {
  assert.equal(derivePolicyStatus({ review: failing("differentiation"), groundingIssueCount: 0 }), "needs_revision");
});

test("clean on both is passed", () => {
  assert.equal(derivePolicyStatus({ review: review(), groundingIssueCount: 0 }), "passed");
});

test("a warn-severity issue alone does not block", () => {
  const status = derivePolicyStatus({
    review: review({ issues: [
      { field: "headline", index: 0, text: "Headline 1", reason: "Slightly vague.", severity: "warn" },
    ] }),
    groundingIssueCount: 0,
  });
  assert.equal(status, "passed");
});

// ── the reconciliation ──────────────────────────────────────────────────────

test("a deterministic finding overrides a reviewer that passed groundedness", () => {
  const reconciled = reconcileGroundednessCheck(review(), [
    { kind: "unsupported_specific", phrase: "Handcrafted", field: "description", message: "No support." },
  ]);
  const check = reconciled.performanceChecks.find((c) => c.check === "groundedness");
  assert.equal(check?.passed, false);
  // The model's false sentence is REPLACED, never kept alongside the correction.
  assert.ok(check?.note.includes("Handcrafted"));
  assert.ok(!check?.note.includes("Fine."));
});

test("a reviewer failure stands even when the word list found nothing", () => {
  const reconciled = reconcileGroundednessCheck(failing("groundedness"), []);
  assert.equal(reconciled.performanceChecks.find((c) => c.check === "groundedness")?.passed, false);
});

test("a missing groundedness key is added rather than letting a finding vanish", () => {
  const reconciled = reconcileGroundednessCheck(review({ performanceChecks: [] }), [
    { kind: "prohibited_claim", phrase: "guaranteed", field: "headline", message: "No." },
  ]);
  assert.equal(reconciled.performanceChecks.length, 1);
  assert.equal(reconciled.performanceChecks[0].passed, false);
});

// ── persistence comes from ONE attempt ──────────────────────────────────────

test("every persisted policy field comes from the attempt being saved", () => {
  const persisted = buildPersistedPolicy(
    outcome({ review: review({ summary: "Attempt three summary.", qualityRating: "moderate" }) }),
  );
  assert.equal(persisted.policySummary, "Attempt three summary.");
  assert.equal(persisted.policyQualityRating, "moderate");
  assert.equal(persisted.policyStatus, "passed");
});

test("persisted status reflects a deterministic finding on the saved text", () => {
  const persisted = buildPersistedPolicy(
    outcome({
      groundingIssues: [
        { kind: "unsupported_specific", phrase: "₹1879", field: "headline", message: "No fact." },
      ],
    }),
  );
  assert.equal(persisted.policyStatus, "manual_review");
});

// ── the self-contradiction guard ────────────────────────────────────────────

test("an issue quoting text the saved copy does not hold is a mismatch", () => {
  const mismatches = verdictMismatches(
    { headlines: ["Turn Blank Walls Into Focal"], descriptions: [] },
    [{ field: "headline", index: 0, text: "Textured Oil Brings Walls", reason: "Truncated.", severity: "block" }],
  );
  assert.equal(mismatches.length, 1);
  assert.equal(mismatches[0].savedText, "Turn Blank Walls Into Focal");
});

test("an issue quoting the saved text exactly is no mismatch", () => {
  const mismatches = verdictMismatches(
    { headlines: ["Turn Blank Walls Into Focal"], descriptions: [] },
    [{ field: "headline", index: 0, text: "Turn Blank Walls Into Focal", reason: "x", severity: "warn" }],
  );
  assert.deepEqual(mismatches, []);
});

test("a set-level finding points at no line and cannot mismatch one", () => {
  assert.deepEqual(
    verdictMismatches({ headlines: [], descriptions: [] }, [
      { field: "headline", index: -1, text: "", reason: "Reviewer failed.", severity: "block" },
    ]),
    [],
  );
});

// ── retry feedback ──────────────────────────────────────────────────────────

test("feedback separates must-fix from nice-to-fix", () => {
  const feedback = buildRegenerationFeedback(failing("differentiation"));
  assert.ok(/REQUIRED FIXES/.test(feedback));
  assert.ok(/differentiation/.test(feedback));
});

test("a clean review produces no feedback at all", () => {
  assert.equal(buildRegenerationFeedback(review()), "");
});
