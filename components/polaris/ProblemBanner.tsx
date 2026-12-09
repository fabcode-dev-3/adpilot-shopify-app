"use client";

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
import { friendlyNextStep, nextStepHref } from "@/lib/ui/friendly-errors";
import { liveHref } from "@/lib/ui/live-routes";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// The SaaS `Alert` + `AlertExtras` as one Polaris `s-banner` (Phase 7, PLAN.md §5).
//
// It shows the server's own message UNCHANGED, and beneath it — for a warning or a
// critical banner — one plain "What to do" sentence from `friendlyNextStep`, with a link
// when there is a real page to go to. It never rewrites or hides what the server said.
//
// CHANGED: the SaaS read the rendered text back from the DOM (`innerText`) to find the
// next step. Here the caller passes the message as `message` (a string), so the next step
// is computed from the same text without touching the DOM. Content that is not a plain
// message (a list, a link) goes in `children` and gets no derived step.
// Phase 9: a warning or critical banner also gets "Ask the assistant what this means"
// (`AskAssistantButton`), as every SaaS danger/warning Alert did through `AlertExtras`.
// ─────────────────────────────────────────────────────────────────────────────

export type ProblemTone = "info" | "success" | "warning" | "critical";

export function ProblemBanner({
  tone = "critical",
  heading,
  message,
  children,
  actions,
  onDismiss,
}: {
  tone?: ProblemTone;
  heading?: string;
  /** The server's message, as text. Used for the "What to do" line. */
  message?: string | null;
  children?: ReactNode;
  /** Polaris buttons, rendered in the banner's secondary-actions slot. */
  actions?: ReactNode;
  /** When given, the banner can be dismissed. */
  onDismiss?: () => void;
}) {
  const pathname = usePathname();
  const askable = tone === "critical" || tone === "warning";
  const step = askable ? friendlyNextStep(message ?? null) : null;
  const href = step ? liveHref(nextStepHref(step, pathname)) : null;

  return (
    <s-banner tone={tone} heading={heading} dismissible={onDismiss ? true : undefined} onDismiss={onDismiss}>
      <s-stack gap="small-200">
        {message ? <s-paragraph>{message}</s-paragraph> : null}
        {children}
        {step ? (
          <s-paragraph>
            <s-text type="strong">What to do: </s-text>
            {step.hint}
            {href && step.action ? (
              <>
                {" "}
                <s-link href={href}>{step.action.label}</s-link>
              </>
            ) : null}
          </s-paragraph>
        ) : null}
      </s-stack>
      {actions}
      {askable ? <AskAssistantButton text={heading && message ? `${heading}: ${message}` : (message ?? undefined)} /> : null}
    </s-banner>
  );
}
