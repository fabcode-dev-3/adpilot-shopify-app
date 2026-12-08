"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";
import { useRouter } from "next/navigation";
import { pollUntilDone, safeHref, toastDuration, toastText, type TaskCheck, type ToastInput } from "./toast-state";

// ─────────────────────────────────────────────────────────────────────────────
// `useToast()` (Phase 7, PLAN.md §5: ToastProvider → `shopify.toast.show`).
//
// Same API as the SaaS hook — `notify(toast)` and `track(task)` — so ported screens keep
// their calls unchanged. The message is shown by the admin's App Bridge toast: `danger`
// and `warning` use its error style, a same-origin `href` becomes its "View" action.
// `track` polls a background task and toasts its outcome when it finishes, exactly as the
// SaaS provider did; a task already being tracked is not polled twice.
//
// Outside the admin (no `shopify` global, e.g. a test render) it is a harmless no-op.
// ─────────────────────────────────────────────────────────────────────────────

interface TrackOptions {
  /** A stable id, so tracking the same thing twice polls it once. */
  id: string;
  check: () => Promise<TaskCheck>;
  intervalMs?: number;
  maxMs?: number;
}

export interface ToastApi {
  notify: (toast: ToastInput) => void;
  track: (task: TrackOptions) => void;
}

// One set per page, shared by every screen that tracks (the SaaS provider was page-wide).
const tracking = new Set<string>();

export function useToast(): ToastApi {
  const router = useRouter();
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const notify = useCallback(
    (input: ToastInput) => {
      if (typeof shopify === "undefined" || !shopify.toast) return;
      const href = safeHref(input.href);
      shopify.toast.show(toastText(input), {
        duration: toastDuration(input),
        isError: input.tone === "danger" || input.tone === "warning",
        ...(href ? { action: "View", onAction: () => router.push(href) } : {}),
      });
    },
    [router],
  );

  const track = useCallback(
    (task: TrackOptions) => {
      if (tracking.has(task.id)) return;
      tracking.add(task.id);
      void pollUntilDone(task.check, {
        intervalMs: task.intervalMs ?? 4_000,
        maxMs: task.maxMs ?? 10 * 60_000,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: () => Date.now(),
        cancelled: () => !alive.current,
      }).then((outcome) => {
        tracking.delete(task.id);
        if (outcome.finished && alive.current) notify(outcome.toast);
      });
    },
    [notify],
  );

  return useMemo(() => ({ notify, track }), [notify, track]);
}
