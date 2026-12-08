import { bootstrapScript } from "./_bootstrap";

// ─────────────────────────────────────────────────────────────────────────────
// THE WORKER PROCESS.
//
//   npm run worker
//
// Ported from ../adpilot-saas/scripts/worker.ts (Phase 4).
//
// A SEPARATE LONG-LIVED PROCESS, not a Next route: a per-workspace fan-out exceeds a
// single serverless function's duration. The cron on Vercel only ENQUEUES; this is what
// does the work. In production it runs as a Render Background Worker (render.yaml).
//
// IT PRINTS THE RESOLVED DATABASE NAME BEFORE IT TOUCHES ANYTHING, like every
// other script here — the worker performs deletions (the retention sweep and
// the shop.redact erasure), so it is the last process that should be allowed to
// start without saying which database it is attached to.
//
// GRACEFUL SHUTDOWN IS LOAD-BEARING, not politeness. A worker killed mid-job
// leaves a `JobRun` row `claimed`, and that row is unclaimable until
// `STALE_CLAIM_MS` (15 minutes) elapses — so an unclean deploy delays every
// affected Workspace's work by a quarter of an hour. `worker.close()` waits for
// in-flight jobs to settle their claims first.
//
// PHASE 4 additions (production readiness):
//   · a Redis HEARTBEAT every 15 s (lib/queue/heartbeat.ts). The app reads it to show
//     "the background worker is not running", and `npm run jobs:status` prints it;
//   · STALLED-JOB logging. BullMQ already re-queues a job whose lock expired
//     (`stalledInterval`, `maxStalledCount` in lib/queue/worker.ts); each event is now
//     logged with the queue name and job id — ids only, never a payload;
//   · a BOUNDED SIGTERM DRAIN. Render sends SIGTERM and waits `maxShutdownDelaySeconds`
//     (render.yaml: 300) before SIGKILL. In-flight jobs get `DRAIN_TIMEOUT_MS` to
//     settle; past that the process exits non-zero, and BullMQ's stalled check plus
//     `STALE_CLAIM_MS` recover the job on the next worker.
//
// LOG LINES MEANT FOR ALERTS (see README "Operations"): `[worker] stalled job`,
// `[worker] in-flight jobs did not finish`, `[queue] … redis connection error`.
// ─────────────────────────────────────────────────────────────────────────────

const { dbName } = bootstrapScript("worker");

if (!process.env.REDIS_URL) {
  console.error(
    "\n[worker] REDIS_URL is not set. BullMQ needs a Redis connection over the wire\n" +
      "         protocol (redis:// or rediss://). An HTTP-only Redis API cannot drive\n" +
      "         a queue — see lib/queue/redis.ts.\n" +
      "         No worker was started.\n",
  );
  process.exit(1);
}

const { connectMongo } = await import("../lib/db/mongo");
const { createAllWorkers, closeWorkers } = await import("../lib/queue/worker");
const { allQueueNames } = await import("../lib/queue/queues");
const { closeRedis } = await import("../lib/queue/redis");
const { writeHeartbeat, clearHeartbeat, HEARTBEAT_INTERVAL_MS } = await import("../lib/queue/heartbeat");

/** Below render.yaml's maxShutdownDelaySeconds (300 s), so we exit before a SIGKILL. */
const DRAIN_TIMEOUT_MS = 280_000;

const mongoose = await connectMongo();

// Assert what the driver ACTUALLY attached to, before the first job can run.
const live = mongoose.connection.name;
if (live !== dbName) {
  console.error(
    `\n[db-guard] STOPPED: driver is attached to "${live}", not "${dbName}". ` +
      "No worker was started.\n",
  );
  await mongoose.disconnect();
  process.exit(1);
}
console.info(`[db-guard] live connection confirmed on "${live}"`);

const workers = createAllWorkers();

for (const worker of workers) {
  // IDS ONLY: the queue name and BullMQ's job id (job type, workspace id, job key).
  worker.on("stalled", (jobId: string) => {
    console.warn(`[worker] stalled job re-queued: ${worker.name} ${jobId}`);
  });
}

await writeHeartbeat();
const heartbeat = setInterval(() => void writeHeartbeat(), HEARTBEAT_INTERVAL_MS);

console.info(`\n[worker] listening on ${workers.length} queue(s):`);
for (const name of allQueueNames()) console.info(`  ${name}`);
console.info("\n[worker] ready. Ctrl-C to stop.\n");

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(`\n[worker] ${signal} received — finishing in-flight jobs…`);
  clearInterval(heartbeat);
  const forceExit = setTimeout(() => {
    console.error("[worker] in-flight jobs did not finish in time — exiting; they will be recovered.");
    process.exit(1);
  }, DRAIN_TIMEOUT_MS);
  forceExit.unref();
  // Order matters: workers first, so every in-flight job settles its claim
  // while the connections it needs are still open.
  await closeWorkers(workers);
  await clearHeartbeat();
  await closeRedis();
  await mongoose.disconnect();
  console.info("[worker] stopped cleanly.\n");
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
