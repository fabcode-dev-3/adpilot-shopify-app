// ─────────────────────────────────────────────────────────────────────────────
// CRON FAN-OUT WITH PER-WORKSPACE FAILURE ISOLATION (spec §3.6.2).
//
// "One Workspace's dead token, API outage or bad data must not stop the run.
// Failures are counted, classified and reported, never allowed to abort the
// loop."
//
// THAT REQUIREMENT IS ONE `try` IN THE RIGHT PLACE, and it is a module rather
// than an inline try/catch for two reasons. First, there will be five cron
// routes (§7's list) and a hand-written loop in each is five chances to write
// the one that rethrows. Second, `Promise.all` over the Workspaces — the
// obvious way to write this — REJECTS ON THE FIRST FAILURE and abandons the
// rest, which is precisely the forbidden behaviour and looks completely
// innocent.
//
// SEQUENTIAL BY DEFAULT, with bounded concurrency available. A cron whose job
// is to ENQUEUE (never to work inline, §3.6.2) is doing one cheap Redis write
// per Workspace, so ordering costs little and keeps the Redis connection from
// being hit by N concurrent writes. A concurrency limit exists for when the
// per-workspace step is a database read.
//
// THE REPORT CARRIES CODES, NOT MESSAGES FROM ELSEWHERE. A failure record holds
// the workspace id and a short classified reason. It deliberately does not hold
// a provider payload or an arbitrary `err.message`, because this report is
// logged and audited, and an arbitrary message is how a connection string or a
// token ends up in both.
// ─────────────────────────────────────────────────────────────────────────────

export type FanOutStepResult =
  | { outcome: "enqueued"; jobId: string }
  | { outcome: "deduplicated" }
  | { outcome: "skipped"; reason: string };

export interface FanOutFailure {
  workspaceId: string;
  /** A short, closed-vocabulary reason. Never a provider payload. */
  reason: string;
}

export interface FanOutReport {
  total: number;
  enqueued: number;
  deduplicated: number;
  skipped: number;
  failed: number;
  /** Capped, so one broken deployment cannot produce a 10,000-entry log line. */
  failures: FanOutFailure[];
  /** True when `failures` was truncated, so the count is never misread. */
  failuresTruncated: boolean;
}

export const MAX_REPORTED_FAILURES = 25;

/**
 * Run `step` for every workspace id, and let nothing it does end the loop.
 *
 * `classify` turns a thrown value into a short reason. It defaults to a
 * conservative classifier that returns the error's CONSTRUCTOR NAME and nothing
 * else — never `err.message`, because a message from a Redis client can carry
 * the connection string and a message from a database driver can carry query
 * contents. A caller with a real classifier (`classifyGoogleError`) passes one.
 */
export async function fanOutToWorkspaces(
  workspaceIds: readonly string[],
  step: (workspaceId: string) => Promise<FanOutStepResult>,
  options: {
    concurrency?: number;
    classify?: (err: unknown) => string;
    onFailure?: (failure: FanOutFailure) => void;
  } = {},
): Promise<FanOutReport> {
  const classify = options.classify ?? defaultClassify;
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 1, 16));

  const report: FanOutReport = {
    total: workspaceIds.length,
    enqueued: 0,
    deduplicated: 0,
    skipped: 0,
    failed: 0,
    failures: [],
    failuresTruncated: false,
  };

  const queue = [...workspaceIds];

  async function drain(): Promise<void> {
    for (;;) {
      const workspaceId = queue.shift();
      if (workspaceId === undefined) return;

      try {
        const result = await step(workspaceId);
        if (result.outcome === "enqueued") report.enqueued += 1;
        else if (result.outcome === "deduplicated") report.deduplicated += 1;
        else report.skipped += 1;
      } catch (err) {
        // THE ONE `catch` THAT MAKES THIS MODULE WORTH HAVING.
        report.failed += 1;
        const failure: FanOutFailure = { workspaceId, reason: classify(err) };
        if (report.failures.length < MAX_REPORTED_FAILURES) {
          report.failures.push(failure);
        } else {
          report.failuresTruncated = true;
        }
        // Reported to the caller so it can audit per failure if it wants to.
        // A throw HERE would defeat the entire purpose, so it is wrapped too.
        try {
          options.onFailure?.(failure);
        } catch {
          // A broken failure handler must not abort the run either.
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length || 1) }, drain));

  return report;
}

/**
 * The constructor name, or `"unknown"`. NOT the message. See the header.
 *
 * A class name is enough to tell a Redis outage from a payload refusal from a
 * bug in our own code, which is what a cron report needs, and it cannot contain
 * a credential because we did not write it into the class name.
 */
export function defaultClassify(err: unknown): string {
  if (err instanceof Error && typeof err.name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(err.name)) {
    return err.name;
  }
  return "unknown";
}

/** A one-line summary for a log or an audit detail. Contains only counts. */
export function summarizeFanOut(report: FanOutReport): string {
  return (
    `${report.total} workspace(s): ${report.enqueued} enqueued, ` +
    `${report.deduplicated} already queued, ${report.skipped} skipped, ${report.failed} failed`
  );
}
