"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

// ─────────────────────────────────────────────────────────────────────────────
// Ported (Phase 7) from ../adpilot-saas/components/ui/DeferUntilVisible.tsx, which only the
// existing-campaign page uses, so it lives beside it. Same behaviour; the placeholder `div`
// becomes an `s-box` (its `minHeight` → `minBlockSize`).
//
// DON'T MOUNT — AND SO DON'T READ — WHAT NOBODY HAS SCROLLED TO.
//
// The existing-campaign page has tools that each make a live, metered read of the ad
// platform the moment they mount. Wrapping a tool in this defers its mount — and
// therefore its read — until it is about to be seen. Once shown it stays mounted, so
// nothing is re-read and no state is lost. Without IntersectionObserver the children are
// rendered at once, so an old browser loses the optimisation, not the feature.
// ─────────────────────────────────────────────────────────────────────────────

export function DeferUntilVisible({
  children,
  label,
  minHeight = 72,
}: {
  children: ReactNode;
  /** Said in the placeholder, so a blank gap is never unexplained. */
  label: string;
  minHeight?: number;
}) {
  const ref = useRef<HTMLElementTagNameMap["s-box"] | null>(null);
  const [visible, setVisible] = useState(
    () => typeof window !== "undefined" && typeof IntersectionObserver === "undefined",
  );

  useEffect(() => {
    if (visible) return;
    const node = ref.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "300px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible]);

  if (visible) return <>{children}</>;

  return (
    <s-box ref={ref} minBlockSize={`${minHeight}px`} padding="base" border="base" borderRadius="base">
      <s-text color="subdued">{label} — loads when you scroll here</s-text>
    </s-box>
  );
}
