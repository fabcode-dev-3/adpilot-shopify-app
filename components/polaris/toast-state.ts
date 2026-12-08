// ─────────────────────────────────────────────────────────────────────────────
// PURE toast + background-task logic (Phase 7). Ported from
// ../adpilot-saas/components/ui/toast-state.ts. The decisions are unchanged: each tone has
// a lifetime, a link is only ever a path inside this app, and a task is polled until it
// says done, its time budget runs out, or the screen goes away. A status read that THROWS
// counts as "still pending", never as the task failing.
//
// CHANGED: the SaaS drew its own toast stack. Here the admin's App Bridge toast shows the
// message (`useToast`), so the list helpers (push/dismiss/MAX_TOASTS) are not ported.
// ─────────────────────────────────────────────────────────────────────────────

export type ToastTone = "success" | "info" | "warning" | "danger";

export interface ToastInput {
  id?: string;
  tone: ToastTone;
  title: string;
  message?: string;
  /** Where "View" goes. Only same-origin paths are ever linked. */
  href?: string;
  /** Milliseconds until it dismisses itself; 0 means "as long as the admin allows". */
  ttl?: number;
}

/**
 * How long each tone stays. A problem stays longest: an error that vanishes while someone
 * is reading another part of the page is an error missed.
 */
export function defaultTtl(tone: ToastTone): number {
  switch (tone) {
    case "success":
      return 4_000;
    case "info":
      return 6_000;
    case "warning":
      return 10_000;
    case "danger":
      return 0;
  }
}

/**
 * App Bridge toasts always dismiss themselves, so "stay until closed" (ttl 0) becomes the
 * longest duration used anywhere here.
 */
export const LONGEST_TOAST_MS = 15_000;

export function toastDuration(input: ToastInput): number {
  const ttl = input.ttl ?? defaultTtl(input.tone);
  return ttl > 0 ? ttl : LONGEST_TOAST_MS;
}

/** A link is shown only when it is a path inside this app. */
export function safeHref(href: string | undefined): string | undefined {
  return href && href.startsWith("/") && !href.startsWith("//") ? href : undefined;
}

/** One line for the admin toast: the title, then the detail when there is one. */
export function toastText(input: ToastInput): string {
  const message = input.message?.trim();
  return message ? `${input.title}: ${message}` : input.title;
}

export type TaskCheck =
  | { state: "pending" }
  | { state: "done"; toast: ToastInput };

export interface PollOptions {
  intervalMs: number;
  /** Stop asking after this long. A task that never finishes is not polled forever. */
  maxMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Return true to stop (the screen unmounted, or the task was cancelled). */
  cancelled?: () => boolean;
}

export type PollOutcome =
  | { finished: true; toast: ToastInput }
  | { finished: false; reason: "timeout" | "cancelled" };

/**
 * Asks `check` until it says done, the time budget runs out, or it is cancelled.
 * A check that THROWS counts as "still pending" — one failed status read must not
 * be reported as the task failing; the next poll tries again.
 */
export async function pollUntilDone(check: () => Promise<TaskCheck>, options: PollOptions): Promise<PollOutcome> {
  const started = options.now();
  for (;;) {
    if (options.cancelled?.()) return { finished: false, reason: "cancelled" };
    let result: TaskCheck = { state: "pending" };
    try {
      result = await check();
    } catch {
      result = { state: "pending" };
    }
    if (result.state === "done") return { finished: true, toast: result.toast };
    if (options.now() - started >= options.maxMs) return { finished: false, reason: "timeout" };
    await options.sleep(options.intervalMs);
  }
}
