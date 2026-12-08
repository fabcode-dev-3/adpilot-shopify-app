import mongoose from "mongoose";
import { connectMongo } from "../mongo";
import { JobRun, type JobRunAttrs } from "../models";
import type { ClaimRequest, ClaimOutcome, ClaimStore, JobRunStatus } from "../../queue/claims";
import type { JobType } from "../../queue/job-types";

// ─────────────────────────────────────────────────────────────────────────────
// THE MONGO CLAIM STORE. One `findOneAndUpdate`, and the reason it has to be.
//
// A claim is a check and a write that must not be separable. Both reference
// projects learned this from a live incident: `google-adsPilot`'s crawl route
// records React StrictMode firing its load effect twice, two requests passing
// the same `findOne` check, and a DESTRUCTIVE crawl running twice — deleting a
// pipeline's products. Its own comment is exact: "`updateOne` could not do
// this — the check and the write must be one operation, or both callers pass
// the check."
//
// WHY A CONDITIONAL UPSERT AND NOT A PLAIN ONE.
//
// The claimable conditions are a `$or` (no row yet · a failed row · a row whose
// claim went stale), and Mongo builds an upsert's inserted document only from
// the filter's top-level EQUALITY clauses — it ignores `$or` entirely. So when
// no row matches the `$or` because a row exists and is NOT claimable (it
// succeeded, or another worker holds a live claim), the upsert attempts an
// INSERT, and the unique index on `{ workspaceId, jobType, jobKey }` rejects it
// with E11000.
//
// THAT DUPLICATE-KEY ERROR IS THE ANSWER, NOT AN ERROR. It means "a row exists
// and it was not claimable", which is precisely the case the claim needs to
// report. So it is caught, the row is read, and the outcome is reported as
// `already_succeeded` / `held` / `already_settled`. Relying on the index this
// way is stronger than reading first and deciding, because the DATABASE is the
// thing serialising the two concurrent claims rather than our own read.
//
// EVERY QUERY IN THIS FILE FILTERS ON `workspaceId` (tenancy invariant 1). It
// is part of the unique key, so a claim cannot even be expressed without it.
// ─────────────────────────────────────────────────────────────────────────────

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === 11000
  );
}

export const mongoClaimStore: ClaimStore = {
  async claim(request: ClaimRequest & { staleBefore: Date }): Promise<ClaimOutcome> {
    await connectMongo();

    const identity = {
      workspaceId: request.workspaceId,
      jobType: request.jobType,
      jobKey: request.jobKey,
    };

    try {
      const claimed = await JobRun.findOneAndUpdate(
        {
          ...identity,
          $or: [
            // A previous attempt failed and may be retried.
            { status: "failed" },
            // A claim whose worker is provably gone (see STALE_CLAIM_MS).
            { status: "claimed", claimedAt: { $lt: request.staleBefore } },
            // Belt and braces, exactly as the reference: a row claimed before
            // `claimedAt` was written carries no timestamp and would otherwise
            // stay wedged forever.
            { status: "claimed", claimedAt: null },
          ],
        },
        {
          $set: {
            status: "claimed",
            claimToken: request.claimToken,
            claimedAt: request.now,
            finishedAt: null,
            failureKind: null,
            updatedAt: request.now,
          },
          $inc: { attempt: 1 },
          $setOnInsert: { ...identity, createdAt: request.now },
        },
        { new: true, upsert: true },
      ).lean<JobRunAttrs>();

      if (!claimed) {
        // `new: true` with `upsert: true` always returns a document, so this is
        // unreachable in practice. Reported as `held` rather than asserted,
        // because a driver change making it reachable must not become a claim
        // nobody holds.
        return { ok: false, code: "held" };
      }

      return {
        ok: true,
        runId: claimed._id,
        attempt: claimed.attempt,
        reclaimedStale: claimed.attempt > 1,
      };
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;

      // The row exists and was not claimable. Read it to say WHICH.
      const existing = await JobRun.findOne(identity, {
        status: 1,
        claimedAt: 1,
      }).lean<Pick<JobRunAttrs, "status" | "claimedAt">>();

      if (!existing) {
        // It was removed between the failed upsert and this read — by the
        // retention sweep, or by a cascade. Treat as contended rather than
        // guessing; the next attempt will claim it cleanly.
        return { ok: false, code: "held" };
      }

      if (existing.status === "succeeded") return { ok: false, code: "already_succeeded" };
      if (existing.status === "claimed") return { ok: false, code: "held" };
      return { ok: false, code: "already_settled", status: existing.status as JobRunStatus };
    }
  },

  async settle(input: {
    workspaceId: string;
    jobType: JobType;
    jobKey: string;
    claimToken: string;
    status: Exclude<JobRunStatus, "claimed">;
    failureKind?: string | null;
    now: Date;
  }): Promise<boolean> {
    await connectMongo();

    // FILTERED ON THE TOKEN. A worker whose claim went stale and was taken over
    // must not be able to mark the run succeeded from under its successor —
    // which would make the successor's work look like a duplicate and, for a
    // destructive job, could leave the real outcome unrecorded.
    const result = await JobRun.updateOne(
      {
        workspaceId: input.workspaceId,
        jobType: input.jobType,
        jobKey: input.jobKey,
        claimToken: input.claimToken,
      },
      {
        $set: {
          status: input.status,
          claimToken: null,
          finishedAt: input.now,
          failureKind: input.failureKind ?? null,
          updatedAt: input.now,
        },
      },
    );

    return result.matchedCount === 1;
  },

  async release(input: {
    workspaceId: string;
    jobType: JobType;
    jobKey: string;
    claimToken: string;
    now: Date;
  }): Promise<boolean> {
    await connectMongo();

    const result = await JobRun.updateOne(
      {
        workspaceId: input.workspaceId,
        jobType: input.jobType,
        jobKey: input.jobKey,
        claimToken: input.claimToken,
      },
      {
        $set: {
          status: "failed",
          claimToken: null,
          claimedAt: null,
          updatedAt: input.now,
        },
      },
    );

    return result.matchedCount === 1;
  },

  async countInFlight(input: { workspaceId: string; staleBefore: Date }): Promise<number> {
    await connectMongo();
    return JobRun.countDocuments({
      workspaceId: input.workspaceId,
      status: "claimed",
      $or: [{ claimedAt: null }, { claimedAt: { $gte: input.staleBefore } }],
    });
  },
};

/**
 * The 30-day operational sweep for one Workspace.
 *
 * Workspace-scoped, and it deliberately does NOT remove a `claimed` row however
 * old: a claimed row older than the window is evidence of a wedge, and deleting
 * it would both destroy the evidence and let the wedged work re-run under a
 * fresh claim without anyone knowing why.
 */
export async function purgeJobRunsForWorkspace(
  workspaceId: string,
  cutoff: Date,
): Promise<number> {
  await connectMongo();
  const result = await JobRun.deleteMany({
    workspaceId,
    createdAt: { $lt: cutoff },
    status: { $in: ["succeeded", "failed", "refused"] },
  });
  return result.deletedCount ?? 0;
}

/** Part of the Workspace-deletion cascade (spec §5.2 step 5). */
export async function deleteJobRunsForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const result = await JobRun.deleteMany({ workspaceId });
  return result.deletedCount ?? 0;
}

/** Operational read for one Workspace. Never returns another Workspace's rows. */
export async function listJobRunsForWorkspace(
  workspaceId: string,
  limit = 50,
): Promise<JobRunAttrs[]> {
  await connectMongo();
  return JobRun.find({ workspaceId })
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(limit, 1), 200))
    .lean<JobRunAttrs[]>();
}

/** So a caller can prove a claim happened without reaching for the model. */
export function isMongooseConnected(): boolean {
  return mongoose.connection.readyState === 1;
}

/**
 * ONE job's claim row, scoped to its Workspace.
 *
 * `{ workspaceId, jobType, jobKey }` is the unique key, so this is the exact
 * row the claim created — or `null`, which is itself the answer: a job nothing
 * has claimed leaves NO row, and that is what an idle deployment looks like
 * from the outside (see `lib/creative/generation-status.ts`).
 *
 * `workspaceId` first, like every other function here, so a job key belonging
 * to another tenant reads as missing rather than being caught by a comparison
 * someone could later forget to make.
 */
export async function findJobRun(
  workspaceId: string,
  jobType: JobType,
  jobKey: string,
): Promise<JobRunAttrs | null> {
  await connectMongo();
  return JobRun.findOne({ workspaceId, jobType, jobKey }).lean<JobRunAttrs>();
}
