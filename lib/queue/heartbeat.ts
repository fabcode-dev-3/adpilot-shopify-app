import { getRedis, isQueueConfigured, waitForRedisReady } from "./redis";
import { workerHeartbeatKey } from "./keys";

// ─────────────────────────────────────────────────────────────────────────────
// THE WORKER HEARTBEAT (Phase 4, production readiness). New in this app.
//
// `worker-health.ts` (ported) can only tell that ONE accepted job was never picked up,
// and only after it was accepted. The heartbeat answers the question earlier and for
// every page: the worker writes a timestamp every `HEARTBEAT_INTERVAL_MS` with a TTL of
// `HEARTBEAT_TTL_MS`; a reader that finds it missing or stale knows no worker is running.
//
// The value is a millisecond timestamp and nothing else — no host, no pid, no tenant.
// ─────────────────────────────────────────────────────────────────────────────

// Once a minute (was every 15 s): on a per-command Redis the heartbeat alone was ~5,800
// commands a day. The TTL keeps the 3x margin, so one missed beat never reads as "down".
export const HEARTBEAT_INTERVAL_MS = 60_000;
export const HEARTBEAT_TTL_MS = 180_000;

export type WorkerStatus =
  | { state: "running"; lastBeatAt: Date }
  | { state: "not_running"; lastBeatAt: null }
  | { state: "queue_not_configured" }
  | { state: "queue_unavailable" };

/** PURE: is a heartbeat written at `lastBeatMs` still fresh at `nowMs`? */
export function isHeartbeatFresh(lastBeatMs: number | null, nowMs: number): boolean {
  return lastBeatMs !== null && Number.isFinite(lastBeatMs) && nowMs - lastBeatMs <= HEARTBEAT_TTL_MS;
}

/** Written by the worker process. Errors are swallowed: a missed beat reads as "not running". */
export async function writeHeartbeat(now = Date.now()): Promise<void> {
  try {
    await getRedis().set(workerHeartbeatKey(), String(now), "PX", HEARTBEAT_TTL_MS);
  } catch {
    // The reader will report the worker as not running, which is the truth it can see.
  }
}

/** Removed on a clean shutdown, so the banner appears at once rather than after the TTL. */
export async function clearHeartbeat(): Promise<void> {
  try {
    await getRedis().del(workerHeartbeatKey());
  } catch {
    // Expires on its own.
  }
}

export async function readWorkerStatus(now = Date.now()): Promise<WorkerStatus> {
  if (!isQueueConfigured()) return { state: "queue_not_configured" };
  if (!(await waitForRedisReady(1_500))) return { state: "queue_unavailable" };
  const raw = await getRedis().get(workerHeartbeatKey()).catch(() => null);
  const last = raw === null ? null : Number(raw);
  return isHeartbeatFresh(last, now) && last !== null
    ? { state: "running", lastBeatAt: new Date(last) }
    : { state: "not_running", lastBeatAt: null };
}
