import type { StepItem, StepStatus } from "@/lib/ui/steps";
import { liveHref } from "@/lib/ui/live-routes";

// The setup-guide checklist (PLAN.md §5: Steps → "setup-guide pattern"), rebuilt in Polaris
// from ../adpilot-saas/components/ui/Steps.tsx. Each step is a row: a status icon, the
// label (a link when its page exists), a Required/Optional badge and its detail sentence.
// REQUIRED vs OPTIONAL is rendered, never implied by ordering. An optional step that is
// not done is `skipped`: a neutral dash, not a red cross. Server-safe (no hooks).

const ICON: Record<StepStatus, { type: "check-circle" | "circle" | "alert-triangle" | "minus-circle" | "arrow-right-circle"; tone: "success" | "neutral" | "warning" | "info" }> = {
  done: { type: "check-circle", tone: "success" },
  current: { type: "arrow-right-circle", tone: "info" },
  todo: { type: "circle", tone: "neutral" },
  blocked: { type: "alert-triangle", tone: "warning" },
  skipped: { type: "minus-circle", tone: "neutral" },
};

const STATUS_LABEL: Record<StepStatus, string> = {
  done: "Done",
  current: "Next",
  todo: "To do",
  blocked: "Needs attention",
  skipped: "Not added",
};

export function SetupSteps({ steps }: { steps: StepItem[] }) {
  return (
    <s-stack gap="base">
      {steps.map((step, index) => {
        const icon = ICON[step.status];
        const href = liveHref(step.href);
        return (
          <s-grid key={step.key} gridTemplateColumns="auto 1fr" gap="small-300" alignItems="start">
            <s-icon type={icon.type} tone={icon.tone} />
            <s-stack gap="small-200">
              <s-stack direction="inline" gap="small-300" alignItems="center">
                <s-text type="strong">
                  {index + 1}. {href ? <s-link href={href}>{step.label}</s-link> : step.label}
                </s-text>
                <s-badge tone={step.requirement === "required" ? "info" : "neutral"}>
                  {step.requirement === "required" ? "Required" : "Optional"}
                </s-badge>
                <s-text color="subdued">{STATUS_LABEL[step.status]}</s-text>
              </s-stack>
              {step.detail ? <s-text color="subdued">{step.detail}</s-text> : null}
            </s-stack>
          </s-grid>
        );
      })}
    </s-stack>
  );
}
