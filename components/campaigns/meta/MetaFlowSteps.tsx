import type { MetaFlowStep, MetaFlowStepId } from "./meta-flow";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 8) from ../adpilot-saas/components/campaigns/meta/MetaFlowSteps.tsx.
// Same export, same props (`steps`, `current`) minus `className` (Polaris-only UI). Changed
// only in markup: the `<nav>`/`<ol>` rail of Tailwind cards → an `s-grid` that wraps its cards
// (`repeat(auto-fit, minmax(10.5rem, 1fr))`, so the rail never scrolls sideways and no card
// is the one that always breaks); each card is an `s-box` (an `s-clickable` with the step's
// href when it has a screen, dimmed text and no link when it has none); the numbered circle →
// a `check-circle` icon when done or a `Step N` badge; "You are here" → an info `s-badge`
// that sits in its own wrapping row under the title so it never squeezes it.
//
// THE FLOW RAIL, rendered on every screen in the flow.
//
// It renders `metaFlowSteps`' answer and decides nothing: which steps exist,
// their order and whether each is done all live in `./meta-flow.ts`, which is a
// `.ts` precisely so a test can load it. A component that re-derived "done"
// would eventually disagree with the page that computed it.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The rail.
 *
 * `current` is the step the merchant is ON, which is a different thing from the
 * first unfinished one: somebody who goes back to the ad set from the ad is on
 * the ad set, and highlighting the ad instead would be telling them they are
 * somewhere they are not.
 */
export function MetaFlowSteps({
  steps,
  current,
}: {
  steps: MetaFlowStep[];
  current: MetaFlowStepId;
}) {
  return (
    <s-box accessibilityLabel="Meta campaign steps">
      <s-grid gridTemplateColumns="repeat(auto-fit, minmax(10.5rem, 1fr))" gap="small-200">
        {steps.map((step, index) => {
          const active = step.id === current;
          // ── THE BADGE WRAPS; THE TITLE DOES NOT GET SQUEEZED ────────
          // The number and the title are one unit that keeps its own line,
          // and the "You are here" badge drops beneath them when there is not
          // room beside — the graceful version of the same layout.
          const body = (
            <s-stack gap="small-200">
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  {step.done ? (
                    <s-icon type="check-circle" tone="success" size="small" />
                  ) : (
                    <s-badge tone={active ? "info" : "neutral"}>{String(index + 1)}</s-badge>
                  )}
                  <s-text type="strong" color={step.href ? "base" : "subdued"}>
                    {step.label}
                  </s-text>
                </s-stack>
                {active ? <s-badge tone="info">You are here</s-badge> : null}
              </s-stack>
              <s-text color="subdued">{step.hint}</s-text>
            </s-stack>
          );

          return (
            <s-box
              key={step.id}
              border="base"
              borderRadius="base"
              background={active ? "subdued" : "transparent"}
            >
              {/* A step with no screen is dimmed and is NOT a link — see `meta-flow.ts`. */}
              {step.href ? (
                <s-clickable href={step.href} padding="small-200" borderRadius="base">
                  {body}
                </s-clickable>
              ) : (
                <s-box padding="small-200">{body}</s-box>
              )}
            </s-box>
          );
        })}
      </s-grid>
    </s-box>
  );
}
