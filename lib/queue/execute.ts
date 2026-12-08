import { randomUUID } from "node:crypto";
import { appendAuditLog, type AuditEntry } from "../db/repo/audit";
import { findWorkspaceAnyState } from "../db/repo/workspaces";
import { findGoogleConnection } from "../db/repo/connections";
import { mongoClaimStore } from "../db/repo/job-runs";
import { claimJobRun, JOB_TIMEOUT_MS, type ClaimStore } from "./claims";
import { authorizeJob, type JobGuardPorts } from "./guard";
import { handlerFor as registryHandlerFor, type JobHandler } from "./handlers";
import type { JobType } from "./job-types";
import { parseJobPayload, type JobPayloadByType } from "./payload";
import { retryDecision, type FailureKind } from "./retry";

// ─────────────────────────────────────────────────────────────────────────────
// ONE JOB, EXECUTED. The order of these steps IS the security model.
//
//   1. PARSE the payload that came back from Redis. Not "validate our own
//      output" — a payload can be written by anything holding the connection
//      string, so what the worker holds is INPUT until it has been checked.
//      This is also where a credential-shaped value in Redis is caught, which
//      is the case the enqueue-side scan cannot cover.
//   2. CLAIM, atomically. Two workers, one claim (see lib/queue/claims.ts for
//      the two live incidents this pattern comes from). Also where the
//      per-workspace in-flight cap is applied, so one tenant cannot occupy
//      every slot.
//   3. AUTHORIZE against present facts — the Workspace still exists in the
//      state this job type needs (installed; uninstalled for shop.redact).
//      Phase 4: no ownership check — see guard.ts. §3.6.1: a job is not authorized by having been enqueued.
//   4. RUN the handler, with a timeout.
//   5. SETTLE the claim, filtered on this worker's token.
//   6. DECIDE on a retry from the CLASSIFIED failure, not from the exception.
//
// EVERY EXIT PATH SETTLES OR RELEASES THE CLAIM. A claim left behind is a wedge
// until `STALE_CLAIM_MS` elapses, and `google-adsPilot` recorded exactly that
// costing a user a 90-second unexplained refusal — so the release is in a
// `finally`-shaped structure rather than at the end of the happy path.
//
// SEPARATED FROM THE BULLMQ WORKER ON PURPOSE. This function takes ports and
// returns a verdict, so every branch above is testable without Redis, without
// Mongo and without a live Google credential. `lib/queue/worker.ts` is the thin
// adapter that connects it to a real queue.
//
// NOTHING HERE LOGS A PAYLOAD, AN ERROR OBJECT OR A PROVIDER MESSAGE. Failures
// become a `FailureKind` from a closed set. An unclassifiable throw becomes
// `internal` and its constructor NAME — never its message, which is written by
// whatever threw and may carry a connection string, a query or a token.
// ─────────────────────────────────────────────────────────────────────────────

export type JobOutcome =
  | { outcome: "succeeded"; runId: string; attempt: number }
  | { outcome: "refused"; code: string }
  /** Another worker holds it, or this Workspace is at its in-flight cap. */
  | { outcome: "deferred"; code: "held" | "workspace_busy" }
  /** Already done — the idempotency guarantee reporting itself. */
  | { outcome: "duplicate"; code: "already_succeeded" | "already_settled" }
  | { outcome: "failed"; failure: FailureKind; retryInMs: number | null; attempt: number };

export interface ExecuteJobPorts {
  claims: ClaimStore;
  guard: JobGuardPorts;
  /**
   * The audit writer.
   *
   * A PORT RATHER THAN A DIRECT CALL, for one reason that matters: this is the
   * only way to ASSERT what gets audited. `appendAuditLog` never throws by
   * design (an audit failure must not fail the operation it describes), so a
   * test that called it for real would pass whether or not the row was written —
   * which is precisely the property worth testing. Injecting it makes "a
   * refusal is audited and a deferral is not" a checkable claim.
   */
  audit?: (entry: AuditEntry) => Promise<void>;
  /** Injectable so a handler can be exercised without its database. */
  handlerFor?: <K extends JobType>(jobType: K) => JobHandler<K>;
  /** Injectable so a test can drive the clock rather than sleep. */
  now?: () => Date;
  /** Injectable so the retry-delay curve is deterministic under test. */
  jitter?: () => number;
}

export function defaultExecuteJobPorts(): ExecuteJobPorts {
  return {
    claims: mongoClaimStore,
    // Phase 4: no teammate lookup — there are no teams (S6); the guard checks that the
    // installation is live instead of who enqueued the job.
    guard: { findWorkspaceAnyState, findGoogleConnection },
  };
}

export async function executeJob<K extends JobType>(
  jobType: K,
  rawPayload: unknown,
  ports: ExecuteJobPorts,
  options: { attemptsMade?: number; claimToken?: string } = {},
): Promise<JobOutcome> {
  const now = ports.now ?? (() => new Date());
  const claimToken = options.claimToken ?? randomUUID();
  const attemptsMade = options.attemptsMade ?? 0;
  const audit = ports.audit ?? appendAuditLog;
  const resolveHandler = ports.handlerFor ?? registryHandlerFor;

  // ── 1. the payload is input ─────────────────────────────────────────────
  let payload: JobPayloadByType[K];
  try {
    payload = parseJobPayload(jobType, rawPayload);
  } catch (err) {
    // Refused, not failed: a payload that cannot be parsed will not become
    // parseable on a retry, and re-running it would be three more chances for
    // whatever wrote it to be treated as ours. The workspace id is NOT read out
    // of the payload for the audit row, because the payload is what failed
    // validation — an audit row is written with a null workspace instead.
    await audit({
      workspaceId: null,
      userId: null,
      action: "job.refused",
      outcome: "refused",
      detail: {
        jobType,
        // The class name and the refusal REASON. Never the payload, never a
        // value from it. `JobPayloadError.message` is written by us and states
        // a key path and a reason code, so it is safe; anything else is not.
        reason: err instanceof Error ? err.name : "unknown",
      },
    });
    return { outcome: "refused", code: "invalid_payload" };
  }

  // ── 2. the atomic claim ─────────────────────────────────────────────────
  const claim = await claimJobRun(ports.claims, {
    workspaceId: payload.workspaceId,
    jobType,
    jobKey: payload.jobKey,
    claimToken,
    now: now(),
  });

  if (!claim.ok) {
    if (claim.code === "held" || claim.code === "workspace_busy") {
      // Not a failure and not audited: nothing is wrong. Another worker has it,
      // or this Workspace is at its fairness cap. Auditing this would write a
      // row every time the queue is busy.
      return { outcome: "deferred", code: claim.code };
    }
    return { outcome: "duplicate", code: claim.code };
  }

  // From here on the claim MUST be settled or released on every path.
  try {
    // ── 3. authorization from present facts ───────────────────────────────
    const authorization = await authorizeJob(ports.guard, {
      jobType,
      payload,
      now: now(),
    });

    if (!authorization.ok) {
      await ports.claims.settle({
        workspaceId: payload.workspaceId,
        jobType,
        jobKey: payload.jobKey,
        claimToken,
        status: "refused",
        failureKind: authorization.code,
        now: now(),
      });

      // S5: a refusal for a shop whose data is already ERASED must not write a new row
      // tied to its workspace id — the deletion receipt is the only record allowed to
      // survive an erasure. The refusal is still audited, unattributed.
      const erased = authorization.code === "workspace_gone";
      await audit({
        workspaceId: erased ? null : payload.workspaceId,
        userId: erased ? null : payload.enqueuedByUserId,
        action: "job.refused",
        outcome: "refused",
        detail: { jobType, code: authorization.code },
      });

      // A refusal is TERMINAL. A Workspace that is gone will not come back, and
      // retrying would consume a slot per attempt per queued job.
      return { outcome: "refused", code: authorization.code };
    }

    // ── 4. the handler, bounded ───────────────────────────────────────────
    const handler = resolveHandler(jobType);
    const result = await withTimeout(
      handler({
        payload,
        workspace: authorization.workspace,
        connection: authorization.connection,
        attempt: claim.attempt,
        now: now(),
      }),
      JOB_TIMEOUT_MS[jobType],
    );

    if (result.ok) {
      await ports.claims.settle({
        workspaceId: payload.workspaceId,
        jobType,
        jobKey: payload.jobKey,
        claimToken,
        status: "succeeded",
        now: now(),
      });

      // Only jobs whose WORK is itself a recordable event write a success row —
      // see the note on the audit vocabulary in lib/db/models/enums.ts. A row
      // per successful job would flood the one collection retained 24 months.
      const auditAction = SUCCESS_AUDIT_ACTIONS[jobType];
      if (auditAction) {
        await audit({
          workspaceId: payload.workspaceId,
          userId: payload.enqueuedByUserId,
          action: auditAction,
          outcome: "success",
          detail: { jobType, jobKey: payload.jobKey, ...(result.detail ?? {}) },
        });
      }

      return { outcome: "succeeded", runId: claim.runId, attempt: claim.attempt };
    }

    return settleFailure(result.failure, result.detail);
  } catch (err) {
    // A THROW IS A BUG, not a classified failure. Its message is not used.
    return settleFailure(
      { kind: "internal" },
      { thrown: err instanceof Error ? err.name : "unknown" },
    );
  }

  async function settleFailure(
    failure: FailureKind,
    detail: Record<string, unknown> | undefined,
  ): Promise<JobOutcome> {
    const decision = retryDecision({
      jobType,
      failure,
      attemptsMade: attemptsMade + 1,
      jitter: ports.jitter?.(),
    });

    if (decision.retry) {
      // RELEASED, not settled: the row goes back to `failed` with no claim, so
      // the retry can reclaim it immediately rather than waiting out
      // STALE_CLAIM_MS.
      await ports.claims.release({
        workspaceId: payload.workspaceId,
        jobType,
        jobKey: payload.jobKey,
        claimToken,
        now: now(),
      });
      return {
        outcome: "failed",
        failure,
        retryInMs: decision.delayMs,
        attempt: claim.ok ? claim.attempt : attemptsMade + 1,
      };
    }

    await ports.claims.settle({
      workspaceId: payload.workspaceId,
      jobType,
      jobKey: payload.jobKey,
      claimToken,
      status: "failed",
      failureKind: describeFailure(failure),
      now: now(),
    });

    // Audited because it is terminal: this work is not going to happen, and a
    // merchant's retention sweep or verification silently never running is
    // exactly the kind of thing an audit log exists to make visible.
    await audit({
      workspaceId: payload.workspaceId,
      userId: payload.enqueuedByUserId,
      action: failure.kind === "cost_ceiling" ? "quota.exceeded" : "job.failed",
      outcome: "failure",
      detail: {
        jobType,
        jobKey: payload.jobKey,
        failure: describeFailure(failure),
        reason: decision.reason,
        ...(detail ?? {}),
      },
    });

    return {
      outcome: "failed",
      failure,
      retryInMs: null,
      attempt: claim.ok ? claim.attempt : attemptsMade + 1,
    };
  }
}

/**
 * Which job types write an audit row on SUCCESS.
 *
 * `retention.sweep` DELETES DATA, and a deletion is precisely what an audit log is
 * for. `shop.redact` (Phase 4, replacing `workspace.hard_delete`) writes NO success
 * row: it has just erased this workspace's audit rows (S5), and its record is the
 * non-identifying deletion receipt `eraseShop` writes. `connection.verify` changes
 * nothing on success, so it writes nothing — its failures are already recorded
 * as connection status transitions by the credential boundary.
 */
const SUCCESS_AUDIT_ACTIONS: Partial<
  Record<JobType, "retention.swept" | "workspace.deleted" | "campaign.launched">
> = {
  "retention.sweep": "retention.swept",
  // A launch creates a campaign on a merchant's account, which §3.6.4 names
  // explicitly ("every mutating platform operation"). It is also the one
  // success in this project that starts something spending money.
  "campaign.launch": "campaign.launched",
  "meta_campaign.launch": "campaign.launched",
};

/** A short, closed-vocabulary string for a `JobRun.failureKind` or an audit row. */
export function describeFailure(failure: FailureKind): string {
  switch (failure.kind) {
    case "platform":
      return `platform:${failure.code}`;
    case "rate_limited_locally":
      return "rate_limited";
    case "not_authorized":
      return "not_authorized";
    case "cost_ceiling":
      return "cost_ceiling";
    case "claim_held":
      return "claim_held";
    case "provider_unavailable":
      return "provider_unavailable";
    case "internal":
      return "internal";
  }
}

/**
 * A handler that never settles must not hold its claim forever.
 *
 * The timeout rejects, which the catch above classifies as `internal` and
 * releases the claim for — so a hung handler costs one attempt, not a wedged
 * `JobRun` row waiting out `STALE_CLAIM_MS`.
 */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new JobTimeoutError()), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class JobTimeoutError extends Error {
  constructor() {
    super("The job handler exceeded its timeout.");
    this.name = "JobTimeoutError";
  }
}
