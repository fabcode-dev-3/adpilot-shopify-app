"use client";

import { useEffect, useId, useRef, type RefObject } from "react";

// ─────────────────────────────────────────────────────────────────────────────
// THE ONE WAY a controlled `s-modal` is opened and closed in this app (2026-12-07).
//
// In App Home, App Bridge hosts `s-modal` in the ADMIN (its overlay covers the whole
// admin). Shopify's documented contract is by ID:
//   · the modal has an `id`;
//   · async app logic shows/hides it with `shopify.modal.show(id)` / `shopify.modal.hide(id)`
//     (the element's `showOverlay` / `hideOverlay` outside the admin);
//   · Cancel buttons close it natively with `commandFor={id} command="--hide"`, with NO
//     onClick that also closes it;
//   · React state follows the modal's `hide` event, whatever closed it.
//
// FOUND LIVE, TWICE:
//   1. an id-less modal closed with `hideOverlay()` never closed in the admin;
//   2. `shopify.modal.hide(id)` for a modal that was NOT showing (every modal's first
//      render; again after its own `hide` event; a Cancel that both commanded `--hide` and
//      set state) recursed inside App Bridge: "RangeError: Maximum call stack size exceeded
//      at Map.set", plus unhandled rejections from a `.catch(() => hideOverlay())` fallback.
// So this hook hides ONLY a modal it showed, exactly once, and never chains a fallback.
// ─────────────────────────────────────────────────────────────────────────────

export type ModalElement = HTMLElementTagNameMap["s-modal"];

const hasModalApi = () => typeof shopify !== "undefined" && typeof shopify.modal?.hide === "function";

function showModal(id: string, el: ModalElement | null) {
  if (hasModalApi()) void shopify.modal.show(id).catch(() => undefined);
  else el?.showOverlay?.();
}

function hideModal(id: string, el: ModalElement | null) {
  if (hasModalApi()) void shopify.modal.hide(id).catch(() => undefined);
  else el?.hideOverlay?.();
}

/** Returns the modal's id; the caller owns the ref (`useRef<ModalElement | null>(null)`). */
export function useAdminModal(
  ref: RefObject<ModalElement | null>,
  open: boolean,
  onClose: () => void,
  prefix: string,
): string {
  const id = `${prefix}-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  // The latest onClose, so the listener below never calls a stale one.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // True only while a show issued HERE has not been followed by a hide.
  const shownRef = useRef(false);

  // Whatever closed it (✕, Esc, a `--hide` command), report it once.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const handle = () => {
      if (!shownRef.current) return;
      shownRef.current = false;
      onCloseRef.current();
    };
    el.addEventListener("hide", handle);
    return () => el.removeEventListener("hide", handle);
  }, [ref]);

  // Imperative show/hide only — no state is set here. Never hides a modal that is not showing.
  useEffect(() => {
    if (open && !shownRef.current) {
      shownRef.current = true;
      showModal(id, ref.current);
    } else if (!open && shownRef.current) {
      shownRef.current = false;
      hideModal(id, ref.current);
    }
  }, [open, id, ref]);

  // A modal unmounted while SHOWING must not stay drawn in the admin. One that is not
  // showing is left alone.
  useEffect(() => {
    const el = ref.current;
    return () => {
      if (!shownRef.current) return;
      shownRef.current = false;
      hideModal(id, el);
    };
  }, [id, ref]);

  return id;
}
