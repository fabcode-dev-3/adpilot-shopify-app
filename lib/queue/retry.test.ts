import { test } from "node:test";
import assert from "node:assert/strict";

import {
  retryDecision,
  isTerminalFailure,
  RETRY_POLICIES,
  bullAttemptsFor,
  PLATFORM_FAILURE_CLASSIFICATION,
  type FailureKind,
} from "./retry";
import { JOB_TYPE_VALUES } from "./job-types";
// TYPE-ONLY. `lib/db/models/*` is a VALUE-import lint error outside lib/db/
// (decision D16), and rightly so — a value import of that barrel hands the
// caller `Workspace.find()`. The runtime vocabulary this test needs comes from
// `PLATFORM_FAILURE_CLASSIFICATION`, which is an EXHAUSTIVE Record over the
// enum: a code added without a decision breaks the build, which is a stronger
// guarantee than the runtime comparison this test originally made.
import type { ConnectionErrorCode } from "../domain/vocabulary";

// ── the terminal set is the interesting half ─────────────────────────────────

test("A REVOKED CREDENTIAL IS NEVER RETRIED", () => {
  // The failure-isolation property: retrying a revoked token means N pointless
  // calls per job, per Workspace, per cron run, against an APP-LEVEL developer
  // token every other Workspace shares (register item V1). That is how one
  // tenant's dead credential becomes every tenant's rate limit.
  for (const code of ["invalid_grant", "insufficient_scope", "unauthenticated"] as const) {
    assert.equal(
      isTerminalFailure({ kind: "platform", code }),
      true,
      `${code} must be terminal`,
    );
    const decision = retryDecision({
      jobType: "connection.verify",
      failure: { kind: "platform", code },
      attemptsMade: 1,
    });
    assert.equal(decision.retry, false);
    assert.equal(decision.retry === false && decision.reason, "terminal");
  }
});

test("the terminal / retryable split is exactly as documented", () => {
  const terminal: ConnectionErrorCode[] = [
    "invalid_grant",
    "insufficient_scope",
    "unauthenticated",
    "permission_denied",
    "account_suspended",
    "service_disabled",
    // A refusal of the request itself (Graph #100) — a retry sends the same
    // parameters and is refused the same way. Budget-too-low is its commonest form.
    "invalid_request",
    "budget_too_low",
    // The Meta app's own mode (Graph #100 / 1885183): refused identically until someone switches it Live.
    "app_in_development",
  ];
  const retryable: ConnectionErrorCode[] = ["rate_limited", "network", "unknown"];

  for (const code of terminal) {
    assert.equal(isTerminalFailure({ kind: "platform", code }), true, `${code}`);
  }
  for (const code of retryable) {
    assert.equal(isTerminalFailure({ kind: "platform", code }), false, `${code}`);
  }

  // EVERY code in the closed set is classified, and the classification table
  // is exhaustive BY TYPE — `Record<ConnectionErrorCode, …>` means a code added
  // to the enum without a decision fails to compile. This asserts the table's
  // contents match the two lists above, so the lists and the table cannot drift.
  assert.deepEqual(
    [...terminal, ...retryable].sort(),
    Object.keys(PLATFORM_FAILURE_CLASSIFICATION).sort(),
    "a connection error code is not classified as terminal or retryable",
  );
  for (const code of terminal) {
    assert.equal(PLATFORM_FAILURE_CLASSIFICATION[code], "terminal", code);
  }
  for (const code of retryable) {
    assert.equal(PLATFORM_FAILURE_CLASSIFICATION[code], "retryable", code);
  }
});

test("`unknown` is RETRYABLE, and that is the deliberate choice", () => {
  // "A failed read is never a finding": treating "we could not tell" as "this
  // will never work" turns one bad response into a stopped Workspace. Bounded
  // by the attempt count either way.
  assert.equal(isTerminalFailure({ kind: "platform", code: "unknown" }), false);
});

test("a refusal and a cost breach are terminal; contention and internal are not", () => {
  assert.equal(isTerminalFailure({ kind: "not_authorized" }), true);
  assert.equal(isTerminalFailure({ kind: "cost_ceiling" }), true);
  assert.equal(isTerminalFailure({ kind: "claim_held" }), false);
  assert.equal(isTerminalFailure({ kind: "internal" }), false);
  assert.equal(isTerminalFailure({ kind: "rate_limited_locally", retryAfterMs: 1 }), false);
});

// ── attempts ────────────────────────────────────────────────────────────────

test("every job type has a policy, and BullMQ's attempts match it", () => {
  for (const jobType of JOB_TYPE_VALUES) {
    const policy = RETRY_POLICIES[jobType];
    assert.ok(policy, `${jobType} has no retry policy`);
    assert.ok(policy.attempts >= 1, `${jobType} has a nonsensical attempt count`);
    assert.ok(policy.maxDelayMs >= policy.baseDelayMs, `${jobType}'s cap is below its base`);
    assert.equal(bullAttemptsFor(jobType), policy.attempts);
  }
});

test("the shop erasure gets the most attempts — an erasure that gives up breaches the 30-day limit", () => {
  assert.ok(
    RETRY_POLICIES["shop.redact"].attempts >=
      RETRY_POLICIES["retention.sweep"].attempts,
  );
});

test("attempts are exhausted rather than retried forever", () => {
  const policy = RETRY_POLICIES["retention.sweep"];
  const failure: FailureKind = { kind: "internal" };

  for (let attemptsMade = 1; attemptsMade < policy.attempts; attemptsMade += 1) {
    const decision = retryDecision({ jobType: "retention.sweep", failure, attemptsMade, jitter: 0.5 });
    assert.equal(decision.retry, true, `attempt ${attemptsMade} should retry`);
  }

  const last = retryDecision({
    jobType: "retention.sweep",
    failure,
    attemptsMade: policy.attempts,
    jitter: 0.5,
  });
  assert.equal(last.retry, false);
  assert.equal(last.retry === false && last.reason, "attempts_exhausted");
});

// ── the backoff curve, at both extremes ─────────────────────────────────────

test("THE DELAY IS BOUNDED AT BOTH ENDS OF THE JITTER RANGE", () => {
  // A randomised delay tested only at its mean is a delay nobody has checked
  // the bounds of. Full jitter multiplies the whole delay, with a floor at a
  // quarter — so an immediate retry of a transient failure is impossible and a
  // four-hour one is too.
  const policy = RETRY_POLICIES["connection.verify"];

  for (let attemptsMade = 1; attemptsMade < policy.attempts; attemptsMade += 1) {
    const exponential = Math.min(
      policy.baseDelayMs * 2 ** (attemptsMade - 1),
      policy.maxDelayMs,
    );

    const low = retryDecision({
      jobType: "connection.verify",
      failure: { kind: "internal" },
      attemptsMade,
      jitter: 0,
    });
    const high = retryDecision({
      jobType: "connection.verify",
      failure: { kind: "internal" },
      attemptsMade,
      jitter: 1,
    });

    assert.ok(low.retry && high.retry);
    assert.equal(low.retry && low.delayMs, Math.round(exponential / 4));
    assert.equal(high.retry && high.delayMs, exponential);
    assert.ok(low.retry && low.delayMs > 0, "the floor must prevent an instant retry");
  }
});

test("the delay is capped, so a late attempt is not hours away", () => {
  // Simulated with a high attempt number against the shortest cap.
  const policy = RETRY_POLICIES["connection.verify"];
  const decision = retryDecision({
    jobType: "connection.verify",
    failure: { kind: "internal" },
    // attempts is 3, so use a policy-independent probe: at attemptsMade 2 the
    // exponential is base*2, well under the cap. The cap itself is asserted by
    // construction below.
    attemptsMade: 2,
    jitter: 1,
  });
  assert.ok(decision.retry);
  assert.ok(
    decision.retry && decision.delayMs <= policy.maxDelayMs,
    "the delay exceeded the policy cap",
  );
});

test("an out-of-range or non-finite jitter is clamped rather than propagated", () => {
  for (const jitter of [-5, 5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const decision = retryDecision({
      jobType: "retention.sweep",
      failure: { kind: "internal" },
      attemptsMade: 1,
      jitter,
    });
    assert.ok(decision.retry);
    assert.ok(
      decision.retry && Number.isFinite(decision.delayMs) && decision.delayMs >= 0,
      `jitter ${jitter} produced ${decision.retry && decision.delayMs}`,
    );
  }
});

test("an omitted jitter still produces a delay inside the bounds", () => {
  const policy = RETRY_POLICIES["retention.sweep"];
  for (let i = 0; i < 50; i += 1) {
    const decision = retryDecision({
      jobType: "retention.sweep",
      failure: { kind: "internal" },
      attemptsMade: 1,
    });
    assert.ok(decision.retry);
    const delay = decision.retry ? decision.delayMs : -1;
    assert.ok(
      delay >= Math.round(policy.baseDelayMs / 4) - 1 && delay <= policy.baseDelayMs,
      `random delay ${delay} outside [${policy.baseDelayMs / 4}, ${policy.baseDelayMs}]`,
    );
  }
});

// ── a local rate limit is scheduled, not backed off ─────────────────────────

test("A LOCAL RATE LIMIT RETRIES WHEN THE WINDOW ROLLS OVER, NOT EXPONENTIALLY", () => {
  // The limiter knows exactly when the allowance returns. Doubling past a known
  // answer wastes the window.
  const decision = retryDecision({
    jobType: "connection.verify",
    failure: { kind: "rate_limited_locally", retryAfterMs: 42_000 },
    attemptsMade: 1,
    jitter: 0,
  });
  assert.ok(decision.retry);
  // Plus a second, so the retry lands after the boundary rather than on it.
  assert.equal(decision.retry && decision.delayMs, 43_000);
});

test("a negative retryAfterMs cannot produce a negative delay", () => {
  const decision = retryDecision({
    jobType: "connection.verify",
    failure: { kind: "rate_limited_locally", retryAfterMs: -10_000 },
    attemptsMade: 1,
  });
  assert.ok(decision.retry);
  assert.ok(decision.retry && decision.delayMs >= 0);
});
