"use client";

import { useRef, type ReactNode } from "react";
import { useAdminModal, type ModalElement } from "./useAdminModal";

// ─────────────────────────────────────────────────────────────────────────────
// A CONTROLLED Polaris `s-modal` (Phase 6, PLAN.md §5: SaaS `Modal` → `s-modal`).
//
// The SaaS modals were driven by React state (`open={confirmRemove}`), and the ported
// panels keep that state logic unchanged. Opening, closing and reporting every way it
// can close (✕, Esc, Cancel) go through `useAdminModal`, which holds the App Bridge rules
// and the two live fixes of 2026-12-07 (modal never closed; then a hide loop that blew the
// stack). Cancel closes natively with `commandFor={id} command="--hide"` and NO onClick:
// the `hide` event reports it to the parent.
// ─────────────────────────────────────────────────────────────────────────────

export function ConfirmModal({
  open,
  onClose,
  heading,
  children,
  confirmLabel,
  onConfirm,
  confirmTone,
  busy = false,
  cancelLabel = "Cancel",
}: {
  open: boolean;
  onClose: () => void;
  heading: string;
  children: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  /** `critical` for a destructive confirmation. */
  confirmTone?: "critical";
  busy?: boolean;
  cancelLabel?: string;
}) {
  const ref = useRef<ModalElement | null>(null);
  const id = useAdminModal(ref, open, onClose, "confirm-modal");

  return (
    <s-modal id={id} ref={ref} heading={heading}>
      {children}
      <s-button slot="primary-action" variant="primary" tone={confirmTone} loading={busy} onClick={() => onConfirm()}>
        {confirmLabel}
      </s-button>
      <s-button slot="secondary-actions" disabled={busy} commandFor={id} command="--hide">
        {cancelLabel}
      </s-button>
    </s-modal>
  );
}
