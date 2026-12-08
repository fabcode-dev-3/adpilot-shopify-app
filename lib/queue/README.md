# `lib/queue/` — the queue, the worker, and the per-workspace limits

Spec: **§3.6** (jobs, crons, caches, audit, rate limits and cost ceilings) and
**§3.5.4** (retention). Build order: **§7 Step 4**.

Both reference projects flagged the queue as future work and never built it, so
nothing here is ported — but every rule it enforces comes from something one of
them got wrong first, and each is cited where it applies.

## The one-line version

> **A job payload is `{ workspaceId, ...ids }`. The worker resolves credentials.**

Redis is a persistence boundary. A decrypted token in a payload is a token at
rest *outside* the AES-256-GCM envelope, with no AAD binding it to its Workspace
and no key version — the entire Step-2 mechanism, bypassed.

## Where to look for what

| File | What it is |
|---|---|
| `keys.ts` | **Every workspace-scoped key in the project.** Queue names, job ids, rate-limit keys, cache keys, fingerprints, S3 prefixes. Validates the workspace id rather than trusting it, because `:` is the delimiter |
| `job-types.ts` | The closed set of job types, and the `JobRun` status vocabulary. A leaf module: imports nothing, so the models can enumerate it |
| `payload.ts` | The payload contract **and the credential scan**. Runs on enqueue *and* on dequeue |
| `enqueue.ts` | **The only door into Redis.** A test asserts nothing else calls `queue.add` |
| `queues.ts` | One BullMQ queue per job type. Bounded completed/failed sets |
| `redis.ts` | The one connection. `REDIS_URL`, **not** `UPSTASH_REDIS_REST_*` |
| `claims.ts` | Idempotency and the atomic claim. `STALE_CLAIM_MS`, the per-workspace in-flight cap |
| `guard.ts` | Job authorization from **present facts**, not from having been enqueued |
| `retry.ts` | Backoff, and the terminal set — the half that matters |
| `rate-limit.ts` | The §3.6.5 resources and their per-workspace limits. Pure; the Redis store is in `rate-limit-redis.ts` |
| `cost.ts` | Per-workspace daily and monthly ceilings, in integer micros |
| `retention.ts` | **The §3.5.4 table, as code**, with a test asserting every number |
| `fan-out.ts` | Per-workspace failure isolation for a cron |
| `cron-auth.ts` | The bearer check that refuses when `CRON_SECRET` is unset |
| `execute.ts` | One job, executed. **The order of its steps is the security model** |
| `worker.ts` | The thin BullMQ adapter. Everything decidable is in `execute.ts` |
| `handlers/` | The three real handlers |

## Isolation: what provides it, and what does not

There is **one queue per job type, not per workspace** — a queue per tenant is
one key set, one worker registration and one blocking connection per tenant,
which does not scale and gives every new Workspace a cold worker. Isolation
comes from four mechanisms instead, each with a test:

1. **`workspaceId` in every payload**, validated on the way in *and* out.
2. **The per-workspace in-flight cap** in the claim — one tenant cannot occupy
   every worker slot.
3. **Per-workspace rate limits and cost ceilings** — one tenant cannot exhaust a
   shared third-party key or a shared budget.
4. **Terminal classification of credential failures** — one tenant's revoked
   token cannot occupy a retry slot, or burn the app-level developer-token
   allowance every other tenant shares (register item **V1**).

## Running it

```
npm run worker          # the long-lived worker process
```

The crons on Vercel **only enqueue** (§3.6.2: per-workspace fan-out exceeds a
single function's duration). `vercel.json` holds the schedule; the worker does
the work.

## What is built but has no production call site yet

`rate-limit.ts` and `cost.ts` are complete and tested. Their **call sites arrive
in Step 5**, with the Firecrawl / DataForSEO / Anthropic / Replicate / Merchant
API callers they meter. They are built now because §7 puts them in Step 4, not
speculatively — and the alternative (adding a spending limit alongside the first
thing that spends) is how a limit ends up wrapped around one caller and not the
other four.

`connection.verify` is the job that proves the boundary works from a worker; it
has no scheduled producer yet, and gets one when the digest email does.
