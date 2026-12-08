// PURE: how a RETRY of a failed Google launch is keyed, and whether a recorded
// failure predates the merchant reconnecting Google.

/**
 * The queue job key for a launch attempt.
 *
 * A first launch uses the pipeline id, so a double click is one job. After a
 * failure that key is spent: BullMQ keeps the failed job under it, and a
 * terminal refusal leaves a settled `JobRun` row under it, so reusing it would
 * silently run nothing. A retry therefore keys on WHEN the last failure was
 * recorded. Two clicks on the same failure still share a key (deduplicated);
 * the next failure produces a new one. `.` is a legal key character, `:` is not.
 */
export function launchJobKey(pipelineId: string, stage: string, lastErrorAt: Date | null | undefined): string {
  if (stage !== "launch_failed" || !lastErrorAt) return pipelineId;
  return `${pipelineId}.retry.${lastErrorAt.getTime()}`;
}

/** Failure codes that mean the saved Google login was not accepted. */
export const LOGIN_FAILURE_CODES = new Set(["unauthenticated", "invalid_grant", "insufficient_scope", "permission_denied"]);

/** True when Google was re-authorized after the recorded failure — so the failure may no longer apply. */
export function reconnectedSinceFailure(lastErrorAt: Date | null | undefined, consentedAt: Date | null | undefined): boolean {
  return Boolean(lastErrorAt && consentedAt && consentedAt.getTime() > lastErrorAt.getTime());
}
