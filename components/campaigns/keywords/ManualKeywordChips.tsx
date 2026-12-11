"use client";

import { useState } from "react";
import { BoundedScrollBox } from "@/components/polaris/BoundedScrollBox";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/keywords/
// ManualKeywordChips.tsx. Same props, same window, same copy. Changed only where the
// conversion forces it: each chip is an `s-clickable-chip` with Polaris's own remove
// control (`removable` + `onRemove`) instead of a span and a lucide X button, and the
// two text buttons are `s-button variant="tertiary"`. The SaaS's 12rem (192px) scroll box is an
// `s-scroll-box`.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * How many chips are rendered before the list is windowed.
 *
 * A merchant may paste 5,000 keywords, and 5,000 chips is 5,000 spans plus 5,000
 * buttons — re-reconciled on every keystroke in the textarea above, because the
 * chip list is derived from that text rather than stored separately. That is enough
 * to make typing visibly stutter, which is a worse outcome than not seeing every
 * chip at once.
 *
 * So the window is a DEFAULT, not a cap: the exact total is always stated, and
 * "Show all" renders the rest for anyone who wants it. Nothing is hidden from the
 * run — every parsed keyword is submitted whether or not it has a chip on screen.
 */
export const CHIP_RENDER_WINDOW = 300;

interface Props {
  keywords: string[];
  duplicates: number;
  onRemove: (keyword: string) => void;
  onClearAll: () => void;
}

/**
 * The detected-keyword list for manual entry: a total count, a removable chip per
 * keyword, and Clear All.
 *
 * Renders nothing when there is nothing detected, so the caller needs no guard.
 */
export function ManualKeywordChips({
  keywords,
  duplicates,
  onRemove,
  onClearAll,
}: Props) {
  const [showAll, setShowAll] = useState(false);

  if (keywords.length === 0) return null;

  const windowed = !showAll && keywords.length > CHIP_RENDER_WINDOW;
  const shown = windowed ? keywords.slice(0, CHIP_RENDER_WINDOW) : keywords;
  const hidden = keywords.length - shown.length;

  return (
    <s-stack gap="small-200">
      <s-stack direction="inline" gap="small-200" alignItems="center" justifyContent="space-between">
        {/* The TOTAL, always — the window below never changes this number, and a
            count that tracked what happened to be rendered would be a lie about
            what is going to be analyzed. */}
        <s-text type="strong">
          {keywords.length.toLocaleString()} {keywords.length === 1 ? "keyword" : "keywords"}
          {duplicates > 0 ? (
            <s-text color="subdued">
              {" "}
              · {duplicates.toLocaleString()} duplicate
              {duplicates === 1 ? "" : "s"} removed
            </s-text>
          ) : null}
          {windowed ? (
            <s-text color="subdued"> · showing first {CHIP_RENDER_WINDOW.toLocaleString()}</s-text>
          ) : null}
        </s-text>
        <s-stack direction="inline" gap="small-200" alignItems="center">
          {keywords.length > CHIP_RENDER_WINDOW ? (
            <s-button variant="tertiary" onClick={() => setShowAll((v) => !v)}>
              {showAll
                ? `Show first ${CHIP_RENDER_WINDOW.toLocaleString()}`
                : `Show all ${keywords.length.toLocaleString()}`}
            </s-button>
          ) : null}
          <s-button variant="tertiary" tone="critical" onClick={onClearAll}>
            Clear All
          </s-button>
        </s-stack>
      </s-stack>
      <BoundedScrollBox height={192} scroll={shown.length > 40} label="Detected keywords">
        <s-stack direction="inline" gap="small-300">
          {shown.map((kw) => (
            <s-clickable-chip
              key={kw}
              removable
              onRemove={() => onRemove(kw)}
            >
              {kw}
            </s-clickable-chip>
          ))}
        </s-stack>
      </BoundedScrollBox>
      {hidden > 0 ? (
        <s-paragraph color="subdued">
          {hidden.toLocaleString()} more not shown — all {keywords.length.toLocaleString()} will be
          analyzed. Use <s-text type="strong">Show all</s-text> to review or remove them.
        </s-paragraph>
      ) : null}
    </s-stack>
  );
}
