import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { loadWorkspaceSetup } from "@/lib/ui/workspace-setup";
import { buildRecommendations } from "@/lib/ui/recommendations";
import { listPipelines } from "@/lib/db/repo/pipelines";
import { listMetaPipelines } from "@/lib/db/repo/meta-pipelines";
import { listCampaigns } from "@/lib/db/repo/campaigns";
import { listMetaCampaigns } from "@/lib/db/repo/meta-campaigns";
import { RecommendationList } from "@/components/polaris/RecommendationList";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

export const dynamic = "force-dynamic";

/**
 * OPTIMIZATION (Phase 7). Ported from the SaaS `app/(dashboard)/workspaces/[id]/recommendations/page.tsx`.
 * Changed only where the conversion forces it: the workspace comes from the verified session
 * (S3); PageHeader → `s-page` with its primary action, SectionHeader → `s-section`, Alert →
 * `s-banner`; the list is the Polaris kit's RecommendationList.
 *
 * ── WHAT THIS PAGE HONESTLY IS ──
 *
 * A derived to-do list, and it says so at the top. There is no bid or budget
 * optimizer in this build: no account read, no benchmark, no model. It reports every
 * fact about this store that has a concrete next action.
 *
 * It will never say "increase your budget by 20%". Advice about a merchant's
 * money that no read supports is the same offence as a fabricated metric.
 */
export default async function RecommendationsPage({
  searchParams,
}: {
  searchParams: Promise<PageSearchParams>;
}) {
  const path = "/app/recommendations";
  const sp = await searchParams;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Optimization">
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
  const workspaceId = workspace._id;
  const { setup, googleView, metaView } = await loadWorkspaceSetup(workspace);

  const [pipelines, metaPipelines, campaigns, metaCampaigns] = await Promise.all([
    listPipelines(workspaceId),
    listMetaPipelines(workspaceId),
    listCampaigns(workspaceId),
    listMetaCampaigns(workspaceId),
  ]);

  const recommendations = buildRecommendations({
    workspaceId,
    setup,
    google: googleView,
    meta: metaView,
    pipelines: pipelines.map((pipeline) => ({
      _id: pipeline._id,
      name: pipeline.name,
      stage: pipeline.stage,
      campaignType: pipeline.campaignType,
    })),
    metaPipelines: metaPipelines.map((pipeline) => ({
      _id: pipeline._id,
      name: pipeline.name,
      stage: pipeline.stage,
    })),
    campaigns: campaigns.map((campaign) => ({
      _id: campaign._id,
      campaignName: campaign.campaignName,
      localStatus: campaign.localStatus,
    })),
    metaCampaigns: metaCampaigns.map((campaign) => ({
      _id: campaign._id,
      name: campaign.campaignName,
      localStatus: campaign.localStatus,
    })),
  });

  const groups = [
    {
      key: "blocking" as const,
      title: "Required",
      description: "These stop this store doing something it otherwise could.",
    },
    {
      key: "opportunity" as const,
      title: "Opportunities",
      description: "Nothing is broken. Each of these would unlock or finish something.",
    },
    {
      key: "informational" as const,
      title: "For information",
      description: "Worth knowing about. None of these blocks anything.",
    },
  ];

  return (
    <s-page heading="Optimization">
      <AssistantPageButton />
      <s-link slot="breadcrumb-actions" href="/app">
        Dashboard
      </s-link>
      <s-button slot="primary-action" variant="primary" href="/app/campaigns/new">
        Create campaign
      </s-button>

      <s-stack gap="large">
        <s-stack gap="small-200">
          <s-text color="subdued">
            Everything AutoAds AI can say about this store with certainty, and the one next action for each.
          </s-text>
          <s-box>
            <s-badge tone={recommendations.length === 0 ? "success" : "neutral"}>
              {recommendations.length === 0
                ? "Nothing outstanding"
                : `${recommendations.length} item${recommendations.length === 1 ? "" : "s"}`}
            </s-badge>
          </s-box>
        </s-stack>

        <s-banner tone="info" heading="How this list is produced">
          <s-paragraph>
            Every item is derived from this store&apos;s own stored state and from the same availability rules the API
            enforces. AutoAds AI has no account-level bid or budget optimizer, so it will not suggest a spend change,
            quote a benchmark, or estimate a result. When there is nothing true to say, this page says exactly that.
          </s-paragraph>
        </s-banner>

        {recommendations.length === 0 ? (
          <s-section>
            <RecommendationList recommendations={[]} />
          </s-section>
        ) : (
          groups.map((group) => {
            const items = recommendations.filter((item) => item.impact === group.key);
            if (items.length === 0) return null;
            return (
              <s-section key={group.key} heading={group.title}>
                <s-stack gap="base">
                  <s-text color="subdued">{group.description}</s-text>
                  <RecommendationList recommendations={items} />
                </s-stack>
              </s-section>
            );
          })
        )}
      </s-stack>
    </s-page>
  );
}
