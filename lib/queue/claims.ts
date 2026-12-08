import { type JobType, type JobRunStatus, JOB_RUN_STATUS_VALUES } from "./job-types";

// ─────────────────────────────────────────────────────────────────────────────
// IDEMPOTENCY AND THE ATOMIC CLAIM.
//
// TWO LAYERS, because they fail differently:
//
//   1. BullMQ's job id (lib/queue/keys.ts `jobId`) is deterministic, and BullMQ
//      refuses a second job with an id it already holds. This deduplicates a
//      double-click or a double cron delivery for free, with no application
//      code running at all. It is NOT sufficient: BullMQ forgets a job id once
//      the job is removed from the completed/failed set, so the same jobKey can
//      be enqueued again a day later — which is usually correct, and is exactly
//      wrong for a destructive one-shot like a workspace hard delete.
//
//   2. `JobRun` is the DURABLE record: one row per (workspaceId, jobType,
//      jobKey), unique-indexed, claimed by an atomic `findOneAndUpdate`. This is
//      what makes a handler idempotent across queue lifetimes.
//
// THE REFERENCE PROJECTS ADDED BOTH OF THESE FOR REAL WEDGES, and the spec
// (§3.6.1) names them:
//   · `crawlingAt` — a React StrictMode double-invoke ran a DESTRUCTIVE crawl
//     twice and deleted a pipeline's products. A `findOne` then `updateOne`
//     would not have helped: both callers pass the check before either writes.
//     Only a conditional `findOneAndUpdate` is a claim.
//   · `claimedAt` + a stale threshold — an interrupted batch left rows in
//     PROCESSING that could never be reclaimed, so the pending count never
//     reached zero and the completion block never ran. A claim with no stale
//     branch is a wedge waiting for its first crash.
//
// THE STALE THRESHOLD MUST EXCEED THE PLATFORM'S FUNCTION TIMEOUT, or a claim
// can be stolen from a worker that is still running. That relationship is
// asserted by a test rather than left to the comment below, because it is a
// relationship between three numbers that will be edited independently.
//
// THE IN-FLIGHT CAP IS FAIRNESS, NOT CORRECTNESS, and the distinction is stated
// because the two are enforced differently. The claim is atomic. The cap is a
// count followed by a claim, which can overshoot slightly under concurrency —
// and that is acceptable: its job is to stop one Workspace occupying every
// worker slot, and a cap of 4 that occasionally admits 5 does that. Making it
// exact would need a counter in the same atomic operation as the claim, which
// is real complexity for no protection anybody is relying on.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Vercel's longest function duration in this project's configuration
 * (`vercel.json` sets `maxDuration: 60` on the cron routes).
 *
 * Named here rather than in the cron file because the number that matters is
 * its relationship to `STALE_CLAIM_MS`, and that relationship is checked here.
 */
export const PLATFORM_FUNCTION_TIMEOUT_MS = 60_000;

/**
 * How long one attempt of a job is allowed to run before the worker abandons it.
 *
 * Per job type, because the cascade legitimately takes longer than a token
 * refresh. A job that exceeds its timeout is failed and retried, so these are
 * upper bounds on a HUNG attempt, not budgets for normal work.
 */
export const JOB_TIMEOUT_MS: Readonly<Record<JobType, number>> = {
  "retention.sweep": 4 * 60_000,
  // The erasure cascade, incl. Cloudinary and queue draining (S5).
  "shop.redact": 5 * 60_000,
  // One token-endpoint round trip, plus waiting out a peer's 30s refresh lock.
  "shopify.token_refresh": 2 * 60_000,
  "connection.verify": 30_000,
  // A validate-only mutate plus the real one, each capped at 30s by the
  // transport, plus the reconcile reads and the local writes.
  "campaign.launch": 3 * 60_000,
  // Four creates, each preceded by a reconcile read and a validate-only call —
  // up to twelve Graph round trips, each capped at 30s by the transport.
  "meta_campaign.launch": 6 * 60_000,
  // An image generation is tens of seconds at the provider plus a download and
  // an S3 write; a copy generation is one bounded completion. The band is
  // generous because the cost of a premature timeout is a paid-for generation
  // whose bytes are thrown away.
  "creative.generate": 5 * 60_000,
  // A large catalogue is many sequential round trips. Still inside
  // `STALE_CLAIM_MS`, which is what keeps a live run un-reclaimable.
  "shopify.product_sync": 10 * 60_000,
  // One Admin API read (plus waiting out a peer's token refresh) and one upsert.
  "shopify.product_refresh": 2 * 60_000,
};

/**
 * A claim older than this belonged to a worker that is provably gone.
 *
 * 15 minutes: comfortably above the longest `JOB_TIMEOUT_MS` (5 min) and above
 * `PLATFORM_FUNCTION_TIMEOUT_MS`, so nothing that is still alive can be this
 * old. Erring high costs a delayed retry after a crash; erring low means two
 * workers running the same destructive cascade concurrently — which is not a
 * symmetric trade.
 */
export const STALE_CLAIM_MS = 15 * 60_000;

/** Concurrent claimed jobs one Workspace may hold. See the header. */
export const WORKSPACE_MAX_IN_FLIGHT = 4;

/** Re-exported so a caller needs one import for the claim vocabulary. */
export { JOB_RUN_STATUS_VALUES, type JobRunStatus };

export interface ClaimRequest {
  workspaceId: string;
  jobType: JobType;
  jobKey: string;
  /** Identifies THIS worker's claim, so only its owner can settle it. */
  claimToken: string;
  now: Date;
}

export type ClaimOutcome =
  /** This worker owns the run. `attempt` is 1 on a first claim. */
  | { ok: true; runId: string; attempt: number; reclaimedStale: boolean }
  /** Another worker holds a live claim. Not an error — come back later. */
  | { ok: false; code: "held" }
  /** Already finished successfully. The idempotency guarantee, doing its job. */
  | { ok: false; code: "already_succeeded" }
  /** Terminally failed or refused; a rerun needs a new jobKey, not a retry. */
  | { ok: false; code: "already_settled"; status: JobRunStatus }
  /** This Workspace holds `WORKSPACE_MAX_IN_FLIGHT` claims already. */
  | { ok: false; code: "workspace_busy"; inFlight: number };

export interface ClaimStore {
  /**
   * Claim the run atomically, creating the row if it does not exist.
   *
   * MUST be one operation. See the header for what a check-then-write costs.
   */
  claim(request: ClaimRequest & { staleBefore: Date }): Promise<ClaimOutcome>;

  /** Settle a claim this worker owns. A token mismatch must be a no-op. */
  settle(input: {
    workspaceId: string;
    jobType: JobType;
    jobKey: string;
    claimToken: string;
    status: Exclude<JobRunStatus, "claimed">;
    failureKind?: string | null;
    now: Date;
  }): Promise<boolean>;

  /** Hand the run back unfinished, so a retry can reclaim it immediately. */
  release(input: {
    workspaceId: string;
    jobType: JobType;
    jobKey: string;
    claimToken: string;
    now: Date;
  }): Promise<boolean>;

  /** Live claims for one Workspace. Workspace-scoped, like every other read. */
  countInFlight(input: { workspaceId: string; staleBefore: Date }): Promise<number>;
}

/**
 * Claim a job run, respecting the per-workspace in-flight cap.
 *
 * The cap is checked FIRST so a busy Workspace's extra job is deferred without
 * creating a row it would then have to release.
 */
export async function claimJobRun(
  store: ClaimStore,
  request: ClaimRequest,
  options: { maxInFlight?: number } = {},
): Promise<ClaimOutcome> {
  const staleBefore = new Date(request.now.getTime() - STALE_CLAIM_MS);
  const maxInFlight = options.maxInFlight ?? WORKSPACE_MAX_IN_FLIGHT;

  const inFlight = await store.countInFlight({
    workspaceId: request.workspaceId,
    staleBefore,
  });

  if (inFlight >= maxInFlight) {
    return { ok: false, code: "workspace_busy", inFlight };
  }

  return store.claim({ ...request, staleBefore });
}

/**
 * A deterministic `jobKey` for work that should happen at most once per period.
 *
 * `retention.sweep` for a Workspace on 2026-09-07 has the same key however many
 * times the cron fires that day, so a duplicated cron delivery — which Vercel
 * does not promise never to do — produces one sweep. Bucketed rather than
 * timestamped for exactly that reason: a timestamp makes every delivery unique,
 * which is the opposite of an idempotency key.
 */
export function periodicJobKey(prefix: string, now: Date, granularity: "day" | "hour"): string {
  const iso = now.toISOString();
  const bucket = granularity === "day" ? iso.slice(0, 10) : iso.slice(0, 13);
  // `:` is the key delimiter and `assertKeySegment` refuses it, so the ISO
  // hour form (`2026-09-07T14`) is safe but a full timestamp would not be.
  return `${prefix}-${bucket.replace(/[^0-9A-Za-z-]/g, "-")}`;
}

// ── an in-memory claim store, for tests ─────────────────────────────────────

interface MemoryRow {
  runId: string;
  workspaceId: string;
  jobType: JobType;
  jobKey: string;
  status: JobRunStatus;
  claimToken: string | null;
  claimedAt: Date | null;
  attempt: number;
}

/**
 * Mirrors the Mongo store's DECISIONS, not its implementation: same claimable
 * conditions, same token-ownership rule on settle, same stale branch. So a test
 * that passes here is asserting the policy, and `lib/db/repo/job-runs.ts` is
 * responsible only for expressing the same conditions as a Mongo filter.
 *
 * ITS SIGNATURES MATCH `ClaimStore` EXACTLY, INCLUDING FIELDS IT IGNORES. The
 * first version omitted `now` and `failureKind`, which TypeScript accepted
 * (methods are bivariant) and which then made a caller passing the interface's
 * own fields a compile error against the double but not against the real store.
 * A test double whose contract is narrower than the interface is a double that
 * can pass while the real implementation would not.
 */
export class MemoryClaimStore implements ClaimStore {
  private readonly rows = new Map<string, MemoryRow>();
  private nextId = 1;

  private key(workspaceId: string, jobType: string, jobKey: string): string {
    return `${workspaceId}|${jobType}|${jobKey}`;
  }

  async claim(request: ClaimRequest & { staleBefore: Date }): Promise<ClaimOutcome> {
    const key = this.key(request.workspaceId, request.jobType, request.jobKey);
    const existing = this.rows.get(key);

    if (!existing) {
      const row: MemoryRow = {
        runId: `run-${this.nextId++}`,
        workspaceId: request.workspaceId,
        jobType: request.jobType,
        jobKey: request.jobKey,
        status: "claimed",
        claimToken: request.claimToken,
        claimedAt: request.now,
        attempt: 1,
      };
      this.rows.set(key, row);
      return { ok: true, runId: row.runId, attempt: 1, reclaimedStale: false };
    }

    if (existing.status === "succeeded") return { ok: false, code: "already_succeeded" };
    if (existing.status === "refused") {
      return { ok: false, code: "already_settled", status: existing.status };
    }

    if (existing.status === "claimed") {
      const stale =
        existing.claimedAt === null || existing.claimedAt.getTime() < request.staleBefore.getTime();
      if (!stale) return { ok: false, code: "held" };

      existing.claimToken = request.claimToken;
      existing.claimedAt = request.now;
      existing.attempt += 1;
      return { ok: true, runId: existing.runId, attempt: existing.attempt, reclaimedStale: true };
    }

    // `failed` — a retry is allowed to reclaim it.
    existing.status = "claimed";
    existing.claimToken = request.claimToken;
    existing.claimedAt = request.now;
    existing.attempt += 1;
    return { ok: true, runId: existing.runId, attempt: existing.attempt, reclaimedStale: false };
  }

  async settle(input: {
    workspaceId: string;
    jobType: JobType;
    jobKey: string;
    claimToken: string;
    status: Exclude<JobRunStatus, "claimed">;
    failureKind?: string | null;
    now: Date;
  }): Promise<boolean> {
    const row = this.rows.get(this.key(input.workspaceId, input.jobType, input.jobKey));
    // TOKEN OWNERSHIP: a worker whose claim went stale and was taken over must
    // not be able to mark the run succeeded from under its successor.
    if (!row || row.claimToken !== input.claimToken) return false;
    row.status = input.status;
    row.claimToken = null;
    return true;
  }

  async release(input: {
    workspaceId: string;
    jobType: JobType;
    jobKey: string;
    claimToken: string;
    now: Date;
  }): Promise<boolean> {
    const row = this.rows.get(this.key(input.workspaceId, input.jobType, input.jobKey));
    if (!row || row.claimToken !== input.claimToken) return false;
    row.status = "failed";
    row.claimToken = null;
    row.claimedAt = null;
    return true;
  }

  async countInFlight(input: { workspaceId: string; staleBefore: Date }): Promise<number> {
    let count = 0;
    for (const row of this.rows.values()) {
      if (row.workspaceId !== input.workspaceId) continue;
      if (row.status !== "claimed") continue;
      if (row.claimedAt !== null && row.claimedAt.getTime() < input.staleBefore.getTime()) continue;
      count += 1;
    }
    return count;
  }

  /** Test seam. */
  statusOf(workspaceId: string, jobType: JobType, jobKey: string): JobRunStatus | null {
    return this.rows.get(this.key(workspaceId, jobType, jobKey))?.status ?? null;
  }
}
