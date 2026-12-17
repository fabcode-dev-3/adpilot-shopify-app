import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "AutoAds AI",
};

// Root layout for the embedded admin app (CLAUDE.md §3).
//
// - App Bridge MUST be the first script and load synchronously. Phase 0b confirmed it works
//   even though Next adds its own `async` chunk scripts earlier in <head>.
// - `shopify-api-key` is the app's public client id (not a secret). The Shopify CLI provides
//   SHOPIFY_API_KEY in dev; production sets it in the environment.
// - Polaris web components come from Shopify's CDN and need no import. No CSS, no theme.
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <meta name="shopify-api-key" content={process.env.SHOPIFY_API_KEY ?? ""} />
        <script src="https://cdn.shopify.com/shopifycloud/app-bridge.js"></script>
        <script src="https://cdn.shopify.com/shopifycloud/polaris.js"></script>
      </head>
      <body>{children}</body>
    </html>
  );
}
