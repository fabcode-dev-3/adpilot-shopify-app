// ─────────────────────────────────────────────────────────────────────────────
// THE POLICY-VERDICT VOCABULARY. **PURE.**
//
// Separate from `policy-review.ts` — which reaches the network — for the same
// reason `grounding.ts` is separate from `copy-generation.ts`: the status
// derivation, its unit tests and the client component that RENDERS a verdict all
// need these names, and none of them may drag an HTTP call into their bundle.
//
// The reference learned this the expensive way: its policy card carried a
// hand-maintained copy of the required-check list with a comment explaining why
// it could not import the real one. Two lists, one of which was wrong.
// ─────────────────────────────────────────────────────────────────────────────

export interface PolicyIssue {
  field: "headline" | "description";
  /** Position in the field's array. `-1` when the finding is about the set. */
  index: number;
  /** The text as it was reviewed — filled from the array, never from the model. */
  text: string;
  reason: string;
  severity: "block" | "warn";
}

/**
 * A heuristic read on the copy's persuasiveness — clarity, differentiation, CTA
 * strength, diversity.
 *
 * EXPLICITLY NOT a prediction of click-through or conversion rate. Those depend
 * on targeting, bids, market and timing, none of which the text can determine,
 * and presenting a text judgement as a performance forecast would be a number
 * with unearned authority.
 */
export type PolicyQualityRating = "strong" | "moderate" | "weak";

/** The checks a senior media buyer would run on ad text before launch. */
export const PERFORMANCE_CHECK_KEYS = [
  "message_match",
  "specificity",
  "differentiation",
  "cta_clarity",
  "diversity",
  "benefit_over_feature",
  "trust_signal",
  "readability",
  "urgency_integrity",
  "character_budget",
  /**
   * The AI half of the grounding guard.
   *
   * The DETERMINISTIC half — `checkGrounding` plus `pricingViolations` — is what
   * actually catches a fabricated claim. This check exists so the reviewer also
   * reports the judgement calls a word list cannot make, and its verdict is
   * reconciled against the deterministic one rather than trusted over it.
   */
  "groundedness",
] as const;

export type PerformanceCheckKey = (typeof PERFORMANCE_CHECK_KEYS)[number];

export function performanceCheckKeys(): readonly PerformanceCheckKey[] {
  return PERFORMANCE_CHECK_KEYS;
}

/** The must-fix checks, before the advisory carve-out below. */
export const REQUIRED_PERFORMANCE_CHECK_KEYS = [
  "message_match",
  "differentiation",
  "cta_clarity",
  "groundedness",
] as const satisfies readonly PerformanceCheckKey[];

/**
 * `cta_clarity` RUNS, is SHOWN, and does not force a retry or a downgrade.
 *
 * A Responsive Search Ad has no CTA button — Google assembles the headlines and
 * descriptions itself — so an imperative phrase is good practice rather than a
 * structural requirement. Treating it as must-fix produced exactly the failure
 * that prompted the carve-out in the reference: copy rated `strong`, passing
 * every other check, landing in `needs_revision` on a set whose second headline
 * was literally "Shop Ganesha Canvas Paintings", with the reviewer's own note
 * complaining there was no "Add to Cart" — a button value no Google ad has.
 *
 * Losing the advice would be the wrong correction. It just does not gate.
 */
const ADVISORY_CHECKS = new Set<string>(["cta_clarity"]);

export function requiredPerformanceCheckKeys(): readonly PerformanceCheckKey[] {
  return REQUIRED_PERFORMANCE_CHECK_KEYS.filter((key) => !ADVISORY_CHECKS.has(key));
}

/**
 * Takes a plain `string` rather than the union: a check read back out of Mongo
 * is typed `string`, and an unrecognised key must simply answer `false` rather
 * than force a cast at every read site.
 */
export function isRequiredPerformanceCheck(key: string): boolean {
  const keys: readonly string[] = requiredPerformanceCheckKeys();
  return keys.includes(key);
}

export interface PerformanceCheck {
  check: PerformanceCheckKey;
  passed: boolean;
  note: string;
}

export interface PolicyReviewResult {
  /** No BLOCKING policy issue. Says nothing about the performance checks. */
  pass: boolean;
  summary: string;
  issues: PolicyIssue[];
  qualityRating: PolicyQualityRating;
  qualityReasoning: string;
  performanceChecks: PerformanceCheck[];
}

/** One attempt's verdict, as the persisted history holds it. */
export interface PolicyHistoryEntry {
  attempt: number;
  pass: boolean;
  summary: string;
  issues: PolicyIssue[];
  qualityRating: PolicyQualityRating;
  qualityReasoning: string;
  performanceChecks: PerformanceCheck[];
}

export function toHistoryEntry(attempt: number, review: PolicyReviewResult): PolicyHistoryEntry {
  return {
    attempt,
    pass: review.pass,
    summary: review.summary,
    issues: review.issues,
    qualityRating: review.qualityRating,
    qualityReasoning: review.qualityReasoning,
    performanceChecks: review.performanceChecks,
  };
}

/** Blocking policy issues — the only thing a naive `pass` flag looks at. */
export function blockingIssues(review: PolicyReviewResult): PolicyIssue[] {
  return review.issues.filter((issue) => issue.severity === "block");
}

/** Failed checks the retry gate treats as must-fix. */
export function failedRequiredChecks(review: PolicyReviewResult): PerformanceCheck[] {
  return review.performanceChecks.filter(
    (check) => !check.passed && isRequiredPerformanceCheck(check.check),
  );
}

/**
 * Whether a review still has something worth another attempt.
 *
 * A failed INFORMATIONAL check is reported to the merchant and never triggers a
 * retry on its own — chasing every stylistic nit would triple the model calls on
 * the common case.
 */
export function hasUnresolvedFindings(review: PolicyReviewResult): boolean {
  return !review.pass || failedRequiredChecks(review).length > 0;
}

/** The "fix these" block fed into the next attempt. "" when there is nothing. */
export function buildRegenerationFeedback(review: PolicyReviewResult): string {
  const failedRequired = failedRequiredChecks(review);
  const failedOptional = review.performanceChecks.filter(
    (check) => !check.passed && !isRequiredPerformanceCheck(check.check),
  );
  const parts: string[] = [];

  if (review.issues.length > 0) {
    parts.push(
      `POLICY ISSUES (must fix — these block launch):\n${review.issues
        .map((i) => `- ${i.field} "${i.text}": ${i.reason}`)
        .join("\n")}`,
    );
  }
  if (failedRequired.length > 0) {
    parts.push(
      `REQUIRED FIXES (must fix — these are why this draft is being redone):\n${failedRequired
        .map((c) => `- ${c.check}: ${c.note}`)
        .join("\n")}`,
    );
  }
  if (failedOptional.length > 0) {
    parts.push(
      `OPTIONAL IMPROVEMENTS (fix if you can while you are already rewriting — not blocking):\n${failedOptional
        .map((c) => `- ${c.check}: ${c.note}`)
        .join("\n")}`,
    );
  }

  if (parts.length === 0) return "";
  return `\n\nYOUR PREVIOUS DRAFT WAS REVIEWED. Address the following before returning your next draft:\n\n${parts.join("\n\n")}`;
}
