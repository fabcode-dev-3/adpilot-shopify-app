"use client";

import { useEffect, useState } from "react";

// ─────────────────────────────────────────────────────────────────────────────
// Ported from the SaaS `components/campaigns/GenerationProgress.tsx` (Phase 7). Same exports
// (`GenerationProgress`, `useElapsedSeconds`), props and wording; the markup is Polaris (the
// spinning ring becomes `s-spinner`, the box an info-toned `s-box`).
//
// WHAT AN AI RUN IS DOING, WHILE IT DOES IT.
//
// ── WHY THERE IS NO PROGRESS BAR AND NO CURRENT-STEP HIGHLIGHT ──
//
// A generation is ONE request. The server drafts in parallel batches, reviews
// the result, retries and may repair — but none of that reaches the browser
// until the response does. This component therefore cannot know which step is
// executing.
//
// It would be easy to fake: a timer walking down the list, or a percentage
// climbing to 90 and waiting. Both would be this app telling the merchant
// something nobody measured, and when a run took twice as long as the animation
// expected, the screen would sit on the last step while the server was still on
// attempt two. So the steps are shown as the WORK THIS RUN PERFORMS, all in
// flight together, with one real number beside them: seconds elapsed.
//
// That is the honest version of the same reassurance — it explains why this is
// slow, and it visibly moves, which is what distinguishes working from frozen.
//
// ── ONE COMPONENT, NOT ONE PER FEATURE ──
//
// Ad copy and ad extensions both run multi-call pipelines behind a single
// button. A second copy of this panel would be a second place for the "no fake
// progress" rule to be quietly dropped.
// ─────────────────────────────────────────────────────────────────────────────

export function GenerationProgress({
  title,
  steps,
  elapsed,
  footnote,
}: {
  title: string;
  /** The work this run performs, in the order the server performs it. */
  steps: readonly string[];
  /** Seconds actually elapsed. A measurement, never a forecast. */
  elapsed: number;
  footnote: string;
}) {
  return (
    <s-box padding="base" border="base" borderRadius="base" background="subdued" accessibilityRole="status">
      <s-stack gap="small-300">
        <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="small-300">
          <s-stack direction="inline" alignItems="center" gap="small-300">
            <s-spinner accessibilityLabel={title} size="base" />
            <s-text type="strong">{title}</s-text>
          </s-stack>
          <s-text type="strong" fontVariantNumeric="tabular-nums">
            {elapsed}s
          </s-text>
        </s-stack>

        <s-unordered-list>
          {steps.map((step) => (
            <s-list-item key={step}>{step}</s-list-item>
          ))}
        </s-unordered-list>

        <s-text color="subdued">{footnote}</s-text>
      </s-stack>
    </s-box>
  );
}

/**
 * Seconds a run has been going, or 0 when nothing is running.
 *
 * The counter is zeroed by the caller where the run STARTS, not here: resetting
 * it inside the effect would be a synchronous setState on every toggle, which
 * is the cascading-render the lint rule points at.
 */
export function useElapsedSeconds(running: boolean): [number, () => void] {
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (!running) return;
    const started = Date.now();
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [running]);

  return [elapsed, () => setElapsed(0)];
}
