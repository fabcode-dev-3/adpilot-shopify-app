import { Worker, UnrecoverableError, DelayedError, type Job } from "bullmq";
import {
  createWorkerConnection,
  isQueueConfigured,
  RedisNotConfiguredError,
  reportWorkerRedisError,
} from "./redis";
import { queueName, QUEUE_PREFIX } from "./keys";
import { WORKER_JOB_TYPES, type JobType } from "./job-types";
import { executeJob, defaultExecuteJobPorts, type ExecuteJobPorts } from "./execute";
import { JOB_TIMEOUT_MS } from "./claims";

// ─────────────────────────────────────────────────────────────────────────────
// THE REAL WORKER. Deliberately thin.
//
// Everything that decides anything lives in lib/queue/execute.ts, which takes
// ports and returns a verdict — so the claim, the guard, the retry policy and
// the audit writes are all testable without Redis. This file is the adapter,
// and there is nothing in it worth testing that is not BullMQ's own behaviour.
//
// A SEPARATE PROCESS, NOT A NEXT ROUTE. Both reference projects flagged the
// queue as future work and never built it, and the reason a worker cannot be a
// serverless function is the one §3.6.2 states: per-workspace fan-out exceeds a
// single function's duration. `npm run worker` runs this; Vercel's crons only
// ENQUEUE.
//
// ONE DEDICATED CONNECTION PER WORKER. A Worker issues blocking reads, and a
// blocked socket cannot serve anything else — sharing the connection with the
// rate limiter would make an `INCR` wait for a `BZPOPMIN`.
//
// CONCURRENCY IS PER WORKER AND SMALL. Per-tenant fairness is NOT provided by
// this number; it is provided by the per-workspace in-flight cap in the claim,
// which is what stops one Workspace with a thousand queued jobs occupying every
// slot. The number here only bounds this process's own parallelism.
//
// A `deferred` OUTCOME IS RE-QUEUED WITH A DELAY, not failed. "Another worker
// holds this" and "this Workspace is at its cap" are both "come back later",
// and burning an attempt on them would let a busy tenant exhaust its own retry
// budget without anything having gone wrong.
//
// ── A MANUAL `moveToDelayed` MUST BE FOLLOWED BY A `DelayedError` THROW ──
//
// This is BullMQ's contract, and breaking it is what produced
// "Missing lock for job … moveToFinished/retryJob" in production.
// `moveToDelayed` DELETES THE JOB'S LOCK (`moveToDelayed-12.lua` calls
// `removeLock`) and moves the job out of `active`. If the processor then
// RESOLVES, BullMQ runs `handleCompleted` → `moveToCompleted` against a job it
// no longer holds the lock for, which throws; that error then reaches
// `handleFailed` → `moveToFailed`, which throws for the same reason. Throwing
// `DelayedError` is the only thing `handleFailed` checks for to skip its own
// completion bookkeeping entirely (bullmq `classes/worker.js`).
//
// The consequences of getting this wrong were not cosmetic: because
// `moveToFailed` never completed, `attemptsMade` was never incremented or
// persisted, no `failedReason` was ever written, and the job returned from
// `delayed` forever — 40+ attempts against a policy of 2, each one reported to
// the merchant as "it stopped without a recorded reason".
// ─────────────────────────────────────────────────────────────────────────────

export const DEFAULT_WORKER_CONCURRENCY = 4;

/** How long a deferred job waits before being offered again. */
export const DEFERRED_RETRY_MS = 15_000;

/**
 * BullMQ's own lock-expiry margin, per job type — SCOPED TO `creative.generate`
 * ONLY, because that is the one job type this fixes.
 *
 * ── THE FAILURE THIS PREVENTS ──
 *
 * Every job type here used to share BullMQ's default `lockDuration` (30,000ms,
 * left unset). BullMQ renews a job's lock automatically roughly every
 * `lockDuration / 2` WHILE THE HANDLER IS STILL RUNNING — so the lock survives
 * a job of any length as long as that renewal tick fires in time. At the
 * 30-second default, `lockRenewTime` is 15s, and `creative.generate` routinely
 * needs far longer than that for a single attempt: `JOB_TIMEOUT_MS` below
 * budgets it 5 minutes precisely because ONE attempt can be a 120-second
 * Replicate prediction, a 60-second Anthropic completion, or a slow S3 write —
 * and this process runs FOUR jobs concurrently (`DEFAULT_WORKER_CONCURRENCY`),
 * so a single missed renewal tick (an event-loop stall from another
 * concurrent job, a GC pause, a slow Redis round trip) is enough to let the
 * 30-second lock expire mid-attempt.
 *
 * When that happens, BullMQ's stalled-job check reassigns the "abandoned" job
 * to a second worker slot while the ORIGINAL handler is still genuinely
 * running (the Mongo-side `JobRun` claim in `claims.ts`, whose 15-minute
 * `STALE_CLAIM_MS` is unaffected by this, correctly refuses the second
 * attempt as `held` rather than double-running the generation) — but when the
 * original handler finally finishes and calls `job.moveToDelayed`/returns
 * with its now-stale `job.token`, BullMQ throws exactly "Missing lock for job
 * … moveToFinished/retryJob", because the Redis lock key it is operating on
 * is gone or owned by the reassigned attempt. That is broken BullMQ
 * bookkeeping, not a correctness escape hatch — nothing here bypasses
 * completion/failure handling, it just stops the lock from expiring under a
 * job that is still legitimately working.
 *
 * ── WHY THE VALUE, AND WHY IT IS DERIVED RATHER THAN A SECOND CONSTANT ──
 *
 * Set to `JOB_TIMEOUT_MS["creative.generate"]` PLUS a full renewal-tick's
 * worth of margin (`stalledInterval`, 30s below), so the lock cannot expire
 * before the app's OWN abort ceiling for a single attempt (`execute.ts`'s
 * `withTimeout`) has even had a chance to fire — and it is derived from
 * `JOB_TIMEOUT_MS` rather than a second hand-picked number so the two cannot
 * drift apart if that budget is ever changed. `lockRenewTime` follows
 * automatically at half of this, well inside a normal renewal cadence.
 *
 * Every other job type is left exactly as it was — BullMQ's own 30-second
 * default, unset here — because this fix is scoped to `creative.generate`
 * only. `shopify.product_sync` and `meta_campaign.launch` have a structurally
 * similar gap between their own `JOB_TIMEOUT_MS` and the 30-second default,
 * but widening this fix to them is a separate change that has to look at
 * each one's actual worst-case duration on its own.
 */
export const LOCK_DURATION_MS: Partial<Readonly<Record<JobType, number>>> = {
  "creative.generate": JOB_TIMEOUT_MS["creative.generate"] + 30_000,
};

/** Seconds an idle worker waits per blocking poll (BullMQ default 5). See `createJobWorker`. */
export const IDLE_DRAIN_DELAY_SECONDS = 60;

export interface WorkerOptions {
  concurrency?: number;
  ports?: ExecuteJobPorts;
}

/**
 * One BullMQ Worker for one job type.
 *
 * Returns the Worker so a script can await `close()`. Throws if Redis is not
 * configured, rather than starting a worker that silently processes nothing —
 * a queue that appears to be running and is not is the failure mode that costs
 * the most time to diagnose.
 */
export function createJobWorker(jobType: JobType, options: WorkerOptions = {}): Worker {
  if (!isQueueConfigured()) throw new RedisNotConfiguredError();

  const ports = options.ports ?? defaultExecuteJobPorts();

  const worker = new Worker(
    queueName(jobType),
    createJobProcessor(jobType, ports),
    {
      connection: createWorkerConnection(),
      // MUST MATCH the Queue's prefix in lib/queue/queues.ts, or the worker
      // would listen on `bull:<queue>` while the producer writes to
      // `adpilot_shopify:<queue>` — a queue that appears healthy and delivers
      // nothing, which is the failure mode this project keeps trying to avoid.
      prefix: QUEUE_PREFIX,
      concurrency: options.concurrency ?? DEFAULT_WORKER_CONCURRENCY,
      // IDLE COST ON A PER-COMMAND REDIS (Upstash bills every command). An idle worker
      // sits in one blocking wait (BZPOPMIN) and re-issues it every `drainDelay` seconds;
      // BullMQ's default of 5 s is ~17,000 commands per day PER QUEUE, and this app runs
      // one Worker per job type. A job added meanwhile still wakes the wait at once, so a
      // longer delay costs NO latency — it only makes the idle poll rarer.
      drainDelay: IDLE_DRAIN_DELAY_SECONDS,
      // HOW OFTEN BullMQ checks for a job whose LOCK has already expired —
      // not, on its own, how long a job may run: as long as the lock keeps
      // getting renewed (see `LOCK_DURATION_MS` above), a live job is never
      // found stalled regardless of how often this check runs. Left at
      // BullMQ's own default value for every job type, including
      // `creative.generate` — that job type's fix is the LOCK surviving long
      // enough to keep being renewed, not this poll interval.
      stalledInterval: 30_000,
      maxStalledCount: 2,
      // UNSET (BullMQ's own 30-second default) FOR EVERY JOB TYPE EXCEPT THE
      // ONES LISTED IN `LOCK_DURATION_MS` — see its own comment for why
      // `creative.generate` needs more and why nothing else is touched here.
      ...(LOCK_DURATION_MS[jobType] !== undefined
        ? { lockDuration: LOCK_DURATION_MS[jobType] }
        : {}),
    },
  );

  // A Worker with no `error` listener makes BullMQ print the raw error (host name
  // included) on every reconnect attempt. One throttled, code-only line instead.
  worker.on("error", reportWorkerRedisError);

  return worker;
}

/** The execution seam, so the processor's BullMQ contract is testable. */
export type ExecuteJobFn = typeof executeJob;

/**
 * The processor BullMQ runs for one job, as a named function.
 *
 * EXTRACTED SO THE HAND-BACK CONTRACT CAN BE TESTED. This file's header used
 * to say there was "nothing in it worth testing that is not BullMQ's own
 * behaviour" — and the missing-lock incident lived in exactly these fifteen
 * lines, because the interaction between our `moveToDelayed` and BullMQ's
 * completion bookkeeping IS ours to get right. `execute` is defaulted, so
 * production wiring is unchanged and only a test ever passes it.
 */
export function createJobProcessor(
  jobType: JobType,
  ports: ExecuteJobPorts,
  execute: ExecuteJobFn = executeJob,
) {
  return async (job: Job) => {
    const outcome = await execute(jobType, job.data, ports, {
        // ── `attemptsStarted`, NOT `attemptsMade` ────────────────────────
        //
        // THIS WORKER SCHEDULES ITS OWN RETRIES, so BullMQ never owns the
        // retry lifecycle for a classified failure — and `attemptsMade` is
        // only ever incremented INSIDE a successful `moveToCompleted` /
        // `moveToFailed` (bullmq `classes/job.js`), neither of which runs on
        // the delayed path. It is not even persisted: the job hash carries no
        // `attemptsMade`/`atm` field, so `parseInt(raw.attemptsMade || …|| '0')`
        // read 0 on EVERY pickup and `retryDecision` was handed "this is
        // attempt 1" forever. That is why a 2-attempt policy ran 40+ times.
        //
        // `attemptsStarted` (`ats`) is incremented by BullMQ's own Lua on
        // every wait→active transition (`prepareJobForProcessing.lua`), so it
        // is the one counter that is true regardless of who owns the retry.
        // Minus one to keep `retryDecision`'s existing meaning EXACTLY —
        // "attempts already finished", 0 on the first run — so the policies in
        // `retry.ts` are unchanged in both number and semantics.
        attemptsMade: Math.max(0, job.attemptsStarted - 1),
      });

      switch (outcome.outcome) {
        case "succeeded":
        case "duplicate":
          // A duplicate is a SUCCESS from the queue's point of view: the work
          // is done. Failing it would retry work that has already happened.
          return { outcome: outcome.outcome };

        case "refused":
          // UNRECOVERABLE: a refusal is terminal by definition (the Workspace
          // is gone, restored, or not the enqueuer's any more). BullMQ must not
          // retry it — `attempts: 3` against a deleted Workspace is three
          // pointless runs per queued job.
          throw new UnrecoverableError(`refused:${outcome.code}`);

        case "deferred":
          // Re-offered later WITHOUT consuming an attempt. `moveToDelayed`
          // needs the token BullMQ gave this processor.
          await job.moveToDelayed(Date.now() + DEFERRED_RETRY_MS, job.token);
          // THE THROW IS THE HAND-BACK, not an error. See the header: without
          // it BullMQ tries to complete a job whose lock this call just
          // deleted. It is caught by `handleFailed` and never reaches a
          // `failed` row or a `failedReason`.
          throw new DelayedError();

        case "failed":
          if (outcome.retryInMs === null) {
            // Terminal: classified as not worth retrying, or attempts spent.
            // The failure kind, never a message from elsewhere.
            throw new UnrecoverableError(`failed:${describe(outcome.failure)}`);
          }
          // The DELAY COMES FROM `retryDecision`, which can see the classified
          // failure. BullMQ's own backoff strategy cannot, which is why the
          // queue's `backoff` is fixed-0 and this is the single policy.
          await job.moveToDelayed(Date.now() + outcome.retryInMs, job.token);
          throw new DelayedError();
    }
  };
}

function describe(failure: { kind: string }): string {
  return failure.kind;
}

/** Start a worker for every job type. What `npm run worker` calls. */
export function createAllWorkers(options: WorkerOptions = {}): Worker[] {
  return WORKER_JOB_TYPES.map((jobType) => createJobWorker(jobType, options));
}

export async function closeWorkers(workers: readonly Worker[]): Promise<void> {
  await Promise.all(workers.map((worker) => worker.close().catch(() => undefined)));
}
