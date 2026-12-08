import { getRedis } from "./redis";
import type { RateLimitStore } from "./rate-limit";

// ─────────────────────────────────────────────────────────────────────────────
// The Redis-backed rate-limit store. Split from lib/queue/rate-limit.ts so that
// the POLICY module imports nothing — every rate-limit test runs against
// `MemoryRateLimitStore` with no `ioredis` in the graph.
//
// That split is the same discipline CLAUDE.md records for the reference's
// `policy-checks.ts` beside `policy-review.ts`: a module that instantiates a
// client at module scope is unimportable from pure code, so the pure half is
// kept separate and the client half is thin.
//
// ATOMICITY: `INCR` is atomic on its own; the `PEXPIRE` is issued only when
// `INCR` returned 1, i.e. by whichever caller created the key. Both are sent in
// ONE pipeline so it is a single round trip.
//
// WHY NOT `SET NX` + `INCR`: two commands with a window between them where the
// key exists with no TTL. If the process died in that window the counter would
// never expire and that Workspace would be rate-limited forever.
//
// BOUNDED, BECAUSE THE SHARED CLIENT NEVER GIVES UP. `maxRetriesPerRequest:
// null` (required by BullMQ, see redis.ts) means a command sent while the
// socket is dead — Redis unreachable, or a pooled connection that went stale
// while a serverless instance was frozen — waits in ioredis's queue FOREVER
// instead of throwing. The caller's fail-closed `store_unavailable` then never
// happens: the request hangs until the platform kills the function (on Vercel,
// the Assistant's stream dropped after "writing", before the model was called).
// So each increment gets a deadline; on the first miss the socket is forced to
// reconnect and the increment is tried ONCE more; a second miss throws, and the
// verdict layer refuses the call as designed. A late first attempt may still
// land — one extra count, which errs toward limiting, never toward unmetered.
// ─────────────────────────────────────────────────────────────────────────────

/** Per attempt. A healthy round trip — cold TLS connect included — is far below this. */
export const RATE_LIMIT_ATTEMPT_TIMEOUT_MS = 4_000;

class RateLimitStoreTimeout extends Error {
  constructor() {
    super("rate-limit store did not answer in time");
    this.name = "RateLimitStoreTimeout";
  }
}

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RateLimitStoreTimeout()), ms);
  });
  // A late rejection from the abandoned attempt must not become unhandled.
  work.catch(() => undefined);
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Run `attempt` under a deadline; on a timeout, `reconnect` and run it once
 * more under the same deadline. Any other failure propagates immediately.
 */
export async function withReconnectingDeadline<T>(
  attempt: () => Promise<T>,
  reconnect: () => void,
  timeoutMs: number = RATE_LIMIT_ATTEMPT_TIMEOUT_MS,
): Promise<T> {
  try {
    return await within(attempt(), timeoutMs);
  } catch (err) {
    if (!(err instanceof RateLimitStoreTimeout)) throw err;
    try {
      reconnect();
    } catch {
      // A failed forced reconnect is judged by the second attempt, not here.
    }
    return within(attempt(), timeoutMs);
  }
}

export const redisRateLimitStore: RateLimitStore = {
  async increment(key: string, ttlMs: number): Promise<number> {
    const redis = getRedis();
    return withReconnectingDeadline(
      () => incrementOn(redis, key, ttlMs),
      // Drops the (possibly stale) socket and reconnects the SAME client, so the
      // BullMQ queues sharing it keep a valid connection.
      () => redis.disconnect(true),
    );
  },
};

async function incrementOn(redis: ReturnType<typeof getRedis>, key: string, ttlMs: number): Promise<number> {
  const results = await redis.multi().incr(key).pttl(key).exec();

  if (!results || results.length !== 2) {
    // Errors are not inspected for content — an ioredis error can carry the
    // address, and the address carries the password. The verdict layer turns
    // a throw into a fail-closed refusal with a stated reason.
    throw new Error("rate-limit pipeline returned no result");
  }

  const [[incrErr, incrValue], [, ttl]] = results as [
    [Error | null, unknown],
    [Error | null, unknown],
  ];

  if (incrErr) throw new Error("rate-limit increment failed");

  const used = typeof incrValue === "number" ? incrValue : Number(incrValue);

  // -1 means "exists, no TTL". Set it whether we created the key or found it
  // unexpired-but-unexpiring: a counter with no TTL is a permanent block.
  if (typeof ttl === "number" && ttl < 0) {
    await redis.pexpire(key, ttlMs);
  }

  return used;
}
