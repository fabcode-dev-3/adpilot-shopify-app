// ─────────────────────────────────────────────────────────────────────────────
// WHERE A GENERATION RUN ACTUALLY SPENT ITS TIME. **PURE** (bar the clock).
//
// ── WHY THIS EXISTS ──
//
// "Regeneration takes two minutes and fails" is not a diagnosable statement, and
// neither is a guess about which call is slow. Every model call in the pipeline
// now records its own duration and outcome, the run returns them, and the route
// logs the summary. The next time this is slow, the answer is in the log rather
// than in somebody's reasoning about the code.
//
// ── WHAT IS RECORDED, AND WHAT IS NOT ──
//
// A LABEL, a duration, whether it succeeded and — on failure — the CLASSIFIED
// code. Never a prompt, never a reply, never a fragment of either. The Anthropic
// client's own rule is that nothing in it logs anything, because a prompt
// carries the merchant's business facts; this keeps that rule by recording only
// facts about the CALL, never about its content.
// ─────────────────────────────────────────────────────────────────────────────

export interface StageTiming {
  /** What ran. A fixed label, never interpolated with merchant data. */
  stage: string;
  ms: number;
  ok: boolean;
  /** The classified failure code, when it failed. Never a provider message. */
  code?: string;
}

export interface RunTimings {
  stages: StageTiming[];
  totalMs: number;
  /** How many model calls the run actually made. The number that matters most. */
  calls: number;
}

/**
 * Collects stage timings for one run.
 *
 * Deliberately not a global: two runs in one process must not share a
 * collector, and a module-level singleton is how one workspace's timings end up
 * attributed to another's request.
 */
export class RunClock {
  private readonly stages: StageTiming[] = [];
  private readonly startedAt = Date.now();

  /** Times one awaited operation, recording its outcome either way. */
  async time<T>(stage: string, run: () => Promise<T>, ok: (value: T) => boolean, code?: (value: T) => string | undefined): Promise<T> {
    const began = Date.now();
    try {
      const value = await run();
      this.stages.push({
        stage,
        ms: Date.now() - began,
        ok: ok(value),
        ...(code?.(value) ? { code: code(value) } : {}),
      });
      return value;
    } catch (err) {
      // A THROW IS STILL A TIMING. Losing it would make the one call that broke
      // the run the only call with no record.
      this.stages.push({ stage, ms: Date.now() - began, ok: false, code: "threw" });
      throw err;
    }
  }

  /** Records a stage that was measured elsewhere. */
  add(timing: StageTiming): void {
    this.stages.push(timing);
  }

  result(): RunTimings {
    return {
      stages: [...this.stages],
      totalMs: Date.now() - this.startedAt,
      calls: this.stages.length,
    };
  }
}

/**
 * One line summarising a run, for the server log.
 *
 * Fixed labels and numbers only — safe to write to a log that is not the
 * merchant's, which is the whole reason the content is excluded.
 */
export function summariseTimings(timings: RunTimings): string {
  const parts = timings.stages.map(
    (stage) => `${stage.stage}=${stage.ms}ms${stage.ok ? "" : `!${stage.code ?? "failed"}`}`,
  );
  return `calls=${timings.calls} total=${timings.totalMs}ms ${parts.join(" ")}`;
}
