"use client";

import type { ReactNode } from "react";

// ─────────────────────────────────────────────────────────────────────────────
// ONE ERROR SCREEN, in Polaris, for every "this page crashed" case (`app/error.tsx`,
// `app/app/error.tsx`, `app/global-error.tsx`, `app/not-found.tsx`).
//
// WHY (found live, 2026-12-11): the app had NO error pages at all, so any crash showed Next's
// bare default — a white screen with one technical line and no way out. This says, in order:
// what happened, that opening a page changes nothing on the ad accounts, what to try (each as a
// button), and a reference to quote.
//
// THE ERROR'S OWN MESSAGE IS NEVER SHOWN. In development Next forwards the real message and in
// production it is withheld; either way it can carry a request echo or a path. Only Next's
// `digest` (an opaque hash that matches the server log line) is shown, as the reference.
//
// "Reload page" is `location.reload()`: inside the admin it restarts this screen and fetches a
// fresh session token (the bounce flow handles an expired one). A reload cannot repair a server
// that is gone — `ConnectionWatch` says that case in its own words.
// ─────────────────────────────────────────────────────────────────────────────

export function ErrorPanel({
  pageHeading,
  heading,
  children,
  steps,
  reference,
  onRetry,
}: {
  /** The page title in the admin title bar. */
  pageHeading: string;
  /** The banner's headline: what happened, in one line. */
  heading: string;
  /** One or two sentences under the headline. */
  children: ReactNode;
  /** What to try, in order. */
  steps: string[];
  /** Next's opaque error digest — quoted to support, never the message. */
  reference?: string | null;
  /** When given, a primary "Try again" button re-renders the failed part without a reload. */
  onRetry?: () => void;
}) {
  return (
    <s-page heading={pageHeading}>
      <s-section>
        <s-stack gap="base">
          <s-banner tone="critical" heading={heading}>
            <s-paragraph>{children}</s-paragraph>
          </s-banner>

          <s-stack gap="small-200">
            <s-text type="strong">What you can do</s-text>
            <s-ordered-list>
              {steps.map((step) => (
                <s-list-item key={step}>{step}</s-list-item>
              ))}
            </s-ordered-list>
          </s-stack>

          <s-stack direction="inline" gap="small-200">
            {onRetry ? (
              <s-button variant="primary" onClick={onRetry}>
                Try again
              </s-button>
            ) : null}
            <s-button variant={onRetry ? "secondary" : "primary"} onClick={() => window.location.reload()}>
              Reload page
            </s-button>
            <s-button variant="tertiary" href="/app">
              Go to the dashboard
            </s-button>
          </s-stack>

          {reference ? <s-text color="subdued">{`Reference for support: ${reference}`}</s-text> : null}
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const CRASH_SUMMARY =
  "AutoAds AI ran into an unexpected problem while building this page. Opening a page does not " +
  "launch or change anything on your Google or Meta ad accounts, so nothing was changed by this.";

export const CRASH_STEPS = [
  "Press Try again. A short interruption often clears on its own.",
  "If it does not, press Reload page to start this screen over.",
  "Still stuck? Go to the dashboard and come back, or contact support and quote the reference below.",
];
