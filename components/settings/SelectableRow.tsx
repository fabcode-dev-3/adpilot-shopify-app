"use client";

import type { ReactNode } from "react";

// ─────────────────────────────────────────────────────────────────────────────
// Phase 6: rebuilt in Polaris web components from the SaaS
// `components/pages/Workspace/SelectableRow.tsx`. The props and the behaviour are the
// SaaS's unchanged; only the markup is redrawn (CLAUDE.md §1). The hand-styled
// `<button>` becomes an `s-clickable` (the whole row stays the control); the brand
// colour for "selected" becomes a strong border plus a "selected" badge; the spinner is
// `s-spinner`. `s-clickable` applies no disabled styling of its own, so a disabled row's
// text is rendered subdued.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One choosable account, ad account or Page.
 *
 * Shared by both pickers so the two platforms' selection UI is identical —
 * they are the same decision, made twice, and a merchant switching between
 * them should not have to re-learn what "selected" looks like.
 *
 * SELECTION IS THE ONLY THING MARKED. The row is plain until it is chosen; a
 * list where every row is highlighted marks nothing.
 */
export function SelectableRow({
  title,
  subtitle,
  selected,
  currentlyUsed = false,
  busy = false,
  actionLabel = "Use this",
  onSelect,
  disabled = false,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  selected: boolean;
  currentlyUsed?: boolean;
  busy?: boolean;
  actionLabel?: string;
  onSelect: () => void;
  disabled?: boolean;
}) {
  return (
    <s-clickable
      onClick={() => onSelect()}
      disabled={disabled}
      border={selected ? "base strong" : "base"}
      borderRadius="base"
      padding="small base"
      background={selected ? "subdued" : "base"}
    >
      <s-grid gridTemplateColumns="1fr auto" gap="base" alignItems="center">
        <s-stack gap="none">
          {disabled && !selected ? <s-text color="subdued">{title}</s-text> : <s-text type="strong">{title}</s-text>}
          {subtitle ? <s-text color="subdued">{subtitle}</s-text> : null}
        </s-stack>

        {selected ? (
          <s-badge tone="info" icon="check">
            {currentlyUsed ? "currently used" : "selected"}
          </s-badge>
        ) : (
          // TEXT, not a Button. The whole row is already the control, and a button
          // nested inside it would split the click target.
          <s-stack direction="inline" gap="small-200" alignItems="center">
            {busy ? <s-spinner accessibilityLabel="Saving" size="base" /> : null}
            <s-text color="subdued">{busy ? "Saving…" : actionLabel}</s-text>
          </s-stack>
        )}
      </s-grid>
    </s-clickable>
  );
}
