import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { loadPublicStoreKnowledge } from "@/lib/store/knowledge";
import { isFirecrawlConfigured } from "@/lib/crawl/firecrawl";
import { isAnthropicConfigured } from "@/lib/ai/anthropic";
import { storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { loadShopifySyncView } from "@/lib/ui/shopify-sync-view";
import { toShopifySyncView } from "@/lib/ui/shopify-sync-client-view";
import { toWorkspaceView } from "@/lib/ui/workspace-view";
import { loadWorkspaceSetup } from "@/lib/ui/workspace-setup";
import { connectOutcome } from "@/lib/ui/connect-outcome";
import { connectionTone, formatAdsCustomerId, merchantTone } from "@/components/settings/connection-tone";
import { StoreKnowledgePanel } from "@/components/store/StoreKnowledgePanel";
import { ShopifyProductsPanel } from "@/components/settings/ShopifyProductsPanel";
import { GoogleConnectionPanel } from "@/components/settings/GoogleConnectionPanel";
import { MetaConnectionPanel } from "@/components/settings/MetaConnectionPanel";
import { META_ADS_ENABLED } from "@/lib/ui/features";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

export const dynamic = "force-dynamic";

// ─────────────────────────────────────────────────────────────────────────────
// SETTINGS (Phase 6). Ported from ../adpilot-saas/app/(dashboard)/workspaces/[id]/settings
// and its WorkspaceSettings component. Data is loaded HERE for the first paint (D24, S12):
// every read is workspace-scoped and none calls a provider, so a page load never spends.
//
// What changed from the SaaS, and why:
//   · "Business details" (editable name + website) → "Your store", READ-ONLY: the name,
//     domain and currency come from Shopify, and the store URL is the primary domain (S8).
//   · Team → removed (Shopify staff permissions decide who can open the app, S6).
//   · Shopify connect/disconnect → the Products panel (installation is the connection, S4).
//   · Danger zone (delete this business) → the permanent UNINSTALL WARNING (S5): there is
//     no delete; uninstalling the app is the deletion, and no UI runs at that moment, so
//     the "live campaigns keep spending" warning is shown here all the time.
//   · NEW: one banner for the outcome a Google/Meta callback reported (lib/ui/connect-outcome.ts).
//
// THE OVERVIEW RE-WORDS NOTHING. Each tile carries the headline its card's state machine
// produced, coloured by the same tone helper the card uses. THE TWO PLATFORM PANELS ARE
// SIBLINGS AND NOTHING PASSES BETWEEN THEM: each gets its own connection and its own view.
// ─────────────────────────────────────────────────────────────────────────────

export default async function SettingsPage({ searchParams }: { searchParams: Promise<PageSearchParams> }) {
  const sp = await searchParams;
  const session = await requirePageSession("/app/settings", sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl("/app/settings", sp));
    return (
      <s-page heading="Settings">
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

  const workspace = result.workspace;
  const [storeKnowledge, sync, connections] = await Promise.all([
    loadPublicStoreKnowledge(workspace._id, storeWebsiteUrl(workspace), workspace.businessKind),
    loadShopifySyncView(workspace, { batchId: null, enqueuedAt: null, now: new Date() }),
    loadWorkspaceSetup(workspace),
  ]);
  const { google, meta, googleView, metaView } = connections;
  const store = toWorkspaceView(workspace);
  const outcome = connectOutcome(sp);
  const dash = "—";

  const googleChosen = google !== null && google.customerId.length > 0;
  const metaComplete = Boolean(meta?.adAccountId && meta?.pageId);
  const hasAdConnection = google !== null || (META_ADS_ENABLED && meta !== null);

  const overview = [
    {
      href: "#google-ads",
      label: "Google Ads",
      status: googleView.headline,
      tone: connectionTone({
        needsReconnect: googleView.needsReconnect,
        needsAttention: googleView.needsAttention,
        connected: googleChosen && !googleView.needsAttention,
      }),
      detail: googleChosen ? (google.accountName ?? formatAdsCustomerId(google.customerId)) : "Required for Google campaigns",
    },
    {
      href: "#google-ads",
      label: "Merchant Center",
      status: googleView.merchant.headline,
      tone: merchantTone(googleView.merchant.state),
      detail: google?.merchantCenterId ? google.merchantCenterId : "Optional · Shopping and Performance Max",
    },
    ...(!META_ADS_ENABLED ? [] : [{
      href: "#meta-ads",
      label: "Meta Ads",
      status: metaView.headline,
      tone: connectionTone({
        needsReconnect: metaView.needsReconnect,
        needsAttention: metaView.needsAttention,
        connected: metaComplete && !metaView.needsAttention,
      }),
      detail: meta?.accountName ?? meta?.adAccountId ?? "Optional · independent of Google",
    }]),
    sync.connected
      ? {
          href: "#products",
          label: "Products",
          status: sync.syncStatus.label,
          tone: sync.products.total > 0 ? ("success" as const) : ("neutral" as const),
          detail: `${sync.products.total} products · ${sync.products.available} available for ads`,
        }
      : { href: "#products", label: "Products", status: "Not imported yet", tone: "neutral" as const, detail: "From your Shopify catalogue" },
  ];

  return (
    <s-page heading="Settings">
      <AssistantPageButton />
      {outcome ? (
        <s-banner tone={outcome.tone} heading={outcome.heading}>
          <s-paragraph>{outcome.body}</s-paragraph>
          {outcome.tone === "critical" || outcome.tone === "warning" ? <AskAssistantButton /> : null}
        </s-banner>
      ) : null}

      <s-section heading="Overview">
        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(200px, 1fr))" gap="base">
          {overview.map((item) => (
            // Keyed by LABEL: two tiles jump to the same card (Merchant Center lives in Google's).
            <s-box key={item.label} padding="base" border="base" borderRadius="base">
              <s-stack gap="small-200">
                <s-link href={item.href}>{item.label}</s-link>
                <s-badge tone={item.tone}>{item.status}</s-badge>
                <s-text color="subdued">{item.detail}</s-text>
              </s-stack>
            </s-box>
          ))}
        </s-grid>
      </s-section>

      <s-section heading="Your store">
        <s-stack gap="base">
          <s-grid gridTemplateColumns="repeat(auto-fit, minmax(220px, 1fr))" gap="base">
            <s-stack gap="none">
              <s-text color="subdued">Store name</s-text>
              <s-text type="strong">{store.name ?? dash}</s-text>
            </s-stack>
            <s-stack gap="none">
              <s-text color="subdued">Shopify domain</s-text>
              <s-text type="strong">{store.shopDomain}</s-text>
            </s-stack>
            <s-stack gap="none">
              <s-text color="subdued">Storefront (ads send people here)</s-text>
              <s-text type="strong">{storeWebsiteUrl(workspace)}</s-text>
            </s-stack>
            <s-stack gap="none">
              <s-text color="subdued">Currency</s-text>
              <s-text type="strong">{store.currencyCode ?? dash}</s-text>
            </s-stack>
          </s-grid>
          <s-text color="subdued">
            These come from Shopify and are read-only here. Change them in your Shopify admin (Settings → Store details,
            and Settings → Domains for the storefront address).
          </s-text>
        </s-stack>
      </s-section>

      {/* STORE KNOWLEDGE first: reading the website needs no ad account, and everything the
          ad features later generate is grounded in it. */}
      {/* One stack with an explicit gap: the s-box anchor wrappers (Overview links jump to
          them) hide the cards from s-page's own section spacing, so without it they touch. */}
      <s-stack gap="base">
        <StoreKnowledgePanel
          initial={{
            ...storeKnowledge,
            // PRESENCE ONLY — never a key, a length or a prefix.
            configured: { crawler: isFirecrawlConfigured(), ai: isAnthropicConfigured() },
          }}
        />
        <s-box id="products">
          <ShopifyProductsPanel initial={toShopifySyncView(sync)} />
        </s-box>
        <s-box id="google-ads">
          <GoogleConnectionPanel connection={google} view={googleView} />
        </s-box>
        {META_ADS_ENABLED ? (
          <s-box id="meta-ads">
            <MetaConnectionPanel connection={meta} view={metaView} />
          </s-box>
        ) : null}
      </s-stack>
      <s-section>
        <s-paragraph>
          <s-text color="subdued">
            Each authorization is granted to this store only and encrypted at rest. Connecting or disconnecting one
            platform never changes the other, and no credential is ever shared with another store.
          </s-text>
        </s-paragraph>
      </s-section>

      {/* THE UNINSTALL WARNING (S5), permanent: no UI runs at the moment of uninstall. */}
      <s-section heading="Before you uninstall AutoAds AI">
        <s-banner tone="warning" heading="Uninstalling does not stop your ads">
          <s-stack gap="small-200">
            <s-paragraph>
              Uninstalling AutoAds AI destroys its {META_ADS_ENABLED ? "Google and Meta authorizations" : "Google authorization"} immediately. After that, AutoAds AI can no
              longer pause a campaign or change its budget.
            </s-paragraph>
            {hasAdConnection ? (
              <s-paragraph>
                <s-text type="strong">
                  Any campaign that is running keeps running and keeps spending money on {META_ADS_ENABLED ? "Google or Meta" : "Google"}. Pause anything
                  you want stopped before uninstalling — or do it later in {META_ADS_ENABLED ? "Google Ads or Meta" : "Google Ads"} directly.
                </s-text>
              </s-paragraph>
            ) : null}
            <s-paragraph>
              Your AutoAds AI data for this store is deleted when Shopify asks for it (normally 48 hours after uninstalling),
              and at the latest 25 days after. If you reinstall before then, your data is still there, but {META_ADS_ENABLED ? "Google and Meta" : "Google Ads"} must be connected again.
            </s-paragraph>
          </s-stack>
        </s-banner>
      </s-section>
    </s-page>
  );
}
