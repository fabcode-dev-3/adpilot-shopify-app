import type { Metadata } from "next";
import { redirect } from "next/navigation";
import type { PageSearchParams } from "@/lib/shopify-auth/page";
import { LandingPage } from "@/components/landing/LandingPage";
import { META_ADS_ENABLED } from "@/lib/ui/features";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: META_ADS_ENABLED ? "AutoAds AI: Google and Meta ads for your Shopify store" : "AutoAds AI: Google ads for your Shopify store",
  description:
    "AutoAds AI reads your products and storefront, helps you build " +
    (META_ADS_ENABLED ? "Google Ads and Meta Ads" : "Google Ads") +
    " campaigns, checks the copy " +
    "before anything goes live, and creates every campaign paused.",
};

// THE APP URL. Two audiences reach `/`:
//
//   1. THE SHOPIFY ADMIN (the app, embedded). Shopify opens the app URL with `shop`, `host`,
//      `embedded` and `id_token` in the query string. Any of them means "the admin is loading
//      me": everything happens on /app, which verifies the session and runs ensureInstalled,
//      so this page only forwards the query string (including `id_token`, which /app verifies)
//      so the first document load arrives there intact. UNCHANGED from before the landing page.
//   2. ANYONE ELSE (a visitor, a reviewer, a merchant who typed the address). With no Shopify
//      parameters there is no session to verify and nothing to open, which used to end on a
//      blank page; they now get the public landing page (components/landing/LandingPage.tsx).
//
// THE LANDING PAGE READS NOTHING PRIVATE: only the app's public client id (already in every
// page's <meta>), an optional App Store link, and the `LANDING_STORE_ENTRY` switch.
const ADMIN_PARAMS = ["shop", "host", "embedded", "id_token"] as const;
const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

export default async function Entry({ searchParams }: { searchParams: Promise<PageSearchParams> }) {
  const sp = await searchParams;

  if (ADMIN_PARAMS.some((key) => sp[key] !== undefined)) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(sp)) if (typeof v === "string") params.set(k, v);
    const qs = params.toString();
    redirect(qs ? `/app?${qs}` : "/app");
  }

  const key = process.env.SHOPIFY_API_KEY?.trim() ?? "";
  const listing = process.env.APP_STORE_URL?.trim() ?? "";
  return (
    <LandingPage
      clientId={CLIENT_ID.test(key) ? key : null}
      // "Open AutoAds AI in your store" is for an app that is already installed. Shopify's App Store
      // rules (2.3.1) do not allow asking for a store address to INSTALL, so this can be turned
      // off with LANDING_STORE_ENTRY=off, with no other change.
      storeEntry={process.env.LANDING_STORE_ENTRY?.trim().toLowerCase() !== "off"}
      appStoreUrl={listing.startsWith("https://apps.shopify.com/") ? listing : null}
    />
  );
}
