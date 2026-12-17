import type { ReactNode } from "react";
import type { NextStep } from "@/lib/google-ads/next-step";
import { NextStepButton } from "@/components/campaigns/NextStepButton";

// Ported from the SaaS `components/campaigns/NextStepBanner.tsx` (Phase 7). Same props; the
// brand card is an `s-section` and the arrow button an `s-button` with `icon="arrow-right"`.
// `step.href` is already an `/app/...` path (lib/google-ads/next-step.ts, Phase 3).
//
// Renders the one step `nextStepFor` chose. It decides nothing itself, so what it says
// and what the rest of the page enforces cannot drift apart.
export function NextStepBanner({ step, action }: { step: NextStep; action?: ReactNode }) {
  return (
    <s-section>
      <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="base" alignItems="center">
        <s-stack gap="small-200">
          <s-text color="subdued">
            Next step · {step.position} of {step.total}
          </s-text>
          <s-heading>{step.title}</s-heading>
          <s-paragraph color="subdued">{step.detail}</s-paragraph>
        </s-stack>
        {/* A step that can be finished right here supplies its own control; every other
            step is a button to the screen that owns it. */}
        {action ?? <NextStepButton href={step.href}>{step.cta}</NextStepButton>}
      </s-grid>
    </s-section>
  );
}
