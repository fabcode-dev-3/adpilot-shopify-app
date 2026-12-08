import { UnrecoverableError } from "bullmq";
import { getQueue } from "./queues";
import { jobId as buildJobId } from "./keys";
import {
  isQueueConfigured,
  QUEUE_UNAVAILABLE_MESSAGE,
  RedisNotConfiguredError,
  waitForRedisReady,
} from "./redis";
import type { JobType } from "./job-types";
import { assertJobPayloadSafe, type JobPayloadByType } from "./payload";

// ─────────────────────────────────────────────────────────────────────────────
// THE ONLY DOOR INTO REDIS. Nothing else in this project calls `queue.add`.
//
// That is enforced by a test (lib/queue/tenancy.test.ts), because the value of
// this module is entirely in being unavoidable: every guarantee it applies —
// the payload scan, the deterministic job id, the retry policy — is worth
// nothing if there is a second enqueue path that skips them.
//
// THE PAYLOAD SCAN RUNS HERE, BEFORE THE WRITE, and it is not a formality: this
// is the line where application memory becomes data at rest in Redis. The check
// happens again on dequeue (`parseJobPayload`), because a payload can be put in
// Redis by anything holding the connection string — another deployment, an
// older build, `redis-cli` — and the worker's guarantee has to be about what it
// is holding, not about what we intended to write.
//
// THE JOB ID IS DETERMINISTIC, which is what makes a double-enqueue a no-op:
// BullMQ refuses an id it already holds. `{ jobType, workspaceId, jobKey }`, so
// two Workspaces asking for the same logical work get two jobs — never one
// shared job whose result would be attributed to whichever asked first.
// ─────────────────────────────────────────────────────────────────────────────

export type EnqueueResult =
  | { enqueued: true; jobId: string }
  /** BullMQ already holds this id: the same logical work is queued or running. */
  | { enqueued: false; reason: "duplicate"; jobId: string }
  | { enqueued: false; reason: "queue_not_configured"; message: string }
  /** REDIS_URL is set but Redis did not answer in time. Nothing was written. */
  | { enqueued: false; reason: "queue_unavailable"; message: string };

/**
 * Put one workspace-scoped job on its queue.
 *
 * Returns rather than throws for the two EXPECTED outcomes — a duplicate and an
 * unconfigured queue — because both are things a cron fan-out must count and
 * continue past, and an exception there would have to be caught and translated
 * back into a value by every caller. A REFUSED PAYLOAD still throws: that is a
 * programming error, and it must not be swallowed into a count.
 */
export async function enqueueWorkspaceJob<K extends JobType>(
  jobType: K,
  payload: JobPayloadByType[K],
  options: {
    /**
     * A FINISHED job under this id (failed or completed) is removed first, so a
     * deliberate RETRY can run. BullMQ keeps finished jobs (bounded retention)
     * and `add` with a taken id returns the old one — so without this a retry
     * after a failure silently re-returned the dead job and nothing ran.
     *
     * A job still WAITING or RUNNING is never removed: that remains a
     * duplicate, which is what stops a double launch. The durable `JobRun`
     * claim still guards the run itself.
     */
    replaceFinished?: boolean;
  } = {},
): Promise<EnqueueResult> {
  // Throws on anything credential-shaped. Deliberately BEFORE the configured
  // check, so a bad payload is a bad payload whether or not Redis is up — a
  // check that only runs in production is a check that is never tested.
  assertJobPayloadSafe(payload);

  const id = buildJobId(jobType, payload.workspaceId, payload.jobKey);

  if (!isQueueConfigured()) {
    return {
      enqueued: false,
      reason: "queue_not_configured",
      message: new RedisNotConfiguredError().message,
    };
  }

  // Refuse fast when Redis is down rather than waiting in ioredis's offline
  // queue forever (see `waitForRedisReady`).
  if (!(await waitForRedisReady())) {
    return { enqueued: false, reason: "queue_unavailable", message: QUEUE_UNAVAILABLE_MESSAGE };
  }

  const queue = getQueue(jobType);

  if (options.replaceFinished) {
    const existing = await queue.getJob(id);
    if (existing && ((await existing.isFailed()) || (await existing.isCompleted()))) {
      await existing.remove();
    }
  }

  // `jobId` is the idempotency key. BullMQ silently returns the EXISTING job
  // when the id is taken, so the returned id is compared rather than assumed.
  const job = await queue.add(jobType, payload, { jobId: id });

  if (job.id !== id) {
    // Should not happen; reported rather than asserted so an unexpected BullMQ
    // change does not present as a silent loss of idempotency.
    return { enqueued: false, reason: "duplicate", jobId: id };
  }

  // BullMQ's `add` with an existing id resolves to the existing job, whose
  // `timestamp` predates this call. That is the only signal available that this
  // was a duplicate rather than a fresh insert.
  const isFresh = typeof job.timestamp !== "number" || Date.now() - job.timestamp < 5_000;

  return isFresh ? { enqueued: true, jobId: id } : { enqueued: false, reason: "duplicate", jobId: id };
}

/**
 * Remove this Workspace's pending jobs — spec §5.2 step 5, "cancel and drain
 * queued jobs".
 *
 * DELIBERATELY ONLY WAITING/DELAYED JOBS. A job that is already ACTIVE is
 * running inside a worker, and removing its Redis record would not stop the
 * work — it would only lose the record of it. An active job is stopped instead
 * by the guard, which refuses a job whose Workspace is gone. The two mechanisms
 * cover the two states, and neither pretends to cover the other.
 *
 * Best effort by design: the guard is the guarantee, this is the tidy-up.
 */
export async function drainWorkspaceJobs(
  jobType: JobType,
  workspaceId: string,
): Promise<number> {
  if (!isQueueConfigured()) return 0;

  const queue = getQueue(jobType);
  // BullMQ 6's states: no `"paused"` — a paused queue's jobs are still
  // `waiting`, so listing it would be a type error rather than extra coverage.
  // `waiting-children` is included because a flow parent waiting on children is
  // still a queued job for this Workspace.
  const jobs = await queue.getJobs(["waiting", "delayed", "prioritized", "waiting-children"]);

  let removed = 0;
  for (const job of jobs) {
    const payloadWorkspaceId = (job.data as { workspaceId?: unknown } | null)?.workspaceId;
    // Filtered on the PAYLOAD's workspace id, not on the job-id prefix: the id
    // is a convenience and the payload is the authority.
    if (payloadWorkspaceId !== workspaceId) continue;
    try {
      await job.remove();
      removed += 1;
    } catch {
      // A job that became active between the read and the remove cannot be
      // removed. The guard refuses it. Not an error.
    }
  }

  return removed;
}

/** Re-exported so a handler can signal "do not retry" without importing bullmq. */
export { UnrecoverableError };
