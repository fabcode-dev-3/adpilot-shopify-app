import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { loadMerchantDetection } from "@/lib/google-merchant/load-detection";
import { MerchantCenterPicker } from "@/components/settings/MerchantCenterPicker";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Merchant Center account" };

/**
 * Choose the Merchant Center account for the SELECTED Google Ads customer.
 *
 * A server component that calls the loader directly (D24), like the Ads
 * account picker. It spends Google reads, which is why it is its own page a
 * merchant navigates to — the settings page never spends (§3.6.5).
 *
 * Ported from the SaaS `.../connections/google/merchant/page.tsx`. Changed only where
 * the conversion forces it: the workspace comes from the verified session (S3), so
 * there is no "not found" case; breadcrumbs become a link back to Settings.
 */
export default async function MerchantCenterPage({
  searchParams,
}: {
  searchParams: Promise<PageSearchParams>;
}) {
  const path = "/app/connections/google/merchant";
  const sp = await searchParams;
  const session = await requirePageSession(path, sp);
  const installed = await ensureInstalled(session);

  if (!installed.ok) {
    if (installed.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Choose a Merchant Center account">
        <s-banner tone="critical" heading="AutoAds AI could not connect to your store">
          <s-paragraph>
            {installed.reason === "not_configured"
              ? "The app is not fully configured. Nothing was changed in your store."
              : "Shopify did not complete the connection. Reload the page to try again. Nothing was changed in your store."}
          </s-paragraph>
        </s-banner>
      </s-page>
    );
  }

  const workspace = installed.workspace;
  const result = await loadMerchantDetection(workspace._id);
  const settingsHref = "/app/settings";

  return (
    <s-page heading="Choose a Merchant Center account">
      <AssistantPageButton />
      <s-link slot="breadcrumb-actions" href={settingsHref}>
        Settings
      </s-link>
      <s-stack gap="base">
        <s-paragraph>
          Optional. Only Shopping and Performance Max need one — Search campaigns work without it. The accounts below
          are read live from Google for this business&apos;s selected Ads account.
        </s-paragraph>

        {result.ok ? (
          <MerchantCenterPicker detection={result.detection} />
        ) : (
          <s-banner tone="warning" heading="Not available yet">
            <s-paragraph>{result.error}</s-paragraph>
            <s-button slot="secondary-actions" href={settingsHref}>
              Back to settings
            </s-button>
            <AskAssistantButton />
          </s-banner>
        )}
      </s-stack>
    </s-page>
  );
}
