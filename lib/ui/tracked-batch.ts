// CLIENT-ONLY: remembers which generation batch a screen started, so a reload can
// re-attach to it. It stores two opaque strings (the batch id and when it was
// enqueued) — the same values the status route already takes in its query — and
// nothing from a platform. A run older than MAX_AGE_MS is forgotten, not polled: a
// batch that has not landed in that long is not landing, and the page says so
// through the server's own state rather than waiting forever.

const PREFIX = "adpilot:batch:";
export const MAX_AGE_MS = 15 * 60_000;

export interface TrackedBatch {
  batchId: string;
  enqueuedAt: string;
}

export function rememberBatch(key: string, batch: TrackedBatch): void {
  try {
    window.localStorage.setItem(PREFIX + key, JSON.stringify(batch));
  } catch {
    /* storage unavailable: a reload just cannot re-attach */
  }
}

export function forgetBatch(key: string): void {
  try {
    window.localStorage.removeItem(PREFIX + key);
  } catch {
    /* nothing to forget */
  }
}

/** Pure: is this stored value a recent, well-formed batch? */
export function parseTrackedBatch(raw: string | null, now: number): TrackedBatch | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<TrackedBatch> | null;
    if (!value || typeof value.batchId !== "string" || typeof value.enqueuedAt !== "string") return null;
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(value.batchId)) return null;
    const at = Date.parse(value.enqueuedAt);
    if (!Number.isFinite(at) || now - at > MAX_AGE_MS || at - now > 60_000) return null;
    return { batchId: value.batchId, enqueuedAt: value.enqueuedAt };
  } catch {
    return null;
  }
}

export function readTrackedBatch(key: string): TrackedBatch | null {
  try {
    const parsed = parseTrackedBatch(window.localStorage.getItem(PREFIX + key), Date.now());
    if (!parsed) forgetBatch(key);
    return parsed;
  } catch {
    return null;
  }
}
