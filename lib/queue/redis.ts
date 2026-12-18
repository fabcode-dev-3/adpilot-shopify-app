import { Redis, type RedisOptions } from "ioredis";

// ─────────────────────────────────────────────────────────────────────────────
// THE ONE REDIS CONNECTION. Lazy, cached, and never opened at import time.
//
// REDIS IS A PERSISTENCE BOUNDARY — that sentence is in the spec (§3.6.1) and
// it is the reason this file is small and boring on purpose. Everything written
// through this connection is data at rest outside MongoDB, outside the
// encryption envelope, and outside the database-name guard. There is no Redis
// equivalent of `lib/db/db-name.ts`, so the protection is instead: (a) every
// key carries the `adpilot_shopify` namespace and the workspace id
// (lib/queue/keys.ts), and (b) nothing credential-bearing may be written at all
// (lib/queue/payload.ts).
//
// `REDIS_URL`, NOT `UPSTASH_REDIS_REST_*`, AND THIS IS A CORRECTION TO THE
// PROJECT'S OWN CONFIGURATION RATHER THAN A PREFERENCE.
//
// `.env.example` shipped `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`
// under a "Queue (spec §3.6)" heading. Those drive Upstash's HTTP REST API,
// which is a request/response key-value interface. BullMQ is not a key-value
// client: it needs the Redis WIRE PROTOCOL, blocking commands (`BZPOPMIN`),
// pub/sub and server-side Lua. None of that exists over REST, and the failure
// would not have been a clear error at startup — it would have been a queue
// that appeared configured and never delivered a job.
//
// Upstash does serve the real protocol over TLS, so the fix is a `rediss://`
// URL in `REDIS_URL`. The two REST variables are KEPT, marked as not driving
// the queue, because a REST client is the right tool for a future edge-runtime
// read and removing them would only invite someone to re-add them for the queue.
//
// `maxRetriesPerRequest: null` IS REQUIRED BY BULLMQ, not tuning. ioredis
// defaults to 20, after which it fails a command; BullMQ's workers issue
// blocking reads that must survive a reconnect, and it throws at startup if the
// option is anything else.
//
// NOTHING IN THIS FILE LOGS THE URL, OR THE ERROR OBJECT FROM A FAILED
// CONNECT. An ioredis connection error commonly carries the address, and the
// URL carries the password — so the error listener records a class name and a
// code, never the error. That is the same rule lib/google-ads/oauth.ts follows
// for the same reason.
// ─────────────────────────────────────────────────────────────────────────────

export class RedisNotConfiguredError extends Error {
  constructor() {
    super(
      "REDIS_URL is not configured, so the queue is unavailable. BullMQ needs a Redis " +
        "connection over the wire protocol (rediss://…); UPSTASH_REDIS_REST_URL is an " +
        "HTTP API and cannot drive a queue. See lib/queue/redis.ts.",
    );
    this.name = "RedisNotConfiguredError";
  }
}

/** Is the queue configured at all? Callers degrade with a reason, never guess. */
export function isQueueConfigured(): boolean {
  return typeof process.env.REDIS_URL === "string" && process.env.REDIS_URL.length > 0;
}

function redisUrl(): string {
  const url = process.env.REDIS_URL;
  if (typeof url !== "string" || url.length === 0) throw new RedisNotConfiguredError();
  return url;
}

/**
 * The options every connection in this project uses.
 *
 * Exported so a test can assert `maxRetriesPerRequest` is null without opening
 * a socket — the kind of property that is easy to lose in a refactor and whose
 * absence shows up as a queue that stops working under load.
 */
export function redisOptions(): RedisOptions {
  return {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    // A queue that cannot reach Redis must fail fast so the caller can report
    // "the queue is unavailable" rather than hold a request open.
    connectTimeout: 10_000,
    // Named so two deployments sharing an instance are distinguishable in
    // `CLIENT LIST`. Not a security control; an operational one.
    connectionName: "adpilot_shopify",
  };
}

type RedisCache = { client: Redis | null };

// Cached on globalThis so Next's HMR does not open a socket per reload — the
// same reason lib/db/mongo.ts does it.
const globalForRedis = globalThis as unknown as { __adpilotShopifyRedis?: RedisCache };
const cache: RedisCache = globalForRedis.__adpilotShopifyRedis ?? (globalForRedis.__adpilotShopifyRedis = { client: null });

/**
 * The shared connection, opened on first use.
 *
 * Shared between the queues, the rate limiter and the workers deliberately:
 * ioredis pipelines commands over one socket, and a connection per queue would
 * multiply connection count by job type against a provider that charges for
 * them. BullMQ's Workers are the exception — see `createWorkerConnection`.
 */
export function getRedis(): Redis {
  if (cache.client) return cache.client;

  const client = new Redis(redisUrl(), redisOptions());

  // ioredis reconnects every couple of seconds while Redis is down, and each
  // attempt raises `error`. Logged at most once per 30s so a stopped Redis is
  // one readable line, not a flood.
  let lastLoggedAt = 0;
  client.on("error", (err: unknown) => {
    const now = Date.now();
    if (now - lastLoggedAt < 30_000) return;
    lastLoggedAt = now;
    // A CLASS NAME AND A CODE, NEVER THE ERROR. See the file header.
    const name = err instanceof Error ? err.name : "unknown";
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? String((err as { code?: unknown }).code)
        : "none";
    console.error(
      `[queue] redis connection error (${name}, code=${code}) — is Redis running at REDIS_URL? ` +
        "Queued work (launches, generation, syncs) waits until it is.",
    );
  });

  cache.client = client;
  return client;
}

/**
 * A DEDICATED connection for one BullMQ Worker.
 *
 * Not the shared client: a Worker issues BLOCKING reads, and a blocked socket
 * cannot serve anything else — a rate-limit `INCR` sharing it would wait for
 * the block to release. BullMQ documents this requirement; ignoring it produces
 * intermittent stalls that look like Redis being slow.
 */
export function createWorkerConnection(): Redis {
  const client = new Redis(redisUrl(), redisOptions());
  client.on("error", reportWorkerRedisError);
  return client;
}

/** Codes that mean "this machine could not look the Redis host up", not "Redis is down". */
const DNS_ERROR_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL"]);

/**
 * A class name and a code for a Redis error — NEVER the error. An ioredis or Node
 * network error carries the host name (and a URL carries the password), so only these
 * two safe values are ever logged. Exported so the rule is testable.
 */
export function describeRedisError(err: unknown): { name: string; code: string; dns: boolean } {
  const name = err instanceof Error ? err.name : "unknown";
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code)
      : "none";
  return { name, code, dns: DNS_ERROR_CODES.has(code) };
}

let lastWorkerRedisLogAt = 0;

/**
 * The ONE listener for every BullMQ Worker's connection and for each Worker's own
 * `error` event.
 *
 * Without a listener BullMQ prints the raw error object itself, on every reconnect and
 * for each of the eight workers: a flood of stack traces that also contain the Redis
 * host name. This logs one readable line at most every 30 s, shared by all workers, and
 * says what to check when the cause is a failed DNS lookup (a dropped network or VPN).
 * The worker reconnects by itself; queued work waits and nothing is lost.
 */
export function reportWorkerRedisError(err: unknown): void {
  const now = Date.now();
  if (now - lastWorkerRedisLogAt < 30_000) return;
  lastWorkerRedisLogAt = now;
  const { name, code, dns } = describeRedisError(err);
  console.error(
    `[queue] worker redis connection error (${name}, code=${code}) — ` +
      (dns
        ? "this machine could not look up the Redis host. Check the internet connection, DNS or VPN. "
        : "is Redis reachable at REDIS_URL? ") +
      "The worker keeps retrying and queued work waits until it is back.",
  );
}

/**
 * Is the shared connection usable RIGHT NOW (waiting up to `withinMs`)?
 *
 * WHY THIS EXISTS: with `maxRetriesPerRequest: null` (required by BullMQ) a
 * command sent while Redis is down is never failed — it waits in ioredis's
 * offline queue forever. A launch request would then hang until the platform
 * kills it, or worse, be written to Redis minutes later when it comes back.
 * Callers that answer a person check this first and refuse with a reason.
 */
export async function waitForRedisReady(withinMs = 3_000): Promise<boolean> {
  const client = getRedis();
  if (client.status === "ready") return true;
  return new Promise<boolean>((resolve) => {
    const done = (ok: boolean) => {
      clearTimeout(timer);
      client.off("ready", onReady);
      resolve(ok);
    };
    const onReady = () => done(true);
    const timer = setTimeout(() => done(false), withinMs);
    client.once("ready", onReady);
  });
}

export const QUEUE_UNAVAILABLE_MESSAGE =
  "The job queue (Redis) cannot be reached right now, so nothing was queued and nothing " +
  "was changed. Start Redis (REDIS_URL) and the worker (npm run worker), then try again.";

/** Close the shared connection. For a script that must exit. */
export async function closeRedis(): Promise<void> {
  const client = cache.client;
  cache.client = null;
  if (client) await client.quit().catch(() => undefined);
}
