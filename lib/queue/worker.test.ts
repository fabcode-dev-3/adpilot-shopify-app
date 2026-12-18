import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { Job } from "bullmq";

import {
  LOCK_DURATION_MS,
  DEFAULT_WORKER_CONCURRENCY,
  DEFERRED_RETRY_MS,
  createJobProcessor,
  type ExecuteJobFn,
} from "./worker";
import { JOB_TIMEOUT_MS, STALE_CLAIM_MS } from "./claims";
import { JOB_TYPE_VALUES } from "./job-types";
import { retryDecision } from "./retry";
import type { ExecuteJobPorts } from "./execute";
import type { JobOutcome } from "./execute";

// ─────────────────────────────────────────────────────────────────────────────
// THE `creative.generate` LOCK-EXPIRY FIX.
//
// "Missing lock for job creative.generate:… moveToFinished/retryJob" is BullMQ
// discovering its own Redis lock is gone when the handler finally finishes —
// which happens when the lock's TTL (`lockDuration`, BullMQ's default 30s when
// left unset, as every job type here did) expires mid-attempt because a single
// automatic renewal tick (every `lockDuration / 2`) was missed under load. A
// `creative.generate` attempt routinely needs far longer than 30s (a 120s
// Replicate call, a 60s Anthropic call, an S3 write — `JOB_TIMEOUT_MS` budgets
// 5 minutes for exactly this), so this was not a rare race, it was close to
// guaranteed under real traffic.
//
// No test here constructs a real `bullmq.Worker` — the existing convention in
// this queue module (`tenancy.test.ts`, `claims.test.ts`) is a source scan plus
// a numeric-relationship assertion, because a real Worker opens a Redis socket.
// Both halves are checked: the CONSTANT relationship (so nobody can shrink the
// margin back under the job's own timeout without a failing test), and the
// WIRING (so the constant is not just defined and silently unused).
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

/** Comments stripped, so a scan can never match a file explaining itself. */
function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const WORKER = source("lib/queue/worker.ts");

// ── the constant's relationship to the job's own budget ────────────────────

test("`creative.generate`'S LOCK OUTLIVES ITS OWN TIMEOUT, WITH A FULL RENEWAL-TICK OF MARGIN", () => {
  const lock = LOCK_DURATION_MS["creative.generate"];
  const timeout = JOB_TIMEOUT_MS["creative.generate"];
  assert.ok(typeof lock === "number", "creative.generate must override lockDuration");

  assert.ok(
    lock > timeout,
    `lockDuration (${lock}) must exceed creative.generate's own JOB_TIMEOUT_MS (${timeout}) — ` +
      "otherwise BullMQ can still expire the lock before the app's own abort ceiling fires",
  );

  // The margin above the job's own timeout must be a real safety buffer, not
  // a token amount — `stalledInterval` (30s) is the smallest unit this queue
  // reasons in, so the margin must be at least that.
  const STALLED_INTERVAL_MS = 30_000;
  assert.ok(
    lock! - timeout >= STALLED_INTERVAL_MS,
    `the margin above JOB_TIMEOUT_MS (${lock! - timeout}ms) is smaller than one ` +
      `stalledInterval (${STALLED_INTERVAL_MS}ms) — too thin a buffer against a missed ` +
      "renewal tick",
  );
});

test("THE LOCK CANNOT OUTLIVE THE MONGO-SIDE STALE-CLAIM WINDOW", () => {
  // The two lock layers (BullMQ's Redis lock, the Mongo `JobRun` claim) must
  // stay in the order the header describes: if BullMQ's lock could legitimately
  // live LONGER than STALE_CLAIM_MS, a still-running attempt's own lock could
  // outlast the claim meant to protect it from a concurrent re-run.
  const lock = LOCK_DURATION_MS["creative.generate"]!;
  assert.ok(
    lock < STALE_CLAIM_MS,
    `LOCK_DURATION_MS["creative.generate"] (${lock}) must stay below STALE_CLAIM_MS (${STALE_CLAIM_MS})`,
  );
});

test("THE FIX IS SCOPED TO `creative.generate` ONLY", () => {
  // Every other job type is left at BullMQ's own default (unset here) — this
  // pins the deliberate scoping decision so a future edit that widens it does
  // so on purpose, with its own review of that job type's worst case, rather
  // than by accident.
  for (const jobType of JOB_TYPE_VALUES) {
    if (jobType === "creative.generate") continue;
    assert.equal(
      LOCK_DURATION_MS[jobType],
      undefined,
      `${jobType} must not have a lockDuration override from this fix`,
    );
  }
});

// ── the constant is actually wired into the Worker BullMQ constructs ───────

test("`lockDuration` REACHES THE REAL `new Worker(...)` OPTIONS, PER JOB TYPE", () => {
  assert.match(
    WORKER,
    /LOCK_DURATION_MS\[jobType\] !== undefined\s*\?\s*\{\s*lockDuration:\s*LOCK_DURATION_MS\[jobType\]\s*\}/,
    "the worker options must apply LOCK_DURATION_MS[jobType] conditionally, per job type",
  );
  // The spread must land inside the actual options object literal passed to
  // `new Worker(...)`, not merely exist somewhere in the file.
  const ctor = WORKER.slice(WORKER.indexOf("new Worker("));
  assert.match(ctor, /LOCK_DURATION_MS\[jobType\]/, "the override must reach the Worker constructor");
});

test("EVERY WORKER HAS AN `error` LISTENER, so BullMQ never prints a raw error with the Redis host in it", () => {
  assert.match(WORKER, /worker\.on\("error",\s*reportWorkerRedisError\)/);
});

test("NOTHING ELSE HARDCODES A `lockDuration`, so the per-job override is the only source", () => {
  const literalAssignments = WORKER.match(/lockDuration:\s*(?!LOCK_DURATION_MS\b)\S/g) ?? [];
  assert.deepEqual(
    literalAssignments,
    [],
    "lockDuration must come from LOCK_DURATION_MS[jobType], never a second hardcoded value",
  );
});

test("`stalledInterval` AND `maxStalledCount` ARE UNCHANGED BY THIS FIX", () => {
  // The failure is about the LOCK surviving, not about how often BullMQ polls
  // for an already-expired one — widening the poll interval would only delay
  // discovering a genuinely dead worker, which is a different (and worse)
  // trade this fix does not make.
  assert.match(WORKER, /stalledInterval:\s*30_000/);
  assert.match(WORKER, /maxStalledCount:\s*2/);
});

test("NOTHING BYPASSES COMPLETION OR FAILURE HANDLING — every BullMQ outcome branch is intact", () => {
  for (const outcome of ["succeeded", "duplicate", "refused", "deferred", "failed"]) {
    assert.match(
      WORKER,
      new RegExp(`case "${outcome}"`),
      `the ${outcome} branch must still be handled explicitly`,
    );
  }
  // The claim/retry policy still owns the retry delay; BullMQ's own backoff
  // strategy is not reached for a classified failure.
  assert.match(WORKER, /job\.moveToDelayed\(Date\.now\(\) \+ outcome\.retryInMs, job\.token\)/);
  assert.match(WORKER, /throw new UnrecoverableError\(`refused:\$\{outcome\.code\}`\)/);
});

test("CONCURRENCY IS UNCHANGED — the fix is the lock, not fewer simultaneous jobs", () => {
  assert.equal(DEFAULT_WORKER_CONCURRENCY, 4);
});

// ─────────────────────────────────────────────────────────────────────────────
// THE `moveToDelayed` HAND-BACK CONTRACT.
//
// This is the incident these tests exist for. `moveToDelayed` DELETES the
// job's lock and takes it out of `active`; if the processor then RESOLVES,
// BullMQ runs `moveToCompleted` against a job it no longer holds and throws
// "Missing lock for job … moveToFinished", which its own failure handler then
// repeats as "… retryJob". `DelayedError` is the ONLY thing BullMQ's
// `handleFailed` checks for to skip that bookkeeping.
//
// The observable property, and the one asserted here: AFTER A SUCCESSFUL
// `moveToDelayed`, THE PROCESSOR NEVER RESOLVES. A resolve is precisely what
// sends BullMQ to `moveToCompleted`.
// ─────────────────────────────────────────────────────────────────────────────

const PORTS = {} as ExecuteJobPorts;

/** A Job double that records what the processor did to it. */
function fakeJob(attemptsStarted = 1) {
  const delayedAt: number[] = [];
  const tokens: (string | undefined)[] = [];
  const job = {
    id: "creative.generate:ws:batch",
    data: { workspaceId: "ws", jobKey: "batch" },
    token: "token-abc",
    attemptsStarted,
    // DELIBERATELY 0, as it is in production for a self-scheduled retry: the
    // job hash carries no `attemptsMade`/`atm` field, so anything reading this
    // sees "first attempt" forever. A processor that reads it is the bug.
    attemptsMade: 0,
    async moveToDelayed(timestamp: number, token?: string) {
      delayedAt.push(timestamp);
      tokens.push(token);
    },
  };
  return { job: job as unknown as Job, delayedAt, tokens };
}

/** A processor whose `executeJob` returns exactly this outcome. */
function processorFor(outcome: JobOutcome, capture?: { options?: unknown }) {
  const execute: ExecuteJobFn = (async (_jobType, _payload, _ports, options) => {
    if (capture) capture.options = options;
    return outcome;
  }) as ExecuteJobFn;
  return createJobProcessor("creative.generate", PORTS, execute);
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new assert.AssertionError({
    message: "expected the processor to throw, but it RESOLVED — BullMQ would call moveToCompleted",
  });
}

test("A DEFERRED JOB IS MOVED TO DELAYED AND THEN THROWS `DelayedError` — never resolves", () => {
  return (async () => {
    const { job, delayedAt, tokens } = fakeJob();
    const processor = processorFor({ outcome: "deferred", code: "held" });

    const err = await rejection(processor(job));

    assert.equal(err.name, "DelayedError", `threw ${err.name}: ${err.message}`);
    assert.equal(delayedAt.length, 1, "the job must be moved to delayed exactly once");
    assert.deepEqual(tokens, ["token-abc"], "moveToDelayed needs the token BullMQ issued");
    // The delay is the deferred constant, unchanged by this fix.
    assert.ok(delayedAt[0] - Date.now() <= DEFERRED_RETRY_MS + 50);
  })();
});

test("A RETRYABLE FAILURE IS MOVED TO DELAYED AND THEN THROWS `DelayedError` — never resolves", () => {
  return (async () => {
    const { job, delayedAt, tokens } = fakeJob();
    const processor = processorFor({
      outcome: "failed",
      failure: { kind: "provider_unavailable" },
      retryInMs: 20_000,
      attempt: 1,
    });

    const err = await rejection(processor(job));

    assert.equal(err.name, "DelayedError", `threw ${err.name}: ${err.message}`);
    assert.equal(delayedAt.length, 1);
    assert.deepEqual(tokens, ["token-abc"]);
    // THE DELAY IS `retryDecision`'s, not BullMQ's backoff — unchanged.
    const scheduled = delayedAt[0] - Date.now();
    assert.ok(scheduled > 19_000 && scheduled <= 20_050, `scheduled ${scheduled}ms out`);
  })();
});

test("A TERMINAL FAILURE THROWS `UnrecoverableError` AND NEVER TOUCHES `moveToDelayed`", () => {
  return (async () => {
    const { job, delayedAt } = fakeJob();
    const processor = processorFor({
      outcome: "failed",
      failure: { kind: "cost_ceiling" },
      retryInMs: null,
      attempt: 2,
    });

    const err = await rejection(processor(job));

    assert.equal(err.name, "UnrecoverableError");
    assert.match(err.message, /^failed:cost_ceiling$/);
    assert.deepEqual(delayedAt, [], "a terminal failure must reach BullMQ's own failed set");
  })();
});

test("A REFUSAL THROWS `UnrecoverableError` AND NEVER TOUCHES `moveToDelayed`", () => {
  return (async () => {
    const { job, delayedAt } = fakeJob();
    const processor = processorFor({ outcome: "refused", code: "workspace_gone" });

    const err = await rejection(processor(job));

    assert.equal(err.name, "UnrecoverableError");
    assert.match(err.message, /^refused:workspace_gone$/);
    assert.deepEqual(delayedAt, []);
  })();
});

test("ONLY `succeeded` AND `duplicate` RESOLVE — they are the only jobs BullMQ may complete", () => {
  return (async () => {
    for (const outcome of [
      { outcome: "succeeded", runId: "r1", attempt: 1 } as const,
      { outcome: "duplicate", code: "already_succeeded" } as const,
    ]) {
      const { job, delayedAt } = fakeJob();
      const result = await processorFor(outcome)(job);
      assert.deepEqual(result, { outcome: outcome.outcome });
      assert.deepEqual(delayedAt, [], "a completed job was never moved to delayed");
    }
  })();
});

// ── the unbounded-retry half: which counter the budget reads ────────────────

test("THE RETRY BUDGET READS `attemptsStarted`, THE ONLY COUNTER BULLMQ KEEPS HERE", () => {
  return (async () => {
    // `attemptsMade` is incremented ONLY inside a successful moveToCompleted /
    // moveToFailed, neither of which runs on the delayed path — and it is not
    // persisted to the job hash at all. Reading it gave `retryDecision` "this
    // is attempt 1" on every one of 40+ pickups against a policy of 2.
    for (const [attemptsStarted, expected] of [
      [1, 0],
      [2, 1],
      [5, 4],
    ] as const) {
      const capture: { options?: unknown } = {};
      const { job } = fakeJob(attemptsStarted);
      const processor = processorFor(
        { outcome: "succeeded", runId: "r", attempt: 1 },
        capture,
      );
      await processor(job);
      assert.deepEqual(
        capture.options,
        { attemptsMade: expected },
        `attemptsStarted=${attemptsStarted} must be reported as ${expected} finished attempts`,
      );
    }
  })();
});

test("AND THAT COUNTER ACTUALLY EXHAUSTS THE POLICY — the loop terminates", () => {
  // The whole point: with the real numbers, a second failure is terminal.
  // `execute.ts` passes `attemptsMade + 1` to `retryDecision`.
  const first = retryDecision({
    jobType: "creative.generate",
    failure: { kind: "provider_unavailable" },
    attemptsMade: 0 + 1,
  });
  assert.equal(first.retry, true, "the first failure is still retried — semantics unchanged");

  const second = retryDecision({
    jobType: "creative.generate",
    failure: { kind: "provider_unavailable" },
    attemptsMade: 1 + 1,
  });
  assert.equal(second.retry, false, "the second failure must be terminal, not a 41st attempt");
  if (second.retry === false) assert.equal(second.reason, "attempts_exhausted");
});

// ── both halves of the contract, in source ─────────────────────────────────

test("EVERY `moveToDelayed` IN THE WORKER IS FOLLOWED BY A `DelayedError` THROW", () => {
  const calls = WORKER.match(/await job\.moveToDelayed\([^;]*\);\s*throw new DelayedError\(\);/g) ?? [];
  const total = WORKER.match(/await job\.moveToDelayed\(/g) ?? [];
  assert.equal(total.length, 2, "expected exactly the deferred and retry call sites");
  assert.equal(
    calls.length,
    total.length,
    "a moveToDelayed without an immediately following DelayedError throw is the missing-lock bug",
  );
  // And it is BullMQ's own error class, not a local look-alike: `handleFailed`
  // checks `instanceof` first.
  assert.match(WORKER, /import \{[^}]*DelayedError[^}]*\} from "bullmq"/);
});

test("BULLMQ STILL HONOURS `DelayedError` — the other half of the contract", () => {
  // If a BullMQ upgrade ever stopped special-casing it, our throw would become
  // a real failure and every deferred job would burn an attempt. Asserted
  // against the installed source rather than assumed.
  const bull = source("node_modules/bullmq/dist/cjs/classes/worker.js");
  const handleFailed = bull.slice(bull.indexOf("async handleFailed("));
  assert.ok(handleFailed.length > 0, "handleFailed was not found in the installed bullmq");
  const guard = handleFailed.slice(0, handleFailed.indexOf("moveToFailed"));
  assert.match(guard, /DelayedError/, "handleFailed no longer short-circuits on DelayedError");
});

// ── the carousel half: a content refusal must not become a retry ───────────

test("A RUN WHERE EVERY OPTION WAS REFUSED IS TERMINAL, NOT RETRIED", () => {
  // `no_usable_variants` is not a `provider` refusal, so
  // `creative-generate.ts` maps it to `not_authorized` — and that is terminal.
  // This is what stops a card-level content violation looping the batch.
  const decision = retryDecision({
    jobType: "creative.generate",
    failure: { kind: "not_authorized" },
    attemptsMade: 1,
  });
  assert.equal(decision.retry, false);
  if (decision.retry === false) assert.equal(decision.reason, "terminal");

  const handler = source("lib/queue/handlers/creative-generate.ts");
  // ONLY a retryable PROVIDER refusal becomes the retryable failure kind.
  assert.match(handler, /refusal\?\.code === "provider" && refusal\.retryable/);
  assert.doesNotMatch(
    handler,
    /no_usable_variants[\s\S]{0,200}provider_unavailable/,
    "an all-blocked run must never be reported as a transient provider failure",
  );
});
