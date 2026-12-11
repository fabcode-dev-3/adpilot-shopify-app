"use client";

import { CRASH_STEPS, CRASH_SUMMARY, ErrorPanel } from "@/components/polaris/ErrorPanel";

// The error screen for everything OUTSIDE `/app` (the public landing page, the privacy page,
// the OAuth launch). Embedded pages use `app/app/error.tsx`, which keeps the admin navigation.
export default function RootError({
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
