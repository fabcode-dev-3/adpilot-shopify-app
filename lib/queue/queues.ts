import { Queue, type JobsOptions } from "bullmq";
import { getRedis } from "./redis";
import { queueName, qualifiedQueueName, QUEUE_PREFIX } from "./keys";
import { WORKER_JOB_TYPES, type JobType } from "./job-types";
import { bullAttemptsFor } from "./retry";

// ─────────────────────────────────────────────────────────────────────────────
// One BullMQ Queue per job type, constructed on first use.
//
// ONE QUEUE PER JOB TYPE, NOT PER WORKSPACE. The obvious multi-tenant instinct
// is a queue per tenant, and it is wrong at this layer: it is one key set, one
// worker registration and one blocking connection PER TENANT, so a hundred
// Workspaces would be a hundred workers and every new Workspace would start
// cold. Tenant isolation is provided where it actually belongs —
//
//   · `workspaceId` in every payload, validated on the way in AND out
//   · the per-workspace in-flight cap in the claim (one tenant cannot occupy
//     every worker slot)
//   · per-workspace rate limits and cost ceilings
//   · terminal classification of credential failures, so a revoked token
//     cannot occupy a retry slot for a day
//
// — and each of those has a test. A queue-per-tenant would give isolation of
// QUEUE DEPTH and nothing else, at a cost that does not scale.
//
// `removeOnComplete` / `removeOnFail` ARE BOUNDED, and that is a data-retention
// decision, not tuning. BullMQ keeps finished jobs in Redis indefinitely by
// default, and a finished job still holds its PAYLOAD — so an unbounded
// completed set is an unbounded, unmanaged, workspace-identifying data store
// outside every retention window in §3.5.4. Bounded by both age and count.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Finished jobs are kept briefly for diagnosis, then dropped.
 *
 * 1000 / 24h on completed, 5000 / 7d on failed: a failure is what somebody
 * actually needs to look at, and it is the smaller set. Both are hard bounds,
 * so Redis cannot grow without limit even if nothing is ever inspected.
 */
export const COMPLETED_JOB_RETENTION = { age: 24 * 60 * 60, count: 1_000 } as const;
export const FAILED_JOB_RETENTION = { age: 7 * 24 * 60 * 60, count: 5_000 } as const;

export function defaultJobOptions(jobType: JobType): JobsOptions {
  return {
    attempts: bullAttemptsFor(jobType),
    // Backoff is decided by `retryDecision`, which can see the CLASSIFIED
    // failure — something BullMQ's own strategy cannot. Set to a fixed 0 here
    // so there is one policy rather than two that can disagree; the worker
    // re-schedules explicitly with the delay it computed.
    backoff: { type: "fixed", delay: 0 },
    removeOnComplete: { ...COMPLETED_JOB_RETENTION },
    removeOnFail: { ...FAILED_JOB_RETENTION },
  };
}

type QueueCache = { queues: Map<JobType, Queue> };

const globalForQueues = globalThis as unknown as { __adpilotSaasQueues?: QueueCache };
const cache: QueueCache =
  globalForQueues.__adpilotSaasQueues ?? (globalForQueues.__adpilotSaasQueues = { queues: new Map() });

/** The queue for a job type. Opens the shared Redis connection on first call. */
export function getQueue(jobType: JobType): Queue {
  const existing = cache.queues.get(jobType);
  if (existing) return existing;

  const queue = new Queue(queueName(jobType), {
    connection: getRedis(),
    // THE NAMESPACE GOES HERE, NOT IN THE NAME. BullMQ refuses a queue name
    // containing `:` because that is the delimiter of every key it builds, and
    // `prefix` is the option it provides instead. Without this, keys would land
    // under BullMQ's default `bull:` prefix and could collide with another
    // project sharing the Redis instance.
    prefix: QUEUE_PREFIX,
    defaultJobOptions: defaultJobOptions(jobType),
  });

  // Without a listener, BullMQ's `error` event is unhandled and the whole error
  // object (addresses included) is dumped to the console on every reconnect
  // attempt. The shared connection already logs a class name and code.
  queue.on("error", () => undefined);

  cache.queues.set(jobType, queue);
  return queue;
}

/**
 * Every queue this project uses, as it appears in Redis (`<prefix>:<queue>`).
 *
 * The QUALIFIED form, so an operator running `KEYS` sees the same string this
 * prints. It is display-only and must never be handed to `new Queue()`.
 */
export function allQueueNames(): string[] {
  // The queues a worker listens on (Meta's are left out while Meta Ads is switched off).
  return WORKER_JOB_TYPES.map((jobType) => qualifiedQueueName(jobType));
}

/** Close every open queue. For a script that must exit. */
export async function closeQueues(): Promise<void> {
  const queues = [...cache.queues.values()];
  cache.queues.clear();
  await Promise.all(queues.map((queue) => queue.close().catch(() => undefined)));
}
