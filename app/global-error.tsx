"use client";

import { CRASH_STEPS, ErrorPanel } from "@/components/polaris/ErrorPanel";

// The LAST RESORT: this replaces the root layout, so it must bring its own <html>/<body> and
// load Polaris itself (a `<title>` element instead of `metadata`, which an error boundary cannot
// export). It only appears if the root layout itself throws, which is rare — but the alternative
// is Next's bare "Application error" page with no way out. App Bridge is not loaded here: its
// API key is server-side configuration the client cannot read, and this screen only needs
// Polaris, a reload, and a link.
export default function GlobalError({
  error,
  unstable_retry,
}: {
  error: Error & { digest?: string };
  unstable_retry: () => void;
}) {
  return (
    <html lang="en">
      <head>
        <title>AutoAds AI</title>
        <script async src="https://cdn.shopify.com/shopifycloud/polaris.js"></script>
      </head>
      <body>
        <ErrorPanel
          pageHeading="AutoAds AI could not start"
          heading="AutoAds AI could not load"
          steps={CRASH_STEPS}
          reference={error.digest ?? null}
          onRetry={unstable_retry}
        >
          AutoAds AI ran into an unexpected problem while starting. Nothing was launched or changed on your
          Google or Meta ad accounts.
        </ErrorPanel>
      </body>
    </html>
  );
}
