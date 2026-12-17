import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { loadWorkspaceSetup } from "@/lib/ui/workspace-setup";
import { storeDisplayName, storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { GEO_TARGET_OPTIONS } from "@/lib/google-ads/geo";
import { metaObjectiveOptions } from "@/lib/meta-ads/objectives";
import { CreateCampaignWizard } from "@/components/campaigns/CreateCampaignWizard";
import { objectiveHint } from "@/lib/workspace/objective-hint";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";
import { META_ADS_ENABLED } from "@/lib/ui/features";

export const dynamic = "force-dynamic";

// ─────────────────────────────────────────────────────────────────────────────
// Ported from the SaaS `app/(dashboard)/workspaces/[id]/campaigns/new/page.tsx` (Phase 7).
// Changed only where the conversion forces it: the workspace comes from the verified session
// (S3) via `requirePageSession` + `ensureInstalled`, so there is no "workspace not found" case;
// the connection views come from `loadWorkspaceSetup` (the Phase 6 port of the SaaS
// `loadWorkspaceView`); the name and website are the shop's (S8); `PageHeader` → `s-page`
// with a breadcrumb back to Campaigns; the wizard gets no `workspaceId`.
//
// THE CAMPAIGN ENTRY POINT.
//
// GET NEVER SPENDS. Everything this page needs is either stored (the two
// connections) or pure (`campaignTypeOptions`, `metaObjectiveOptions`,
// `GEO_TARGET_OPTIONS`). No Google call, no Graph call — the same discipline the
// list routes follow.
//
// `?platform=` is honoured as a PRE-SELECTION only. It skips a click for someone
// arriving from a platform-specific card; it grants nothing, and every gate is
// still applied by the POST.
// ─────────────────────────────────────────────────────────────────────────────

export default async function NewCampaignPage({ searchParams }: { searchParams: Promise<PageSearchParams> }) {
  const path = "/app/campaigns/new";
  const sp = await searchParams;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Create a campaign">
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
  const { google, meta, setup } = await loadWorkspaceSetup(workspace);

  const platformParam = typeof sp.platform === "string" ? sp.platform : undefined;
  const initialPlatform =
    platformParam === "google" || (META_ADS_ENABLED && platformParam === "meta") ? platformParam : null;

  return (
    <s-page heading="Create a campaign">
      <AssistantPageButton />
      <s-link slot="breadcrumb-actions" href="/app/campaigns">
        Campaigns
      </s-link>
      <s-stack gap="base">
        <s-paragraph color="subdued">
          Pick a platform and a campaign type, set the budget and market, and AutoAds AI creates a draft campaign. Nothing
          reaches the ad platform until you launch — and a launch creates the campaign paused.
        </s-paragraph>

        {/* THE HINT IS RESOLVED HERE, and the wizard never sees the business
            type itself — it receives an objective and a sentence. That keeps §1's
            rule mechanical rather than reviewed: a component that cannot read the
            field cannot branch on it, whatever anyone later adds to it. */}
        <CreateCampaignWizard
          objectiveHint={objectiveHint(workspace.businessKind)}
          workspaceName={storeDisplayName(workspace)}
          websiteUrl={storeWebsiteUrl(workspace)}
          capabilities={setup.capabilities}
          appPromotion={setup.appPromotion}
          localStoreVisits={setup.localStoreVisits}
          youtubeReach={setup.youtubeReach}
          metaObjectives={metaObjectiveOptions({ pixelId: meta?.pixelId ?? null }).map((option) => ({
            objective: option.objective,
            label: option.label,
            availability: option.availability,
            prerequisite: option.prerequisite,
          }))}
          geoOptions={GEO_TARGET_OPTIONS.map((option) => ({
            code: option.code,
            name: option.name,
            countryCode: option.countryCode,
          }))}
          googleCurrency={google?.currencyCode ?? null}
          metaCurrency={meta?.currencyCode ?? null}
          initialPlatform={initialPlatform}
        />
      </s-stack>
    </s-page>
  );
}
