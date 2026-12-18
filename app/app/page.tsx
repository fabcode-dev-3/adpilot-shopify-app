import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { toWorkspaceView } from "@/lib/ui/workspace-view";
import { loadWorkspaceSetup } from "@/lib/ui/workspace-setup";
import { buildRecommendations } from "@/lib/ui/recommendations";
import { connectionProblems } from "@/lib/ui/connection-problems";
import { liveHref } from "@/lib/ui/live-routes";
import { readWorkerStatus } from "@/lib/queue/heartbeat";
import { storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { listPipelines } from "@/lib/db/repo/pipelines";
import { listMetaPipelines } from "@/lib/db/repo/meta-pipelines";
import { listCampaigns } from "@/lib/db/repo/campaigns";
import { listMetaCampaigns } from "@/lib/db/repo/meta-campaigns";
import { listAuditForWorkspace } from "@/lib/db/repo/audit";
import { hostOf } from "@/components/ui/format";
import { SetupSteps } from "@/components/polaris/SetupSteps";
import { CapabilityList } from "@/components/polaris/CapabilityList";
import { StatTile } from "@/components/polaris/StatTile";
import { ConnectionHealthBanner } from "@/components/polaris/ConnectionHealthBanner";
import { RecommendationList } from "@/components/polaris/RecommendationList";
import { ActivityFeed } from "@/components/polaris/ActivityFeed";
import { metaObjectiveOptions } from "@/lib/meta-ads/objectives";
import { BuildList } from "@/components/campaigns/BuildList";
import { FirstCampaignWelcome } from "@/components/campaigns/FirstCampaignWelcome";
import { shouldShowWelcome, welcomeOptions } from "@/lib/ui/first-campaign";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";
import { META_ADS_ENABLED } from "@/lib/ui/features";

export const dynamic = "force-dynamic";

// ─────────────────────────────────────────────────────────────────────────────
// THE DASHBOARD (Phase 6, completed in Phase 7), the store's home. Ported from
// ../adpilot-saas/app/(dashboard)/workspaces/[id]/page.tsx and rebuilt in Polaris.
//
// The areas, in the order a merchant needs them: connection health, what state setup is
// in, the counts, what to do next, what this store can build, and what happened recently.
//
// THE FIGURES ARE COUNTS OF DOCUMENTS THIS APP WROTE. The page performs no Google or Meta
// read (a page load never spends), so it shows no impressions, clicks or cost and does
// not pretend otherwise.
//
// Phase 7 added what Phase 6 held back until its pages existed: the "Create campaign" and
// "All campaigns" actions, the first-campaign welcome, the list of builds (BuildList, rows
// variant), the "Open reports" link and the "{n} more" link to Optimization — as in the SaaS.
// Meta build links still go through lib/ui/live-routes.ts until Phase 8 adds their pages.
//
// Kept from Phase 4: the worker banner, when queued work cannot run.
// ─────────────────────────────────────────────────────────────────────────────

export default async function AppHome({ searchParams }: { searchParams: Promise<PageSearchParams> }) {
  const sp = await searchParams;
  const session = await requirePageSession("/app", sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl("/app", sp));
    return (
      <s-page heading="AutoAds AI">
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
  const view = toWorkspaceView(workspace);

  const [{ setup, googleView, metaView, google, meta }, pipelines, metaPipelines, campaigns, metaCampaigns, audit, worker] =
    await Promise.all([
      loadWorkspaceSetup(workspace),
      listPipelines(workspaceId),
      META_ADS_ENABLED ? listMetaPipelines(workspaceId) : Promise.resolve([]),
      listCampaigns(workspaceId),
      META_ADS_ENABLED ? listMetaCampaigns(workspaceId) : Promise.resolve([]),
      listAuditForWorkspace(workspaceId, 12),
      // Application-wide state, not tenant data: no shop is named or counted.
      readWorkerStatus(),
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
    metaPipelines: metaPipelines.map((pipeline) => ({ _id: pipeline._id, name: pipeline.name, stage: pipeline.stage })),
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

  const availableTypes = setup.capabilities.filter((capability) => capability.available);
  const openBuilds =
    pipelines.filter((pipeline) => pipeline.stage !== "launched").length +
    metaPipelines.filter((pipeline) => pipeline.stage !== "launched").length;
  const launchedCount = campaigns.length + metaCampaigns.length;
  const failedBuilds =
    pipelines.filter((pipeline) => pipeline.stage === "launch_failed").length +
    metaPipelines.filter((pipeline) => pipeline.stage === "launch_failed").length;
  const requiredCount = recommendations.filter((item) => item.impact === "blocking").length;
  const allTypesAvailable = availableTypes.length === setup.capabilities.length;
  const googleCanBuild = availableTypes.some((capability) => capability.platform === "google");
  const nextHref = liveHref(setup.nextAction?.href);

  return (
    <s-page heading={view.name ?? "AutoAds AI"}>
      <AssistantPageButton />
      <s-button slot="primary-action" variant="primary" href="/app/campaigns/new">
        Create campaign
      </s-button>
      <s-button slot="secondary-actions" href="/app/campaigns">
        All campaigns
      </s-button>

      {worker.state !== "running" ? (
        <s-banner tone="warning" heading="Background work is paused">
          <s-paragraph>
            {worker.state === "not_running"
              ? "AutoAds AI's background worker is not running right now. Pressing Sync products still reads your catalogue directly. Campaign launches and image generation will wait and start automatically when the worker is back. Nothing has been lost."
              : "AutoAds AI's background queue is not reachable right now. Product syncs, campaign launches and image generation cannot start until it is. Please try again later."}
          </s-paragraph>
        </s-banner>
      ) : null}

      <s-section>
        <s-stack gap="small-300">
          <s-stack direction="inline" gap="small-300" alignItems="center">
            <s-badge tone={setup.ready ? "success" : "warning"}>{setup.ready ? "Ready to build" : "Setup incomplete"}</s-badge>
            <s-badge tone="neutral">{hostOf(storeWebsiteUrl(workspace))}</s-badge>
            <s-badge tone="neutral">
              {availableTypes.length} of {setup.capabilities.length} campaign types available
            </s-badge>
          </s-stack>
          <s-text color="subdued">
            {setup.ready
              ? "Everything required is connected. Add an optional connection to unlock more campaign types."
              : META_ADS_ENABLED
                ? "Connect Google Ads or Meta Ads to start building campaigns — either one is enough."
                : "Connect Google Ads to start building campaigns."}
          </s-text>
        </s-stack>
      </s-section>

      {/* User decision 2026-12-07: the dashboard does not show the Meta connection banner
          (Meta is optional, and its state is shown in Settings and on the Campaigns page).
          Google problems still show here. */}
      <ConnectionHealthBanner
        problems={connectionProblems(workspaceId, { google: googleView, meta: metaView }).filter(
          (problem) => problem.platform !== "meta",
        )}
      />

      {/* The setup gate: a full card until required setup is done. */}
      {!setup.ready ? (
        <s-section heading="Finish setup to start building">
          <s-stack gap="base">
            <s-paragraph>
              Your store&apos;s details and website come from Shopify, so they are already done. Then connect the platform
              you want to advertise on: Google Ads{META_ADS_ENABLED ? " for Google campaigns, Meta Ads for Meta campaigns" : ""}. Merchant Center is
              optional, and needed only for Shopping and Performance Max.
            </s-paragraph>
            <s-text color="subdued">
              {setup.requiredDone} of {setup.requiredTotal} required steps complete
            </s-text>
            <SetupSteps steps={setup.steps} />
            {setup.nextAction && nextHref ? (
              <s-box>
                <s-button variant="primary" href={nextHref}>
                  {setup.nextAction.label}
                </s-button>
              </s-box>
            ) : null}
          </s-stack>
        </s-section>
      ) : null}

      {setup.attention.map((item) => (
        <s-banner key={item.title} tone="warning" heading={item.title}>
          <s-paragraph>{item.detail}</s-paragraph>
          <s-button slot="secondary-actions" href={item.href}>
            Open settings
          </s-button>
          <AskAssistantButton />
        </s-banner>
      ))}

      {shouldShowWelcome({
        ready: setup.ready,
        pipelines: pipelines.length,
        metaPipelines: metaPipelines.length,
        campaigns: campaigns.length,
        metaCampaigns: metaCampaigns.length,
      }) ? (
        <FirstCampaignWelcome options={welcomeOptions(setup.capabilities)} />
      ) : null}

      {/* Counts. Every one is a count of something this app wrote. */}
      <s-section heading="At a glance">
        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(200px, 1fr))" gap="base">
          <StatTile
            label="Campaign types available"
            value={`${availableTypes.length} of ${setup.capabilities.length}`}
            detail={
              allTypesAvailable
                ? "Every type this store supports is available."
                : `${setup.capabilities.length - availableTypes.length} more need an optional connection.`
            }
          />
          <StatTile
            label="Builds in progress"
            value={`${openBuilds}`}
            detail={
              failedBuilds > 0
                ? `${failedBuilds} launch failed.`
                : openBuilds === 0
                  ? "No unfinished campaigns."
                  : "Drafts, keyword and copy stages — resumable where you left them."
            }
          />
          <StatTile
            label="Launched campaigns"
            value={`${launchedCount}`}
            detail="Created on the platform by AutoAds AI. Each one was created paused."
          />
          <StatTile
            label="Things to do"
            value={`${recommendations.length}`}
            detail={
              requiredCount > 0
                ? `${requiredCount} required.`
                : recommendations.length === 0
                  ? "Nothing outstanding that AutoAds AI can see."
                  : "Setup gaps, unfinished campaigns and unlockable campaign types."
            }
          />
        </s-grid>
      </s-section>

      <s-section heading="Campaigns">
        <s-stack gap="base">
          <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="base" alignItems="center">
            <s-text color="subdued">Builds are work in progress; launched campaigns exist on the platform.</s-text>
            <s-link href="/app/campaigns">View all</s-link>
          </s-grid>
          <BuildList
            variant="rows"
            pipelines={pipelines.slice(0, 4).map((pipeline) => ({
              id: pipeline._id,
              name: pipeline.name,
              platform: "google" as const,
              type: pipeline.campaignType,
              objective: pipeline.objective,
              stage: pipeline.stage,
              budgetDailyMicros: pipeline.budgetDailyMicros,
              createdAt: pipeline.createdAt,
              landingPageUrl: pipeline.landingPageUrl ?? null,
              locationCode: pipeline.locationCode ?? null,
              feedLabel: pipeline.feedLabel ?? null,
              appStore: pipeline.appStore ?? null,
              appId: pipeline.appId ?? null,
            }))}
            metaPipelines={metaPipelines.slice(0, 3).map((pipeline) => ({
              id: pipeline._id,
              name: pipeline.name,
              platform: "meta" as const,
              type: "meta_ad",
              objective: pipeline.objective,
              stage: pipeline.stage,
              budgetDailyMicros: pipeline.budgetDailyMicros,
              createdAt: pipeline.createdAt,
              landingPageUrl: pipeline.landingPageUrl ?? null,
              locationCode: pipeline.locationCode ?? null,
            }))}
            googleCurrency={google?.currencyCode ?? null}
            metaCurrency={meta?.currencyCode ?? null}
            metaObjectives={metaObjectiveOptions()}
            emptyState={
              <s-stack gap="small-200">
                <s-text type="strong">No campaigns yet</s-text>
                <s-text color="subdued">
                  {googleCanBuild
                    ? "Start with a Search campaign — it needs nothing beyond the Google Ads account you already connected."
                    : setup.ready && META_ADS_ENABLED
                      ? "Start with a Meta campaign — it needs nothing beyond the Meta ad account and Page you already connected."
                      : META_ADS_ENABLED
                        ? "Connect Google Ads or Meta Ads, and you can build your first campaign."
                        : "Connect Google Ads, and you can build your first campaign."}
                </s-text>
                <s-box>
                  {setup.ready ? (
                    <s-button variant="primary" href="/app/campaigns/new">
                      Create your first campaign
                    </s-button>
                  ) : (
                    <s-button href="/app/setup">Finish setup first</s-button>
                  )}
                </s-box>
              </s-stack>
            }
          />
        </s-stack>
      </s-section>

      <s-section heading="Performance">
        <s-stack gap="base">
          <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="base" alignItems="center">
            <s-text color="subdued">Impressions, clicks and cost come from confirmed platform reads only.</s-text>
            <s-button href="/app/reports">Open reports</s-button>
          </s-grid>
          <s-paragraph>
            <s-text color="subdued">
              {launchedCount === 0
                ? "Nothing has been launched from this store yet, so there is no performance data to report. AutoAds AI will not show estimated or sample figures in place of it — a number here would be a claim about your account that no read supports."
                : `${launchedCount} ${launchedCount === 1 ? "campaign launched" : "campaigns launched"}. Reports shows a day only when a read for that day was confirmed — a missing day means no read, never a zero.`}
            </s-text>
          </s-paragraph>
        </s-stack>
      </s-section>

      <s-section heading="What to do next">
        <s-stack gap="base">
          <s-text color="subdued">Derived from this store&apos;s own state — never from a benchmark or an estimate.</s-text>
          <RecommendationList recommendations={recommendations.slice(0, 4)} />
          {recommendations.length > 4 ? (
            <s-link href="/app/recommendations">{recommendations.length - 4} more</s-link>
          ) : null}
        </s-stack>
      </s-section>

      <s-section heading="Available campaign types">
        <s-stack gap="base">
          <s-text color="subdued">Checked live. An unavailable type shows the reason and the one next action.</s-text>
          <CapabilityList capabilities={setup.capabilities} />
        </s-stack>
      </s-section>

      <s-section heading="Recent activity">
        <ActivityFeed
          entries={audit.map((entry) => ({
            id: entry._id,
            action: entry.action,
            outcome: entry.outcome,
            platform: entry.platform ?? null,
            createdAt: entry.createdAt,
          }))}
        />
      </s-section>
    </s-page>
  );
}
