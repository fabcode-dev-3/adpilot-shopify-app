import { createHash } from "node:crypto";

// ─────────────────────────────────────────────────────────────────────────────
// EVERY WORKSPACE-SCOPED KEY IN THE PROJECT IS BUILT HERE.
//
// Tenancy invariant 6: "every cache key, prompt input, fingerprint, queue job,
// S3 prefix and generated artifact carries the workspaceId" (spec §3.0, §3.6.3).
// An invariant spread across forty call sites is a convention; an invariant with
// one implementation is a mechanism. This is the mechanism.
//
// THE WORKSPACE ID IS VALIDATED, NOT TRUSTED, and that is the load-bearing part
// rather than the string concatenation. Keys are `:`-delimited, so a workspace
// id that could contain a `:` — or be empty, or be `*` — could be shaped to
// collide with, or glob across, another Workspace's namespace:
//
//     rl:{A}:{resource}      with A = "x:firecrawl_crawl"
//     rl:x:firecrawl_crawl:… ← now indistinguishable from workspace "x"
//
// Workspace ids in this project are `crypto.randomUUID()` (see the models), so
// requiring exactly that shape costs nothing and closes the class entirely.
// Every builder below refuses anything else rather than sanitising it: a
// sanitised id is a DIFFERENT id, and silently rewriting a tenant identifier is
// how one Workspace's data lands under another's key.
//
// FINGERPRINTS HASH THE WORKSPACE ID IN, they do not merely prefix it. §3.6.3:
// "Two Workspaces with coincidentally identical facts must not share a cached
// answer." A prefix would satisfy a key-shape review and still let a
// content-addressed cache — one keyed on the hash alone — collide.
// ─────────────────────────────────────────────────────────────────────────────

/** `crypto.randomUUID()`'s shape, which is what every `_id` in this project is. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class KeyScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeyScopeError";
  }
}

/**
 * Refuse anything that is not a workspace id, and return it unchanged.
 *
 * Exported because callers outside this module need the same check before they
 * build a derived name (a queue job id, a log field, a metric label), and a
 * second copy of the regex is a second thing to get wrong.
 */
export function assertWorkspaceId(workspaceId: string): string {
  if (typeof workspaceId !== "string" || !UUID.test(workspaceId)) {
    // The value is NOT echoed. An id is not a secret, but this function is also
    // reached from key builders on untrusted paths, and a refusal message that
    // quotes its input is a reflection primitive for free.
    throw new KeyScopeError(
      "A workspace-scoped key was requested without a valid workspace id. " +
        "Workspace ids are UUIDs; a key cannot be built from anything else " +
        "(tenancy invariant 6, ADPILOT_SAAS_BUILD_SPEC.md §3.6.3).",
    );
  }
  return workspaceId;
}

/**
 * A key SEGMENT that is not a workspace id — a resource name, a job type, an
 * idempotency key. Restricted so a caller-supplied discriminator cannot inject
 * a delimiter and climb into a sibling namespace.
 */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function assertKeySegment(segment: string, what: string): string {
  if (typeof segment !== "string" || !SEGMENT.test(segment)) {
    throw new KeyScopeError(
      `Invalid ${what} in a workspace-scoped key: it must be 1–128 characters of ` +
        "letters, digits, dot, underscore or hyphen, and must not contain the `:` " +
        "delimiter.",
    );
  }
  return segment;
}

// ── the namespaces ──────────────────────────────────────────────────────────

/**
 * The prefix EVERY Redis key in this project sits under.
 *
 * `adpilot_shopify` is in it deliberately. A Redis instance is far more likely to
 * be shared between environments than a Mongo database is, and the database
 * guard has no Redis equivalent — so the application name in the key prefix is
 * what stops this project's queue colliding with anything else's.
 */
export const REDIS_NAMESPACE = "adpilot_shopify";

/** `adpilot_shopify:ws:{workspaceId}` — the root of one Workspace's key space. */
export function workspaceNamespace(workspaceId: string): string {
  return `${REDIS_NAMESPACE}:ws:${assertWorkspaceId(workspaceId)}`;
}

/**
 * The namespace BullMQ puts in front of every key it owns.
 *
 * BULLMQ OWNS ITS OWN KEY NAMESPACE, AND THIS IS PASSED TO IT AS `prefix`
 * RATHER THAN BAKED INTO THE QUEUE NAME — see `queueName` below for the bug
 * that taught us the difference. BullMQ builds `<prefix>:<queue>:<type>`, so the
 * resulting keys are `adpilot_shopify:retention.sweep:…` instead of the default
 * `bull:…`, which is the same protection the old scheme was reaching for: a
 * Redis instance shared between environments (and there is no Redis equivalent
 * of the database-name guard) cannot collide with another project's queue.
 *
 * It must not contain `:` either. BullMQ's own flow-child-key parser splits on
 * the first colon to recover the prefix, so a prefix carrying one would make
 * that parse wrong. `REDIS_NAMESPACE` has none, and `assertKeySegment` below
 * refuses one.
 */
export const QUEUE_PREFIX = assertNoColon(REDIS_NAMESPACE);

function assertNoColon(value: string): string {
  if (value.includes(":")) {
    throw new KeyScopeError(
      "The BullMQ key prefix must not contain `:` — BullMQ splits its own keys on it.",
    );
  }
  return value;
}

/**
 * The BullMQ queue name for a job type. **BARE — no namespace, no `:`.**
 *
 * THIS RETURNED A COLON-DELIMITED NAME AND BULLMQ REFUSED IT AT RUNTIME:
 * `queue-base.js` throws `Queue name cannot contain :` in its constructor,
 * because `:` is the delimiter of every key it builds — a queue named
 * `a:b` would produce keys indistinguishable from queue `a`'s `b`-typed keys.
 * The worker connected to Mongo, then crashed on the first `new Worker(...)`.
 *
 * The namespace has not been dropped; it moved to where it belongs. BullMQ takes
 * a `prefix` option for exactly this purpose (`QUEUE_PREFIX` above), so the
 * delimiter is BullMQ's to place rather than ours to guess. Everything this
 * project keys itself — rate-limit counters, caches, locks — still goes through
 * the `:`-delimited builders below, which are OUR keys in OUR namespace.
 *
 * NOT per-workspace, and this is a decision rather than an oversight. A queue
 * per Workspace means one Redis key set, one worker registration and one
 * blocking connection per tenant — which does not scale past a few hundred
 * Workspaces and gives every new Workspace a cold worker. Isolation is provided
 * instead by (a) `workspaceId` in every payload, (b) the per-workspace in-flight
 * cap in the claim, (c) per-workspace rate limits and cost ceilings, and (d)
 * terminal classification of credential failures so a dead token cannot occupy
 * a retry slot. See lib/queue/README.md.
 */
export function queueName(jobType: string): string {
  return assertKeySegment(jobType, "job type");
}

/**
 * `<prefix>:<queue>` — what BullMQ will actually call this queue in Redis.
 *
 * FOR DISPLAY AND DIAGNOSTICS ONLY. Never pass this to `new Queue()` or
 * `new Worker()`: it contains the colon they refuse. It exists so the worker's
 * startup listing and an operator reading `KEYS` see the same string.
 */
export function qualifiedQueueName(jobType: string): string {
  return `${QUEUE_PREFIX}:${queueName(jobType)}`;
}

/**
 * The BullMQ job id, and therefore the IDEMPOTENCY KEY at the queue layer.
 *
 * BullMQ refuses to add a second job with an id already present, so a
 * deterministic id is the cheapest half of idempotency — a double-submitted
 * enqueue becomes one job without any application code running. The durable
 * half (a claim that survives the job leaving the queue) is `JobRun`.
 *
 * The workspace id is IN the job id, so two Workspaces asking for the same
 * logical work — the same `jobKey` — get two jobs, never one shared job whose
 * result would then be attributed to whichever asked first.
 */
export function jobId(jobType: string, workspaceId: string, jobKey: string): string {
  return [
    assertKeySegment(jobType, "job type"),
    assertWorkspaceId(workspaceId),
    assertKeySegment(jobKey, "job key"),
  ].join(":");
}

/** `…:ws:{id}:rl:{resource}:{windowStart}` — one fixed rate-limit window. */
export function rateLimitKey(
  workspaceId: string,
  resource: string,
  windowStart: number,
): string {
  if (!Number.isSafeInteger(windowStart) || windowStart < 0) {
    throw new KeyScopeError("A rate-limit window must be a non-negative integer.");
  }
  return `${workspaceNamespace(workspaceId)}:rl:${assertKeySegment(resource, "resource")}:${windowStart}`;
}

/** `…:ws:{id}:cache:{kind}:{discriminator}` — a workspace-scoped cache entry. */
export function cacheKey(workspaceId: string, kind: string, discriminator: string): string {
  return `${workspaceNamespace(workspaceId)}:cache:${assertKeySegment(kind, "cache kind")}:${assertKeySegment(discriminator, "cache discriminator")}`;
}

/** `…:ws:{id}:lock:{name}` — a short-lived advisory lock. */
export function lockKey(workspaceId: string, name: string): string {
  return `${workspaceNamespace(workspaceId)}:lock:${assertKeySegment(name, "lock name")}`;
}

/**
 * A content fingerprint that CANNOT collide across Workspaces.
 *
 * The workspace id is the first hashed input, not a prefix on the output, so a
 * cache addressed by the digest alone is still workspace-isolated. §3.6.3's
 * example is the whole reason: two Workspaces with coincidentally identical
 * facts must not share a cached AI answer.
 *
 * Parts are length-prefixed before hashing, so ["ab","c"] and ["a","bc"] are
 * different fingerprints. Without that, a fingerprint over user-controlled
 * strings has trivial collisions.
 */
export function workspaceFingerprint(workspaceId: string, parts: readonly string[]): string {
  const hash = createHash("sha256");
  hash.update("adpilot_shopify.fingerprint.v1\n");
  hash.update(`${assertWorkspaceId(workspaceId)}\n`);
  for (const part of parts) {
    hash.update(`${Buffer.byteLength(part, "utf8")}:`);
    hash.update(part, "utf8");
    hash.update("\n");
  }
  return hash.digest("hex");
}

// ─────────────────────────────────────────────────────────────────────────────
// OBJECT STORAGE KEYS — AND THE PROJECT PREFIX, WHICH IS A SAFETY BOUNDARY.
//
// THIS PROJECT SHARES AN S3 BUCKET WITH A LIVE APPLICATION. The configured
// bucket (`pixelfex`) already holds another product's objects, and unlike the
// MongoDB case there is no separate namespace to move into — a bucket is one
// flat key space. So the isolation IS the prefix, and it has to be mechanical
// rather than conventional:
//
//     adpilot-shopify/workspaces/{workspaceId}/…
//     ^^^^^^^^^^^^ this project      ^^^^^^^^^^^ this tenant
//
// TWO NESTED GUARANTEES, and both matter:
//
//   1. **Nothing this project does can touch another product's objects.** Every
//      key it builds starts with `adpilot-shopify/`, and `assertProjectScopedKey`
//      refuses anything that does not — so a bug that computed a key from an
//      untrusted string cannot address `pixelfex/...`, and a `..` in a segment
//      cannot climb out.
//   2. **Nothing one Workspace does can touch another's.** The workspace id is
//      the next segment and is validated as a UUID, exactly as every other
//      workspace-scoped key here (tenancy invariant 6).
//
// THE PROJECT PREFIX IS A CONSTANT WITH A VALIDATED OVERRIDE, NOT A BARE ENV
// READ. `MONGO_DB_NAME` taught this project that an unset value is the
// dangerous case (see lib/db/db-name.ts): a prefix read straight from the
// environment would, when empty, silently place every object at the bucket
// ROOT alongside the other product's data. So the default is a literal, and an
// override must satisfy `assertKeySegment` or it is refused.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The prefix that separates this project's objects from everything else in a
 * shared bucket. `adpilot-shopify`, matching the database name (D12).
 *
 * Overridable via `STORAGE_PROJECT_PREFIX` for a second environment sharing the same
 * bucket — but only with a value that passes `assertKeySegment`, so it can
 * never be empty, contain a `/`, or traverse.
 */
export const DEFAULT_S3_PROJECT_PREFIX = "adpilot-shopify";

export const S3_PROJECT_PREFIX: string = resolveProjectPrefix();

function resolveProjectPrefix(): string {
  const raw = process.env.STORAGE_PROJECT_PREFIX;
  if (typeof raw !== "string" || raw.trim().length === 0) return DEFAULT_S3_PROJECT_PREFIX;
  // Refused rather than sanitised: a rewritten prefix is a DIFFERENT prefix,
  // and quietly relocating every object in a shared bucket is exactly the class
  // of accident this whole module exists to prevent.
  return assertKeySegment(raw.trim(), "S3 project prefix");
}

/** `adpilot-shopify/` — everything this project owns sits under it. */
export function projectStoragePrefix(): string {
  return `${S3_PROJECT_PREFIX}/`;
}

/**
 * `adpilot-shopify/workspaces/{workspaceId}/` — one Workspace's object space
 * (§3.6.3), and the unit the deletion cascade removes (§5.2 step 4).
 *
 * Built here rather than in the storage layer so the workspace-id validation is
 * the same one the queue and the rate limiter use — one definition of "is this
 * a workspace id", not three.
 */
export function workspaceStoragePrefix(workspaceId: string): string {
  return `${projectStoragePrefix()}workspaces/${assertWorkspaceId(workspaceId)}/`;
}

/**
 * A full object key inside one Workspace's space.
 *
 * SEGMENTS ARE VALIDATED, NOT ESCAPED. `assertKeySegment` allows letters,
 * digits, dot, underscore and hyphen — so `hero.png` is fine and `../secrets`,
 * `a/b` and an empty segment are refused. Every filename this project stores is
 * one it generated, so a strict rule costs nothing; a merchant-supplied
 * filename would need hashing before it reached here, and refusing is the right
 * behaviour until something does that deliberately.
 */
export function workspaceStorageKey(workspaceId: string, ...segments: string[]): string {
  if (segments.length === 0) {
    throw new KeyScopeError("A storage key needs at least one path segment.");
  }
  for (const segment of segments) {
    assertKeySegment(segment, "storage path segment");
  }
  return workspaceStoragePrefix(workspaceId) + segments.join("/");
}

/**
 * THE GUARD EVERY S3 OPERATION PASSES THROUGH. Returns the key or refuses.
 *
 * Called by `lib/storage/cloudinary.ts` on the way into every get, put, delete and
 * list — including for keys this module itself built, because the value that
 * reaches the storage layer may have travelled through a database row, a job
 * payload or a request body since it was constructed.
 *
 * WHAT IT REFUSES, each for a reason:
 *   · anything not under `adpilot-shopify/` — the other product's objects
 *   · a leading `/` — S3 accepts it and creates a key with an empty first
 *     segment, which looks identical in a console listing and is a different
 *     object
 *   · `..` anywhere — S3 does not resolve it, so `adpilot-shopify/../x` is a
 *     literal key, but it is unmistakably a bug and refusing it is free
 *   · `//` — an empty segment, same invisible-difference problem
 *   · a trailing `/` on an object key — that is a prefix, not an object
 *   · control characters — they survive in S3 keys and make a key
 *     un-auditable in any log or console
 */
export function assertProjectScopedKey(key: string): string {
  if (typeof key !== "string" || key.length === 0) {
    throw new KeyScopeError("An S3 key is required.");
  }
  if (!key.startsWith(projectStoragePrefix())) {
    // The key is NOT echoed. This function is reachable from paths carrying
    // untrusted values, and it is also the message an operator reads while
    // something is going wrong — naming the expected prefix is what they need.
    throw new KeyScopeError(
      `Refused an S3 key outside this project's prefix. Every object this project ` +
        `reads, writes or deletes must sit under "${projectStoragePrefix()}" — the ` +
        "bucket is shared with another application's live data. See lib/queue/keys.ts.",
    );
  }
  if (key.startsWith("/") || key.includes("//") || key.endsWith("/")) {
    throw new KeyScopeError(
      "Refused a malformed S3 key: a leading slash, an empty segment or a trailing " +
        "slash each produce an object that is indistinguishable in a listing from a " +
        "different one.",
    );
  }
  if (key.split("/").some((segment) => segment === "." || segment === "..")) {
    throw new KeyScopeError("Refused an S3 key containing a path-traversal segment.");
  }
  if (/[\u0000-\u001f\u007f]/.test(key)) {
    throw new KeyScopeError("Refused an S3 key containing control characters.");
  }
  return key;
}

/**
 * The same guard for a PREFIX (a listing or a bulk delete), which needs the
 * trailing slash the key guard forbids.
 *
 * A PREFIX IS MORE DANGEROUS THAN A KEY, so this is stricter in the one way
 * that matters: it refuses the project prefix ITSELF. `adpilot-shopify/` is a
 * valid prefix that addresses every Workspace's objects at once, and a bulk
 * delete handed that would erase the whole project. Nothing in this codebase
 * has a reason to operate on it, so it is not expressible.
 */
export function assertProjectScopedPrefix(prefix: string): string {
  if (typeof prefix !== "string" || !prefix.endsWith("/")) {
    throw new KeyScopeError("An S3 prefix must end with a slash.");
  }
  if (prefix === projectStoragePrefix() || prefix === `${projectStoragePrefix()}workspaces/`) {
    throw new KeyScopeError(
      "Refused a prefix that spans the whole project. A listing or delete must name " +
        "one Workspace — `adpilot-shopify/` and `adpilot-shopify/workspaces/` address every " +
        "tenant at once and nothing here has a reason to.",
    );
  }
  // Reuse the key guard for everything else by checking the body of the prefix.
  assertProjectScopedKey(prefix.slice(0, -1));
  return prefix;
}

/**
 * `adpilot_shopify:worker:heartbeat` — the worker's liveness key (Phase 4).
 *
 * NOT workspace-scoped, deliberately: it describes the PROCESS, holds only a
 * timestamp, and carries no tenant data. It lives under this project's namespace
 * like every other key here.
 */
export function workerHeartbeatKey(): string {
  return `${REDIS_NAMESPACE}:worker:heartbeat`;
}
