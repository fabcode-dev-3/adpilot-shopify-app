import type { PolicyStatus } from "../domain/vocabulary";
import type { GroundingIssue } from "../creative/grounding";
import {
  blockingIssues,
  failedRequiredChecks,
  toHistoryEntry,
  type PerformanceCheck,
  type PolicyHistoryEntry,
  type PolicyIssue,
  type PolicyReviewResult,
} from "./policy-checks";
import {
  RSA_TARGET_DESCRIPTIONS,
  RSA_TARGET_HEADLINES,
  type LineIssue,
} from "./draft";

// ─────────────────────────────────────────────────────────────────────────────
// CHOOSING WHICH GENERATION ATTEMPT TO KEEP, AND WHAT STATUS IT DESERVES.
// **PURE** — no I/O, no clock, no model call, so every rule here is unit-tested.
//
// Three defects this module exists to prevent, all of which the reference found
// in its own live data:
//
//   1. STATUS IGNORED THE PERFORMANCE CHECKS. It was `pass ? "passed" :
//      "manual_review"`, and `pass` only counts blocking policy issues. The
//      RETRY gate consulted the checks, so three attempts ran — and then the
//      save discarded that judgement and stored `passed` beside a failed
//      differentiation check.
//
//   2. THE TEXT AND THE VERDICT CAME FROM DIFFERENT ATTEMPTS. The payload was
//      taken from the best attempt while the policy fields came from the LAST
//      one. On a live pipeline those differed, so the stored verdict complained
//      about headlines it quoted verbatim while the saved headlines at those
//      indices were different strings entirely. `AttemptOutcome` pairs the two
//      and `verdictMismatches` asserts the pairing rather than trusting it.
//
//   3. THE SCORE IGNORED THE CHECKS TOO, so an attempt failing every required
//      check scored zero and beat an attempt that passed them with one clamped
//      line.
//
// ── WHY AN EARLIER ATTEMPT MAY OUTRANK A LATER ONE ──
//
// Regeneration is not monotonic. The retry prompt names the defects to fix, and
// a model routinely fixes them while introducing new ones. With a fixed budget
// and no way to ask for "attempt 2 again", keeping the last attempt would
// knowingly ship the worse draft.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One attempt's complete result: the text it produced AND the verdict on
 * exactly that text. These two travel together and are never split apart —
 * that pairing is the whole point of the type.
 */
export interface AttemptOutcome {
  /** 1-based, matching this attempt's history entry. */
  attempt: number;
  headlines: string[];
  descriptions: string[];
  lineIssues: LineIssue[];
  /** Deterministic grounding findings against THIS text. */
  groundingIssues: GroundingIssue[];
  /** Count shortfalls, as sentences for the retry prompt. */
  shortfall: string[];
  /** The review OF this text — not of any other attempt's. */
  review: PolicyReviewResult;
}

/**
 * A check whose failure is a question of TRUTH rather than of craft.
 *
 * A rewrite fixes weak differentiation. It does not fix a claim that is not
 * true, which needs a human to judge the claim — so this maps to
 * `manual_review` while the other required checks map to `needs_revision`.
 */
const CONTENT_TRUTH_CHECKS = new Set<string>(["groundedness"]);

/** A set is savable when both fields reached the target count. */
export function isSavable(outcome: AttemptOutcome): boolean {
  return (
    outcome.headlines.length === RSA_TARGET_HEADLINES &&
    outcome.descriptions.length === RSA_TARGET_DESCRIPTIONS
  );
}

/**
 * Total defects on an attempt.
 *
 * Failed REQUIRED checks count exactly like blocking policy issues. Non-required
 * checks deliberately do not: they never force a retry, so letting them decide
 * which attempt wins would apply a stricter rule at selection than at generation.
 */
export function defectCount(outcome: AttemptOutcome): number {
  return (
    outcome.lineIssues.length +
    outcome.groundingIssues.length +
    outcome.shortfall.length +
    blockingIssues(outcome.review).length +
    failedRequiredChecks(outcome.review).length
  );
}

/**
 * The attempt to keep.
 *
 * A savable set always beats an unsavable one (a 14-headline set cannot ship at
 * all); then fewer defects; then, on an exact tie, the EARLIER attempt — so two
 * equal attempts do not make the stored copy depend on iteration order.
 */
export function pickBetterOutcome(
  current: AttemptOutcome | null,
  candidate: AttemptOutcome,
): AttemptOutcome {
  if (!current) return candidate;

  const currentSavable = isSavable(current);
  const candidateSavable = isSavable(candidate);
  if (currentSavable !== candidateSavable) return candidateSavable ? candidate : current;

  return defectCount(candidate) < defectCount(current) ? candidate : current;
}

/** Fold over a whole run — equivalent to reducing with `pickBetterOutcome`. */
export function selectOutcome(outcomes: readonly AttemptOutcome[]): AttemptOutcome | null {
  return outcomes.reduce<AttemptOutcome | null>(
    (best, candidate) => pickBetterOutcome(best, candidate),
    null,
  );
}

/**
 * Forces the reviewer's `groundedness` check to agree with the DETERMINISTIC
 * finding, which is authoritative.
 *
 * The bug this prevents, observed live: a run saved a description beginning
 * "Handcrafted…" for a printed product. The deterministic checker caught it and
 * stored the correct issue. The reviewer, grading the same text, returned
 * `groundedness: passed` with the note "'Handcrafted' is not used". Nothing
 * validated a free-text NOTE, so the card rendered "Groundedness PASS —
 * 'Handcrafted' is not used" directly above a description beginning
 * "Handcrafted".
 *
 * Prose cannot be checked against a payload in general. What CAN be enforced is
 * that two verdicts on the same text do not contradict each other. The note is
 * REPLACED rather than appended to — leaving the model's sentence in place would
 * preserve the false statement this exists to correct.
 *
 * The reverse is NOT enforced: the reviewer may fail the check for something the
 * deterministic rules do not cover, and that verdict stands.
 */
export function reconcileGroundednessCheck(
  review: PolicyReviewResult,
  groundingIssues: readonly GroundingIssue[],
): PolicyReviewResult {
  if (groundingIssues.length === 0) return review;

  const phrases = [...new Set(groundingIssues.map((issue) => issue.phrase))];
  const note =
    `Unsupported claim(s) found by the deterministic grounding check: ` +
    `${phrases.map((p) => `"${p}"`).join(", ")}. ` +
    groundingIssues
      .map((issue) => `${issue.field} asserts "${issue.phrase}" (${issue.kind}) with no support in this business's own text.`)
      .join(" ");

  const present = review.performanceChecks.some((check) => check.check === "groundedness");

  return {
    ...review,
    performanceChecks: present
      ? review.performanceChecks.map((check) =>
          check.check === "groundedness" ? { ...check, passed: false, note } : check,
        )
      : // A malformed response can omit the key entirely; adding it is better
        // than letting a real finding go unrepresented in the stored checklist.
        [...review.performanceChecks, { check: "groundedness", passed: false, note }],
  };
}

export interface PolicyStatusInput {
  review: PolicyReviewResult;
  /** Deterministic findings that survived the whole retry budget. */
  groundingIssueCount: number;
}

/**
 * The single implementation of "what status does this verdict deserve".
 *
 *   `manual_review`  — a content-TRUTH problem: a blocking policy issue, a
 *                      surviving deterministic finding, or a failed groundedness
 *                      check. A human has to judge the claim.
 *   `needs_revision` — policy-clean, but a required craft check failed after the
 *                      full budget. A rewrite fixes it.
 *   `passed`         — clean on both.
 *
 * `pending` and `unknown` are never returned: they describe a document nothing
 * has looked at, which is not an outcome of looking.
 */
export function derivePolicyStatus(input: PolicyStatusInput): Exclude<PolicyStatus, "pending" | "unknown"> {
  const failedRequired = failedRequiredChecks(input.review);
  const truthFailed = failedRequired.some((check) => CONTENT_TRUTH_CHECKS.has(check.check));

  if (blockingIssues(input.review).length > 0 || input.groundingIssueCount > 0 || truthFailed) {
    return "manual_review";
  }
  if (failedRequired.length > 0) return "needs_revision";
  return "passed";
}

export interface PersistedPolicy {
  policyStatus: Exclude<PolicyStatus, "pending" | "unknown">;
  policyIssues: PolicyIssue[];
  policySummary: string;
  policyQualityRating: string;
  policyQualityReasoning: string;
  policyPerformanceChecks: PerformanceCheck[];
}

/**
 * Every persisted policy field, from the ONE attempt whose text is being saved.
 *
 * Taking the fields from anywhere else is defect 2 in the header. A caller
 * passes an `AttemptOutcome`, so there is no way to hand this the payload of one
 * attempt and the verdict of another.
 */
export function buildPersistedPolicy(outcome: AttemptOutcome): PersistedPolicy {
  const review = reconcileGroundednessCheck(outcome.review, outcome.groundingIssues);
  return {
    policyStatus: derivePolicyStatus({
      review,
      groundingIssueCount: outcome.groundingIssues.length,
    }),
    policyIssues: review.issues,
    policySummary: review.summary,
    policyQualityRating: review.qualityRating,
    policyQualityReasoning: review.qualityReasoning,
    policyPerformanceChecks: review.performanceChecks,
  };
}

export interface VerdictMismatch {
  field: string;
  index: number;
  verdictText: string;
  savedText: string;
}

/**
 * Where a stored issue quotes text the stored copy does not hold.
 *
 * The reviewer fills each issue's `text` from the array it was handed, so every
 * issue MUST quote the payload stored beside it. A mismatch means the two came
 * from different attempts and the document would be self-contradictory — the
 * caller refuses to write it rather than trusting the invariant.
 */
export function verdictMismatches(
  payload: { headlines: readonly string[]; descriptions: readonly string[] },
  issues: readonly PolicyIssue[],
): VerdictMismatch[] {
  const out: VerdictMismatch[] = [];
  for (const issue of issues) {
    // A set-level finding points at no line and cannot mismatch one.
    if (issue.index < 0 || !issue.text) continue;
    const list = issue.field === "headline" ? payload.headlines : payload.descriptions;
    const saved = list[issue.index] ?? "";
    if (saved !== issue.text) {
      out.push({ field: issue.field, index: issue.index, verdictText: issue.text, savedText: saved });
    }
  }
  return out;
}

export { toHistoryEntry, type PolicyHistoryEntry };
