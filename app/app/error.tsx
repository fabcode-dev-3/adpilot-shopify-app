"use client";

import { CRASH_STEPS, CRASH_SUMMARY, ErrorPanel } from "@/components/polaris/ErrorPanel";

// The error screen for every embedded page. It sits INSIDE `app/app/layout.tsx`, so the admin's
// left-hand navigation stays on screen and only the page area shows the problem. Next 16 offers
// `unstable_retry` (re-fetch and re-render) as the recovery call, and `reset` only for clearing
// the state without re-fetching — the former is what "Try again" should do.
export default function AppError({
  error,
  unstable_retry,
}: {
  error: Error & { digest?: string };
  unstable_retry: () => void;
}) {
  return (
    <ErrorPanel
      pageHeading="This page could not be shown"
      heading="Something went wrong while loading this page"
      steps={CRASH_STEPS}
      reference={error.digest ?? null}
      onRetry={unstable_retry}
    >
      {CRASH_SUMMARY}
    </ErrorPanel>
  );
}
