"use client";
import { useState } from "react";
import { ConfirmModal } from "@/components/polaris/ConfirmModal";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/keywords/
// CancelRunControl.tsx. Same props, same state, same copy. Changed only where the
// conversion forces it: the SaaS `Modal` (native <dialog>) is the shared Polaris
// `ConfirmModal` (`s-modal`), and the button is an `s-button` placed in the page's
// `secondary-actions` slot, because the workspace renders this inside the `s-page`
// header beside "Continue to ad copy".
// ─────────────────────────────────────────────────────────────────────────────

/**
 * CANCEL A RUNNING UPLOAD / ANALYSIS, in the step's header beside "Continue to
 * ad copy" — the two controls that decide where the merchant goes next sit
 * together, and Cancel comes first because stopping is the earlier decision.
 *
 * It only ever ASKS first. Pressing the button opens a modal, "Do you
 * want to cancel?"; the workspace's `onConfirm` is called only from "Yes,
 * cancel", because stopping is not undoable for a request the server already
 * received. Escape, the close button and a click on the backdrop all mean "No,
 * keep going" — the safe answer is the one every accidental dismissal gives.
 *
 * Renders nothing while there is no run to cancel. The workspace gives it a `key`
 * that changes whenever a run starts or ends, so a question left open from one run
 * is never shown at the start of the next.
 */
export function CancelRunControl({
  active,
  label,
  onConfirm,
}: {
  /** True while a CSV upload, a manual save or an analysis run can be stopped. */
  active: boolean;
  /** "Cancel upload" or "Cancel analysis". */
  label: string;
  /** Stops the run. Only called after the merchant answers "Yes, cancel". */
  onConfirm: () => void;
}) {
  const [asking, setAsking] = useState(false);
  if (!active) return null;

  const analysis = label === "Cancel analysis";

  return (
    <>
      <s-button slot="secondary-actions" icon="x" onClick={() => setAsking(true)}>
        {label}
      </s-button>
      <ConfirmModal
        open={asking}
        onClose={() => setAsking(false)}
        heading="Do you want to cancel?"
        confirmLabel="Yes, cancel"
        confirmTone="critical"
        cancelLabel="No, keep going"
        onConfirm={() => {
          setAsking(false);
          onConfirm();
        }}
      >
        <s-stack gap="small-200">
          <s-paragraph>
            {analysis
              ? "Analysis stops after the batch in progress. Keywords already analyzed are kept, and you can press Analyze again to continue."
              : "The upload stops here. Keywords already saved are kept."}
          </s-paragraph>
          <s-paragraph color="subdued">
            A request AutoAds AI has already received may still finish, so a few more keywords can appear in the table below.
          </s-paragraph>
        </s-stack>
      </ConfirmModal>
    </>
  );
}
