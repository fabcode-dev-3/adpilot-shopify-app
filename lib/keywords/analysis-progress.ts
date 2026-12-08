import { ANALYZE_BATCH_SIZE } from "./analyze-batch";
import { estimateAnalysis } from "./manual-keywords";

// ─────────────────────────────────────────────────────────────────────────────
// HOW LONG IS THIS GOING TO TAKE. **PURE — no clock, no I/O.**
//
// The clock is READ BY THE CALLER and passed in. That is what makes every rule
// below testable: "elapsed" is an argument, not a `Date.now()` this module
// reaches for, so the awkward cases — no progress yet, a finished run, a run
// that somehow reports more done than it started with — are ordinary unit tests
// rather than something you wait for.
//
// ── WHY A WALL-CLOCK ETA RATHER THAN THE UP-FRONT ESTIMATE ──
//
// `estimateAnalysis` in `manual-keywords.ts` gives a range BEFORE anything runs,
// from a per-keyword rate. It is the right thing to show when the merchant is
// deciding whether to press the button. It is the wrong thing to keep showing
// afterwards: once batches are completing, the run's OWN pace is a better
// predictor than any constant, and a figure that never moves while a progress
// count does reads as broken.
//
// So: the range up front, the measured projection once there is something to
// measure. The reference does the same thing, and its projection is the same
// expression — elapsed × (1 − done/total) ÷ (done/total).
//
// ── IT IS NEVER SHOWN BEFORE THE FIRST BATCH LANDS ──
//
// With `done: 0` the fraction is zero and the projection is infinite. Showing
// "∞" or falling back to a made-up number would both be worse than showing
// nothing, so this returns null and the caller shows the count alone.
// ─────────────────────────────────────────────────────────────────────────────

/** Below this, a countdown is noise rather than information. */
export const ETA_FLOOR_MS = 10_000;

/**
 * A duration a merchant can read.
 *
 * Seconds below a minute, minutes-and-seconds above it, and a floor so a run
 * about to finish says "< 10 sec" rather than counting down 9, 8, 7 — which
 * invites watching it instead of leaving.
 */
export function formatEta(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < ETA_FLOOR_MS) return "< 10 sec";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `~${seconds} sec`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest > 0 ? `~${minutes} min ${rest} sec` : `~${minutes} min`;
}

export interface AnalysisProgress {
  /** Keywords classified so far. */
  done: number;
  /** Keywords in the run. */
  total: number;
  /** Fraction complete, 0–1. */
  fraction: number;
  /** Batches of `ANALYZE_BATCH_SIZE` still to run, at least 0. */
  batchesLeft: number;
  /** Projected time remaining, or null when there is nothing to project from. */
  remainingMs: number | null;
  /** `remainingMs` as a sentence fragment, or null. */
  etaLabel: string | null;
}

/**
 * Where a run has got to, and how much longer it looks like taking.
 *
 * `done` and `total` come from the ANALYZE ROUTE'S OWN COUNTS, never from
 * counting batches on the client. A client that counted its own requests would
 * drift the moment a batch was claimed by something else, resumed after a
 * reload, or released as stale — and the number on screen would disagree with
 * the table underneath it.
 */
export function analysisProgress(input: {
  done: number;
  total: number;
  elapsedMs: number;
}): AnalysisProgress {
  const total = Math.max(0, Math.floor(input.total));
  // Clamped both ways: a `done` above `total` would give a negative projection,
  // and both are read from a server response this module does not control.
  const done = Math.min(total, Math.max(0, Math.floor(input.done)));
  const fraction = total > 0 ? done / total : 0;
  const batchesLeft = Math.ceil((total - done) / ANALYZE_BATCH_SIZE);

  const elapsed = Number.isFinite(input.elapsedMs) ? Math.max(0, input.elapsedMs) : 0;

  // No progress yet, or none left: nothing to project FROM, and nothing to
  // project. Both are null rather than 0 — "we don't know" and "no time left"
  // are different, and only one of them should print a countdown.
  const remainingMs =
    fraction > 0 && fraction < 1 ? (elapsed * (1 - fraction)) / fraction : null;

  return {
    done,
    total,
    fraction,
    batchesLeft: Math.max(0, batchesLeft),
    remainingMs,
    etaLabel: remainingMs === null ? null : formatEta(remainingMs),
  };
}

/**
 * The whole progress line, or null before a run has started.
 *
 * One sentence, because it replaces itself several times a minute and a
 * multi-line block that reflows on every batch is harder to read than a number
 * that moves.
 */
export function describeAnalysisProgress(progress: AnalysisProgress): string {
  const counted = `${progress.done.toLocaleString("en-US")} of ${progress.total.toLocaleString("en-US")} classified`;
  if (progress.total === 0) return "Nothing to analyze.";
  if (progress.done >= progress.total) return `${counted} — finishing up.`;

  const batches =
    progress.batchesLeft === 1
      ? "1 batch left"
      : `${progress.batchesLeft} batches left`;

  return progress.etaLabel
    ? `${counted} · ${batches} · ${progress.etaLabel} remaining`
    : `${counted} · ${batches}`;
}

// ── the button, and the sentence beside it before anything runs ──────────────

export const ANALYZE_CTA_IDLE = "Analyze Keywords";
export const ANALYZE_CTA_RUNNING = "Analyzing Keywords…";

/**
 * What the Analyze button says.
 *
 * One definition, because the label and the disabled state are decided in the
 * same place: a button that still reads "Analyze Keywords" while a run is in
 * flight is a button a merchant presses again.
 */
export function analyzeCtaLabel(running: boolean): string {
  return running ? ANALYZE_CTA_RUNNING : ANALYZE_CTA_IDLE;
}

/**
 * The up-front estimate, over what is left to classify.
 *
 * A RANGE, and labelled as a guide rather than a deadline — it comes from a
 * per-keyword rate, not from this run. The measured projection replaces it the
 * moment a batch lands, because by then the run's own pace is the better
 * predictor. Null below one keyword, where there is nothing to estimate.
 */
export function describeAnalysisEstimate(unclassified: number): string | null {
  const estimate = estimateAnalysis(unclassified);
  if (!estimate) return null;
  const count = Math.floor(unclassified).toLocaleString("en-US");
  return (
    `Usually about ${estimate.label} for ${count} ` +
    `${unclassified === 1 ? "keyword" : "keywords"} — a rough upper guide, not a deadline. ` +
    "Once it starts, the remaining time is recalculated from measured speed."
  );
}
