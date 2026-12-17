// ─────────────────────────────────────────────────────────────────────────────
// WHAT HAPPENED TO A GENERATION RUN. **PURE — no clock it reaches for, no I/O.**
//
// ── THE BUG THIS EXISTS TO CLOSE ──
//
// `GET /creative/variants` returned the variant ROWS and nothing else. Rows are
// written by `recordVariants`, which runs inside the WORKER — so an empty list
// meant every one of these, indistinguishably:
//
//   1. the job is sitting in Redis and NOTHING IS CONSUMING IT (no worker);
//   2. the job was claimed and is still running;
//   3. the job FAILED — provider down, cost ceiling, unreadable reply;
//   4. nothing was ever asked for.
//
// So the screen said "refresh in a moment" forever, because nothing it could
// fetch would ever have told it otherwise. Case 1 is the reported one: a 202
// proves the job reached Redis, and the total absence of rows — including the
// BLOCKED ones, which are persisted before any refusal — proves the handler
// never reached the database.
//
// ── THE SIGNAL THAT TELLS THEM APART ──
//
// `JobRun` is written by the worker's CLAIM, and for a copy generation its
// `jobKey` IS the batch id. That makes the four cases readable:
//
//   no row, recently enqueued  → queued, and worth waiting for
//   no row, and it has been a while → NOBODY IS CONSUMING THE QUEUE
//   status `claimed`           → a worker has it
//   status `failed`/`refused`  → it ran and did not produce variants
//   status `succeeded`         → it ran; the rows are the answer
//
// The second line is the one that matters: a job nothing ever claims leaves no
// trace at all, and "no trace" is exactly what an idle deployment looks like.
// Naming it is the difference between a merchant waiting forever and a merchant
// being told the background worker is not running.
//
// ── `now` AND `enqueuedAt` ARE ARGUMENTS ──
//
// The "it has been a while" threshold is the only judgement here, and a clock
// this module reached for would make it untestable — the same rule
// `validateAdSetPlan` follows.
// ─────────────────────────────────────────────────────────────────────────────

export type GenerationState =
  /** Asked for, not yet picked up, and recently enough to be normal. */
  | "queued"
  /** Asked for, still unclaimed, long enough that something is wrong. */
  | "not_started"
  /** A worker has it. */
  | "running"
  /** It ran and produced usable variants. */
  | "ready"
  /** It ran, and every variant was refused by the grounding check. */
  | "all_blocked"
  /** It ran and failed, or was refused before it spent. */
  | "failed"
  /** Nothing has been asked for. */
  | "idle";

/**
 * How long a job may sit unclaimed before that is a finding rather than a wait.
 *
 * A running worker claims within a second or two of the enqueue, so thirty
 * seconds is generous by more than an order of magnitude. Too short and a busy
 * worker gets reported as absent; too long and a merchant stares at a spinner
 * for the exact failure this is meant to name.
 */
export const UNCLAIMED_GRACE_MS = 30_000;

/** The `JobRun` fields this needs, structurally — see the module's own rule. */
export interface GenerationRunRow {
  status: string;
  failureKind?: string | null;
  attempt?: number | null;
  finishedAt?: Date | null;
}

export interface GenerationStatus {
  state: GenerationState;
  /** One short line for a badge. */
  label: string;
  /** What is happening and, when something is wrong, what to do about it. */
  detail: string;
  /** True while it is worth asking again. The client stops polling on false. */
  polling: boolean;
}

export function describeGenerationStatus(input: {
  /** The claim row for this batch, when the worker has created one. */
  run: GenerationRunRow | null;
  /** Rows already written for this pipeline. */
  counts: { proposed: number; blocked: number; selected: number };
  /** When the client asked. `null` means no run is being tracked. */
  enqueuedAt: Date | null;
  now: Date;
}): GenerationStatus {
  const { run, counts, enqueuedAt, now } = input;
  const hasProposals = counts.proposed > 0 || counts.selected > 0;

  // ── nothing is being tracked ────────────────────────────────────────────
  if (!enqueuedAt) {
    if (hasProposals) {
      return {
        state: "ready",
        label: "Options ready",
        detail: "Choose one to fill the ad in, or write your own.",
        polling: false,
      };
    }
    if (counts.blocked > 0) {
      return {
        state: "all_blocked",
        label: "Nothing usable was written",
        detail: blockedDetail(counts.blocked),
        polling: false,
      };
    }
    return {
      state: "idle",
      label: "No options yet",
      detail: "Ask AutoAds AI to write some, or write the ad yourself.",
      polling: false,
    };
  }

  // ── the worker has not touched it ───────────────────────────────────────
  if (!run) {
    const waited = now.getTime() - enqueuedAt.getTime();
    if (waited < UNCLAIMED_GRACE_MS) {
      return {
        state: "queued",
        label: "Queued",
        detail: "Waiting for a worker to pick this up.",
        polling: true,
      };
    }
    return {
      state: "not_started",
      label: "This never started",
      detail:
        "The request was accepted but nothing has picked it up, which usually means the " +
        "background worker is not running on this deployment. Nothing was spent and " +
        "nothing about your ad has changed — your own copy still works.",
      polling: false,
    };
  }

  // ── a worker has it ─────────────────────────────────────────────────────
  if (run.status === "claimed") {
    return {
      state: "running",
      label: "Writing…",
      detail: "AutoAds AI is writing options from what it read on your site.",
      polling: true,
    };
  }

  if (run.status === "failed" || run.status === "refused") {
    return {
      state: "failed",
      label: "This did not finish",
      detail: `${describeFailure(run.failureKind ?? null)} Nothing about your ad has changed.`,
      polling: false,
    };
  }

  // ── it succeeded; the rows are the answer ───────────────────────────────
  if (hasProposals) {
    return {
      state: "ready",
      label: "Options ready",
      detail: "Choose one to fill the ad in, or write your own.",
      polling: false,
    };
  }
  if (counts.blocked > 0) {
    return {
      state: "all_blocked",
      label: "Every option was refused",
      detail: blockedDetail(counts.blocked),
      polling: false,
    };
  }

  // Succeeded with no rows at all. Not a state the generator can reach — it
  // writes before it reports — so it is reported as a failure rather than as
  // an empty success, which would read as "nothing to write about you".
  return {
    state: "failed",
    label: "This did not finish",
    detail:
      "The run reported success but wrote nothing, which should not happen. Nothing about " +
      "your ad has changed. Try again, and tell support if it repeats.",
    polling: false,
  };
}

/**
 * EVERY VARIANT BLOCKED IS THE APP WORKING, and the wording says so.
 *
 * The grounding check refuses a claim it cannot trace to a fact the merchant
 * supplied (D60), and nothing here weakens that to make options appear. What a
 * merchant needs is the REASON and the way out, which is more facts or their
 * own words — not a quieter check.
 */
function blockedDetail(blocked: number): string {
  return (
    `AutoAds AI wrote ${blocked} option${blocked === 1 ? "" : "s"} and refused ${blocked === 1 ? "it" : "them all"}: ` +
    "each made a claim it could not trace back to anything on your site. They are listed " +
    "below with the reason. Add the missing facts, or write the ad yourself — nothing about " +
    "your ad has changed."
  );
}

/**
 * The classified failure, in the merchant's words.
 *
 * The codes are the queue's own (`lib/queue/retry.ts`). An unrecognised one is
 * described as unknown rather than guessed at — the same rule the platform
 * error classifiers follow: a code nobody has seen is NAMED, never diagnosed.
 */
export function describeFailure(kind: string | null): string {
  switch (kind) {
    case "cost_ceiling":
      return "This workspace has reached its AI spending limit for now, so the run stopped.";
    case "provider_unavailable":
      return "The AI service could not be reached.";
    case "not_authorized":
      return (
        "AutoAds AI refused the request — usually because there was nothing about your " +
        "business to write from."
      );
    case "rate_limited":
      return "Too many requests were made in a short time, so this one was stopped.";
    case "timeout":
      return "The run took too long and was stopped.";
    case null:
      return "It stopped without a recorded reason.";
    default:
      return `It stopped with the code "${kind}".`;
  }
}
