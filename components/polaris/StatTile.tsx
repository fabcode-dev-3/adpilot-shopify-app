import type { ReactNode } from "react";

// The stat tile (PLAN.md §5: Stat / SummaryTile → s-box with s-text + s-heading).
// UNSET IS NEVER ZERO: a value that is not known renders "—" with its reason.
export function StatTile({
  label,
  value,
  unsetReason,
  detail,
}: {
  label: string;
  value: ReactNode | null;
  /** Shown under "—" when `value` is null. */
  unsetReason?: string;
  detail?: ReactNode;
}) {
  return (
    <s-box padding="base" border="base" borderRadius="base">
      <s-stack gap="small-200">
        <s-text color="subdued">{label}</s-text>
        <s-heading>{value ?? "—"}</s-heading>
        {value === null && unsetReason ? <s-text color="subdued">{unsetReason}</s-text> : null}
        {detail ? <s-text color="subdued">{detail}</s-text> : null}
      </s-stack>
    </s-box>
  );
}
