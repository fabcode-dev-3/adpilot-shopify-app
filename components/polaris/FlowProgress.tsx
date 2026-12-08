// The SaaS `FlowProgress` in Polaris (Phase 7, PLAN.md §5: "Step 3 of 6" as `s-text`).
// The step names in order with the current one marked, "Step N of M", and an `s-progress`
// bar. Server-safe (no hooks).

export function FlowProgress({ steps, currentIndex }: { steps: string[]; currentIndex: number }) {
  const index = Math.min(Math.max(currentIndex, 0), steps.length - 1);
  return (
    <s-stack gap="small-200">
      <s-stack direction="inline" gap="small-200" alignItems="center">
        {steps.map((label, i) => (
          <s-stack key={label} direction="inline" gap="small-200" alignItems="center">
            {i === index ? (
              <s-badge tone="info">{label}</s-badge>
            ) : (
              <s-text color={i < index ? "base" : "subdued"}>{label}</s-text>
            )}
            {i < steps.length - 1 ? <s-icon type="chevron-right" color="subdued" size="small" /> : null}
          </s-stack>
        ))}
      </s-stack>
      <s-text color="subdued">{`Step ${index + 1} of ${steps.length}`}</s-text>
      <s-progress value={index + 1} max={steps.length} accessibilityLabel={`Step ${index + 1} of ${steps.length}`} />
    </s-stack>
  );
}
