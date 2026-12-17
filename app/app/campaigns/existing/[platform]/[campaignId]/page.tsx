import { notFound, redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { readExistingHeader } from "@/lib/campaigns/existing-reads";
import { ExistingCampaignWorkspace } from "@/components/campaigns/ExistingCampaignWorkspace";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

export const dynamic = "force-dynamic";

// A campaign that already exists on the connected ad account, on its own page (Phase 7).
// Ported from the SaaS `app/(dashboard)/workspaces/[id]/campaigns/existing/[platform]/[campaignId]/page.tsx`.
// The header is read LIVE once when the page opens (nothing is stored); the platform id
// comes from the URL but is only ever used against THIS store's own connected account, so
// another store's id is "not found". Changed only where the conversion forces it: the
// workspace comes from the verified session (S3); PageHeader → `s-page`, Alert → `s-banner`.
export default async function ExistingCampaignPage({
  params,
  searchParams,
}: {
  params: Promise<{ platform: string; campaignId: string }>;
  searchParams: Promise<PageSearchParams>;
}) {
  const { platform, campaignId } = await params;
  if ((platform !== "google" && platform !== "meta") || !/^\d{1,32}$/.test(campaignId)) notFound();

  const path = `/app/campaigns/existing/${platform}/${campaignId}`;
  const sp = await searchParams;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Campaign">
        <s-banner tone="critical" heading="AutoAds AI could not connect to your store">
          <s-paragraph>
            {result.reason === "not_configured"
              ? "The app is not fully configured. Nothing was changed in your store."
              : "Shopify did not complete the connection. Reload the page to try again. Nothing was changed in your store."}
          </s-paragraph>
        </s-banner>
      </s-page>
    );
  }

  const workspaceId = result.workspace._id;
  const read = await readExistingHeader(workspaceId, platform, campaignId);
  if (!read.ok && read.notFound) notFound();

  return (
    <s-page heading={read.ok ? read.header.name : "Campaign"}>
      <AssistantPageButton />
      <s-link slot="breadcrumb-actions" href="/app/campaigns">
        Campaigns
      </s-link>
      <s-stack gap="base">
        <s-text color="subdued">
          {`Already on your ${platform === "google" ? "Google Ads" : "Meta"} account. Read live when this page opens; nothing is stored.`}
        </s-text>
        {read.ok ? (
          <ExistingCampaignWorkspace
            platform={platform}
            campaignId={campaignId}
            initialStatus={read.header.status}
            typeLabel={read.header.typeLabel}
            initialBudgetMicros={read.header.dailyBudgetMicros}
            budgetShared={read.header.budgetShared}
            currencyCode={read.header.currencyCode}
          />
        ) : (
          <s-banner tone="critical" heading="This campaign could not be read">
            <s-paragraph>{read.message} This is not a finding about the campaign — nothing was assumed.</s-paragraph>
            <AskAssistantButton />
          </s-banner>
        )}
      </s-stack>
    </s-page>
  );
}
