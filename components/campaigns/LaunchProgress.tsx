import type { ProgressStep } from "@/lib/launch-progress";

// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/LaunchProgress.tsx.
// Same props (`steps`, `title`) — the Meta launch screens (Phase 8) render it too. The SaaS's
// coloured circles and lucide icons become `s-icon` (check / alert / clock / empty circle) and
// an `s-spinner` for the active step; the status is also stated in words for screen readers.

const STATUS_WORD: Record<ProgressStep["status"], string> = {
  done: "done",
  active: "in progress",
  failed: "failed",
  waiting: "waiting",
  pending: "not started",
};

/**
 * The launch, step by step. RENDERS the steps it is given and decides nothing:
 * which step is done, active or failed comes from `lib/launch-progress.ts`,
 * which restates the stored launch state.
 */
export function LaunchProgress({ steps, title = "Launch progress" }: { steps: ProgressStep[]; title?: string }) {
  return (
    <s-box background="subdued" border="base" borderRadius="base" padding="base" accessibilityLabel={title}>
      <s-stack gap="small-200">
        <s-text type="strong" color="subdued">
          {title}
        </s-text>
        {steps.map((step) => (
          <s-stack key={step.key} direction="inline" gap="small-200" alignItems="start">
            {step.status === "done" ? (
              <s-icon type="check-circle" tone="success" />
            ) : step.status === "failed" ? (
              <s-icon type="alert-circle" tone="critical" />
            ) : step.status === "waiting" ? (
              <s-icon type="clock" tone="warning" />
            ) : step.status === "active" ? (
              <s-spinner accessibilityLabel={`${step.label} — in progress`} size="base" />
            ) : (
              <s-icon type="circle" tone="neutral" />
            )}
            <s-stack gap="none">
              <s-text type={step.status === "pending" ? "generic" : "strong"} color={step.status === "pending" ? "subdued" : "base"}>
                {step.label}
                <s-text accessibilityVisibility="exclusive">{` — ${STATUS_WORD[step.status]}`}</s-text>
              </s-text>
              {step.detail ? <s-text color="subdued">{step.detail}</s-text> : null}
            </s-stack>
          </s-stack>
        ))}
      </s-stack>
    </s-box>
  );
}
