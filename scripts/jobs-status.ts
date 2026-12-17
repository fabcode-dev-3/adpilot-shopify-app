// ─────────────────────────────────────────────────────────────────────────────
// OPERATOR STATUS for the queue (Phase 4, production readiness).
//
//   npm run jobs:status
//
// READ-ONLY. Prints, per queue, BullMQ's job counts (waiting, prioritized, active, delayed, failed,
// completed), and the worker heartbeat's age. It opens NO database connection
// and never prints a job's payload, data, id or a workspace id — counts only — nor
// REDIS_URL.
//
// Exit codes: 0 = worker running; 2 = no fresh heartbeat; 1 = Redis not reachable or
// not configured. A deploy check or an uptime monitor can use them.
// ─────────────────────────────────────────────────────────────────────────────

import { bootstrapScript } from "./_bootstrap";

// Loads .env and prints the resolved database name, like every script — although this one
// opens no database connection.
bootstrapScript("jobs:status");

if (!process.env.REDIS_URL) {
  console.error("[jobs:status] REDIS_URL is not set — the queue is not configured.");
  process.exit(1);
}

const { getQueue, closeQueues } = await import("../lib/queue/queues");
const { qualifiedQueueName } = await import("../lib/queue/keys");
const { readWorkerStatus } = await import("../lib/queue/heartbeat");
const { waitForRedisReady, closeRedis } = await import("../lib/queue/redis");
const { WORKER_JOB_TYPES } = await import("../lib/queue/job-types");

async function finish(code: number): Promise<never> {
  await closeQueues();
  await closeRedis();
  process.exit(code);
}

if (!(await waitForRedisReady(3_000))) {
  console.error("[jobs:status] Redis is not reachable at REDIS_URL.");
  await finish(1);
}

const STATES = ["waiting", "prioritized", "active", "delayed", "failed", "completed"] as const;

console.info("\nqueue".padEnd(42) + STATES.map((s) => s.padStart(12)).join(""));
for (const jobType of WORKER_JOB_TYPES) {
  const counts = await getQueue(jobType).getJobCounts(...STATES);
  console.info(
    qualifiedQueueName(jobType).padEnd(41) + STATES.map((s) => String(counts[s] ?? 0).padStart(12)).join(""),
  );
}

const status = await readWorkerStatus();
const now = Date.now();
if (status.state === "running") {
  const ageS = Math.round((now - status.lastBeatAt.getTime()) / 1000);
  console.info(`\nworker: RUNNING (last heartbeat ${ageS}s ago)\n`);
  await finish(0);
}
console.info(`\nworker: NOT RUNNING (${status.state}) — queued jobs will wait until a worker starts.\n`);
await finish(status.state === "not_running" ? 2 : 1);
