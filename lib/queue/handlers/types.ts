import type { WorkspaceAttrs, GoogleAdsConnectionAttrs } from "../../db/models";
import type { JobType } from "../job-types";
import type { JobPayloadByType } from "../payload";
import type { FailureKind } from "../retry";

// ─────────────────────────────────────────────────────────────────────────────
// The handler contract.
//
// A HANDLER RECEIVES THE WORKSPACE, ALREADY RESOLVED AND ALREADY AUTHORIZED.
// It never looks it up itself, and it never sees a payload that has not been
// through `parseJobPayload` and `authorizeJob`. That ordering is the whole
// reason this type exists: a handler that resolved its own Workspace could
// forget the guard, and the guard is what makes a job authorized by present
// facts rather than by having been enqueued (§3.6.1).
//
// A HANDLER RETURNS A RESULT; IT DOES NOT THROW TO SIGNAL FAILURE. A thrown
// error carries a message written by whatever threw it — a driver, a provider
// SDK — and this project does not let those reach a log, an audit row or a
// retry decision. `FailureKind` is a closed vocabulary the retry policy can
// decide on. The worker still catches throws, because a bug is always possible,
// and classifies them as `internal`.
//
// `detail` GOES TO THE AUDIT LOG and is scrubbed by `scrubAuditDetail` on the
// way. Counts and codes only.
// ─────────────────────────────────────────────────────────────────────────────

export interface JobContext<K extends JobType> {
  payload: JobPayloadByType[K];
  /** Resolved and authorized by `authorizeJob` before the handler is called. */
  workspace: WorkspaceAttrs;
  /** Present only for job types that require a Google connection. */
  connection: GoogleAdsConnectionAttrs | null;
  /** 1 on the first attempt. */
  attempt: number;
  now: Date;
}

export type JobHandlerResult =
  | { ok: true; detail?: Record<string, unknown> }
  | { ok: false; failure: FailureKind; detail?: Record<string, unknown> };

export type JobHandler<K extends JobType> = (ctx: JobContext<K>) => Promise<JobHandlerResult>;
