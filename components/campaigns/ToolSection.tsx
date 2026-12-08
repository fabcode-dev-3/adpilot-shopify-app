import type { ReactNode } from "react";

// Shared chrome for the per-campaign tool cards (ad groups, ad copy, keywords…).
// Presentation only — each tool still owns its own reads and changes.
//
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/ToolSection.tsx:
// the bordered `div`s become `s-box`es; names, props and wording are unchanged.

/** The card shown after "Hide": the title and one button to bring it back. */
export function ClosedTool({ title, onOpen }: { title: string; onOpen: () => void }) {
  return (
    <s-box padding="base" border="base" borderRadius="base">
      <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="base">
        <s-text type="strong">{title}</s-text>
        <s-button variant="secondary" onClick={onOpen}>
          Show
        </s-button>
      </s-stack>
    </s-box>
  );
}

/** "There is nothing here" — stated, not left as a blank card. */
export function EmptyTool({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <s-box padding="base" border="base" borderRadius="base" background="subdued">
      <s-stack gap="small-200" alignItems="center">
        <s-text type="strong">{title}</s-text>
        {children ? <s-text color="subdued">{children}</s-text> : null}
      </s-stack>
    </s-box>
  );
}
