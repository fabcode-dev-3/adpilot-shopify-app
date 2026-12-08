import mongoose, { Schema, type InferSchemaType } from "mongoose";
import { JOB_TYPE_VALUES, JOB_RUN_STATUS_VALUES } from "../../queue/job-types";

// ─────────────────────────────────────────────────────────────────────────────
// THE DURABLE HALF OF IDEMPOTENCY, AND THE ATOMIC CLAIM (spec §3.6.1).
//
// BullMQ's deterministic job id deduplicates while the job is in the queue.
// This row survives the queue: BullMQ forgets a job id once the job leaves the
// completed/failed set, so without this collection the same `jobKey` could
// re-run a destructive one-shot a day later.
//
// THE UNIQUE INDEX IS THE GUARANTEE, not the application logic above it.
// `{ workspaceId, jobType, jobKey }` unique means the DATABASE refuses a second
// run of the same logical work, and the claim's conditional upsert turns that
// refusal into a clean "held" / "already succeeded" answer rather than a race.
//
// `workspaceId` IS IN THE UNIQUE KEY, and that is the per-index judgement
// CLAUDE.md asks for rather than a default. Two Workspaces legitimately have
// the same `jobKey` — `retention-2026-09-07` is the same string for every
// Workspace on that date — so a unique index on `{ jobType, jobKey }` alone
// would let the first Workspace's sweep block every other Workspace's. That is
// the cross-tenant coupling the tenancy invariants exist to prevent, and it
// would have presented as "retention silently stopped running for most
// tenants".
//
// `claimToken` IS OWNERSHIP. A worker whose claim went stale and was taken over
// must not be able to mark the run succeeded from under its successor, so every
// settle filters on the token as well as the key.
//
// NOTHING HERE HOLDS A CREDENTIAL, AND THERE IS NO PAYLOAD FIELD AT ALL. The
// payload lives in Redis; copying it here would create a second at-rest copy of
// whatever a future job carries, in a collection with a 30-day life. Only ids.
// ─────────────────────────────────────────────────────────────────────────────

const jobRunSchema = new Schema({
  _id: { type: String, required: true, default: () => crypto.randomUUID() },

  /** Tenancy invariant 1. Required, indexed, and part of the unique key. */
  workspaceId: { type: String, required: true, ref: "Workspace", index: true },

  jobType: { type: String, enum: JOB_TYPE_VALUES, required: true },

  /**
   * The idempotency discriminator — deterministic for the same logical work.
   * See `periodicJobKey` in lib/queue/claims.ts.
   */
  jobKey: { type: String, required: true },

  status: { type: String, enum: JOB_RUN_STATUS_VALUES, required: true, default: "claimed" },

  /** Which worker holds the claim. Null once settled. */
  claimToken: { type: String, default: null },
  /** When it was claimed. Null once settled; a null on a `claimed` row is stale. */
  claimedAt: { type: Date, default: null },

  /** Attempts made, including the current one. Starts at 1. */
  attempt: { type: Number, required: true, default: 1 },

  finishedAt: { type: Date, default: null },

  /**
   * A short classified reason, from the closed vocabulary in lib/queue/retry.ts
   * and lib/queue/guard.ts. NEVER a provider payload, an `err.message`, or
   * anything a third party wrote — this row is read by operators and included
   * in reports.
   */
  failureKind: { type: String, default: null },

  createdAt: { type: Date, required: true, default: Date.now },
  updatedAt: { type: Date, required: true, default: Date.now },
});

// THE IDEMPOTENCY GUARANTEE.
jobRunSchema.index({ workspaceId: 1, jobType: 1, jobKey: 1 }, { unique: true });
// The in-flight count for one Workspace (the fairness cap).
jobRunSchema.index({ workspaceId: 1, status: 1, claimedAt: 1 });
// The 30-day operational sweep.
jobRunSchema.index({ createdAt: 1 });

export type JobRunAttrs = InferSchemaType<typeof jobRunSchema>;

export const JobRun =
  (mongoose.models.JobRun as mongoose.Model<JobRunAttrs>) ||
  mongoose.model<JobRunAttrs>("JobRun", jobRunSchema, "job_runs");
