import type { ReactNode } from "react";

// ─────────────────────────────────────────────────────────────────────────────
// A LIST THAT SCROLLS INSIDE A FIXED HEIGHT — WITHOUT SPILLING OVER THE PAGE.
//
// WHY THIS EXISTS (found live, 2026-12-11, on the Meta "Create your ad" step):
// an `s-scroll-box` given only a MAX height does NOT clip its content. Polaris renders it as an
// inner `s-box` that carries `max-block-size`, wrapping a scroll container whose own height is
// `auto`; with only a MAX the container grows to its content and the overflow is simply
// visible, so a long product list was painted OVER the fields below it. Reproduced in headless
// Chrome against the real polaris.js: a max height alone (with or without an explicit overflow)
// spills; a DEFINITE block size clips and scrolls.
//
// A definite height would leave empty space under a short list, so it is applied only when the
// caller says the list is long enough to need scrolling (`scroll`). A short list is rendered
// as is, at its natural height.
// ─────────────────────────────────────────────────────────────────────────────

export function BoundedScrollBox({
  height,
  scroll,
  label,
  children,
}: {
  /** Height in px of the scrolling window. */
  height: number;
  /** True when the list is long enough that it must scroll rather than grow. */
  scroll: boolean;
  /** Names the scroll region for assistive technology. */
  label: string;
  children: ReactNode;
}) {
  if (!scroll) return <>{children}</>;
  return (
    <s-scroll-box blockSize={`${height}px`} accessibilityLabel={label}>
      {children}
    </s-scroll-box>
  );
}
