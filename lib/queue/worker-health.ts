// PURE: has a queued job been picked up by a worker? The clock is an argument.
//
// A job nothing ever claims leaves no trace at all, and "no trace" is exactly
// what an idle deployment looks like. So a launch that was accepted, is still
// unclaimed and was accepted more than `WORKER_GRACE_MS` ago is reported as "no
// worker is processing jobs" instead of spinning. A running worker claims
// within a second or two, so thirty seconds is generous; too short and a busy
// worker reads as absent, too long and a merchant waits on a dead queue.

export const WORKER_GRACE_MS = 30_000;

export const NO_WORKER_TITLE = "No worker is processing jobs";

export const NO_WORKER_MESSAGE =
  "The launch was accepted, but nothing has picked it up. The background worker that does the work " +
  "is not running, or is running with old settings. Nothing was created and nothing is spending. " +
  "Start (or restart) it with `npm run worker`, then try again — trying again is safe.";

/**
 * True when work was accepted at `enqueuedAt`, no worker has claimed it since,
 * and the grace period has passed. A claim from BEFORE the enqueue (an earlier
 * attempt) does not count: a retry that nobody picked up must still be reported.
 */
export function workerNotPickingUp(input: {
  enqueuedAt: Date | null | undefined;
  claimedAt: Date | null | undefined;
  now: Date;
}): boolean {
  if (!input.enqueuedAt) return false;
  const enqueued = input.enqueuedAt.getTime();
  if (input.now.getTime() - enqueued <= WORKER_GRACE_MS) return false;
  // A small allowance for clock and write ordering between the route and the worker.
  return !input.claimedAt || input.claimedAt.getTime() < enqueued - 2_000;
}
