// ─────────────────────────────────────────────────────────────────────────────
// WHAT HAPPENED TO A PRODUCT SYNC. **PURE — no clock it reaches for, no I/O.**
//
// ── THE SAME HOLE THIS CLOSES FOR CREATIVE GENERATION ──
//
// Phase 2's sync route answers 202 and the worker does the walk. The stored
// outcome (`lastSyncStatus`) is written by the HANDLER — so before it runs,
// every one of these looks identical from outside:
//
//   1. the job is in Redis and NOTHING IS CONSUMING IT (no worker);
//   2. a worker claimed it and is walking the catalogue;
//   3. it ran and failed;
//   4. nothing was ever asked for.
//
// `lib/creative/generation-status.ts` solved exactly this for copy generation,
// and the signal is the same: `JobRun` is written by the worker's CLAIM, and
// for a product sync its `jobKey` IS the batch id. A job nothing ever claims
// leaves NO TRACE AT ALL — and "no trace" is what an idle deployment looks
// like, which is why it has to be named rather than waited on.
//
// ── IT IS A SEPARATE MODULE FROM THE GENERATION ONE, DELIBERATELY ──
//
// The states differ where it matters: a generation ends in rows this app wrote,
// a sync ends in a STORED OUTCOME that distinguishes `partial` from `success` —
// and `partial` has no counterpart on the generation side. Sharing a function
// would mean a union of two vocabularies with a flag deciding which half
// applies, which is the drift both reference changelogs are a record of.
//
// ── `now` AND `enqueuedAt` ARE ARGUMENTS ──
//
// The "it has been a while" threshold is the only judgement here, and a clock
// this module reached for would make it untestable.
// ─────────────────────────────────────────────────────────────────────────────

export type SyncState =
  /** Asked for, not yet picked up, and recently enough to be normal. */
  | "queued"
  /** Asked for, still unclaimed, long enough that something is wrong. */
  | "not_started"
  /** A worker has it and is walking the catalogue. */
  | "running"
  /** It ran and walked the whole catalogue. */
  | "success"
  /** It ran, wrote fresh pages, and did not finish. */
  | "partial"
  /** It ran and failed, or was refused. */
  | "failed"
  /** Nothing has ever been asked for. */
  | "never_synced";

/**
 * How long a job may sit unclaimed before that is a finding rather than a wait.
 *
 * The same figure `UNCLAIMED_GRACE_MS` uses for a generation, and for the same
 * reason: a running worker claims within a second or two, so thirty seconds is
 * generous by more than an order of magnitude.
 */
export const SYNC_UNCLAIMED_GRACE_MS = 30_000;

/** The `JobRun` fields this needs, structurally. */
export interface SyncRunRow {
  status: string;
  failureKind?: string | null;
  finishedAt?: Date | null;
}

/** The stored outcome, from the connection row. */
export interface StoredSyncOutcome {
  status: string;
  lastSyncedAt: Date | string | null;
  errorCode: string | null;
  errorMessage: string | null;
  productCount: number | null;
}

export interface SyncStatusView {
  state: SyncState;
  /** One short line for a badge. */
  label: string;
  /** What is happening and, when something is wrong, what to do about it. */
  detail: string;
  /** True while it is worth asking again. The client stops polling on false. */
  polling: boolean;
  /** True while a sync is in flight — the Sync button is disabled on it. */
  busy: boolean;
}

export function describeSyncStatus(input: {
  /** The claim row for the tracked batch, when the worker has created one. */
  run: SyncRunRow | null;
  /** The last recorded outcome, from the connection row. */
  stored: StoredSyncOutcome;
  /** When the client asked. `null` means no run is being tracked. */
  enqueuedAt: Date | null;
  now: Date;
}): SyncStatusView {
  const { run, stored, enqueuedAt, now } = input;

  // ── a run is being tracked ──────────────────────────────────────────────
  if (enqueuedAt) {
    if (!run) {
      const waited = now.getTime() - enqueuedAt.getTime();
      if (waited < SYNC_UNCLAIMED_GRACE_MS) {
        return {
          state: "queued",
          label: "Queued",
          detail: "Waiting for a worker to pick this up.",
          polling: true,
          busy: true,
        };
      }
      return {
        state: "not_started",
        label: "This never started",
        detail:
          "The sync was accepted but nothing has picked it up, which usually means the " +
          "background worker is not running on this deployment. Nothing was changed — " +
          "the products from your last sync are still here.",
        polling: false,
        busy: false,
      };
    }

    if (run.status === "claimed") {
      return {
        state: "running",
        label: "Syncing…",
        detail: "Reading your store's products. Large catalogues take a few minutes.",
        polling: true,
        busy: true,
      };
    }

    // It finished. The STORED OUTCOME is the answer from here — the claim row
    // says the job ended, not what it concluded.
  }

  return describeStored(stored);
}

/**
 * The stored outcome, with no run being tracked.
 *
 * This is also what a page load shows before anybody presses anything, which is
 * why it is reachable without a `JobRun` at all.
 */
export function describeStored(stored: StoredSyncOutcome): SyncStatusView {
  switch (stored.status) {
    case "success":
      return {
        state: "success",
        label: "Products synced",
        detail: countSentence(stored.productCount),
        polling: false,
        busy: false,
      };

    case "partial":
      // NOT REPORTED AS SUCCESS. Only a complete run is authoritative enough to
      // have removed what the store no longer lists, so a merchant reading this
      // must know the catalogue may still be missing later pages.
      return {
        state: "partial",
        label: "Partly synced",
        detail:
          `${countSentence(stored.productCount)} The sync did not reach the end of your ` +
          "catalogue, so some products may be missing. Syncing again will continue.",
        polling: false,
        busy: false,
      };

    case "failed":
      return {
        state: "failed",
        label: "Last sync failed",
        detail:
          // OUR sentence, written by `classifyShopifyError`. Never Shopify's.
          `${stored.errorMessage ?? "The last sync did not finish."} ` +
          (stored.lastSyncedAt
            ? "The products from your last successful sync are still here."
            : "No products have been read from this store yet."),
        polling: false,
        busy: false,
      };

    default:
      return {
        state: "never_synced",
        label: "Not synced yet",
        detail:
          "AutoAds AI has not read this store's products. Sync to pull them in — nothing " +
          "about your campaigns or ads changes.",
        polling: false,
        busy: false,
      };
  }
}

/**
 * ABSENCE IS ABSENCE. A count nobody recorded is not zero products — "unset is
 * never zero" applied to the one number this panel shows.
 */
function countSentence(count: number | null): string {
  if (count === null || count === undefined) {
    return "The last sync finished. The product count was not recorded.";
  }
  if (count === 0) {
    return "No products came back — this store has none AutoAds AI can use in an ad yet.";
  }
  return `${count} product${count === 1 ? "" : "s"} available.`;
}
