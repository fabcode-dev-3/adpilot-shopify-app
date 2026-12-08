"use client";

import { useId } from "react";
import { GLOSSARY, type GlossaryId } from "@/lib/ui/glossary";

// ─────────────────────────────────────────────────────────────────────────────
// The SaaS `InfoTip` in Polaris (Phase 7, PLAN.md §5: InfoTip → `s-button icon="info"` +
// `s-popover`).
//
// Same rules as the SaaS: it is a BUTTON that opens on PRESS (click, Enter or Space), never
// on hover, so it works on touch screens and with a keyboard; its label names the term; the
// card holds the term, its meaning and an example from the one glossary
// (`lib/ui/glossary.ts`). Polaris renders the popover in the top layer, so it is never a
// block nested inside a paragraph and is never clipped by a scrolling container.
//
// Put it RIGHT AFTER the name it explains, never inside another button.
// ─────────────────────────────────────────────────────────────────────────────

export function GlossaryTip({ term }: { term: GlossaryId }) {
  const entry = GLOSSARY[term];
  const id = `glossary-${useId().replace(/:/g, "")}`;
  return (
    <>
      <s-button
        variant="tertiary"
        icon="info"
        commandFor={id}
        command="--toggle"
        accessibilityLabel={`What is ${entry.term}?`}
      />
      <s-popover id={id} maxInlineSize="320px">
        <s-box padding="base">
          <s-stack gap="small-200">
            <s-text type="strong">{entry.term}</s-text>
            <s-paragraph>{entry.meaning}</s-paragraph>
            <s-paragraph color="subdued">
              <s-text type="strong">Example: </s-text>
              {entry.example}
            </s-paragraph>
          </s-stack>
        </s-box>
      </s-popover>
    </>
  );
}
