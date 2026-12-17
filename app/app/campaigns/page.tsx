import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { loadWorkspaceSetup } from "@/lib/ui/workspace-setup";
import { ConnectionHealthBanner } from "@/components/polaris/ConnectionHealthBanner";
import { connectionProblems } from "@/lib/ui/connection-problems";
import { listPipelines } from "@/lib/db/repo/pipelines";
import { listMetaPipelines } from "@/lib/db/repo/meta-pipelines";
import { metaObjectiveOptions } from "@/lib/meta-ads/objectives";
import { listCampaigns } from "@/lib/db/repo/campaigns";
import { listMetaCampaigns } from "@/lib/db/repo/meta-campaigns";
import { BuildList } from "@/components/campaigns/BuildList";
import { LaunchedTable } from "@/components/campaigns/LaunchedTable";
import { ExistingCampaignsPanel } from "@/components/campaigns/ExistingCampaignsPanel";
import { RemovedCampaignList } from "@/components/campaigns/RemovedCampaignList";
import { CampaignFilters } from "@/components/campaigns/CampaignFilters";
import { filterRows, isFiltering, matchesName, platformAllowed, readCampaignFilter } from "@/components/campaigns/campaign-filter";
import { partitionLaunched, type LaunchedRow } from "@/components/campaigns/launched-rows";
import { campaignRowName } from "@/lib/google-ads/campaign-name";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";
import { META_ADS_ENABLED } from "@/lib/ui/features";

export const dynamic = "force-dynamic";

/**
 * Campaigns (Phase 7). Ported from the SaaS `app/(dashboard)/workspaces/[id]/campaigns/page.tsx`.
 * Changed only where the conversion forces it: the workspace comes from the verified session
 * (S3) instead of a URL id, so there is no "not found" case; PageHeader → `s-page` with its
 * primary action, the count badges → one line of `s-badge`s, SectionHeader → `s-section`,
 * EmptyState → an `s-section` paragraph with the same title, wording and action.
 *
 * TWO LISTS, AND THE DISTINCTION MATTERS.
 *
 *   · BUILDS are AutoAds AI's own work in progress. They exist only here and cost
 *     nothing; deleting one changes nothing on the ad platform.
 *   · LAUNCHED CAMPAIGNS exist on Google or Meta. Their status is what our last
 *     confirmed platform call recorded — NOT a live read, which is why the note
 *     is rendered on the page rather than paraphrased away.
 *
 * No performance figures appear here. This page performs no platform read.
 *
 * ── THE THREE SECTIONS, AND WHY THE THIRD EXISTS ──
 *
 * A campaign Google has confirmed is REMOVED is neither in progress nor a
 * campaign to manage. It has its own section with the one action that is useful.
 * The split reads `localStatus`, which only a completed Google read ever writes;
 * NOTHING HERE DECIDES that a campaign was deleted, and `unknown` stays `unknown`.
 */
export default async function CampaignsPage({
  searchParams,
}: {
  searchParams: Promise<PageSearchParams>;
}) {
  const path = "/app/campaigns";
  const sp = await searchParams;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Campaigns">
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

  // SEARCH + PLATFORM, read from the URL. Filtering changes only what is LISTED:
  // the header counts below still describe the whole store.
  const filter = readCampaignFilter(await searchParams);
  const filtering = isFiltering(filter);

  const workspace = result.workspace;
  const workspaceId = workspace._id;
  const view = await loadWorkspaceSetup(workspace);
  const { setup } = view;

  const [pipelines, metaPipelines, campaigns, metaCampaigns] = await Promise.all([
    listPipelines(workspaceId),
    META_ADS_ENABLED ? listMetaPipelines(workspaceId) : Promise.resolve([]),
    listCampaigns(workspaceId),
    META_ADS_ENABLED ? listMetaCampaigns(workspaceId) : Promise.resolve([]),
  ]);

  const openPipelines = pipelines.filter((pipeline) => pipeline.stage !== "launched");
  const openMetaPipelines = metaPipelines.filter((pipeline) => pipeline.stage !== "launched");

  // The build's own name, as a fallback for a campaign whose stored name is
  // nothing but the `[pipeline …]` marker. Better than showing the merchant a UUID.
  const pipelinesById = new Map(pipelines.map((pipeline) => [pipeline._id, pipeline]));

  const launchedRows: LaunchedRow[] = [
    ...campaigns.map((campaign) => ({
      id: campaign._id,
      // THE MARKER IS STRIPPED FOR DISPLAY ONLY, and once Google has confirmed
      // the campaign removed the BUILD's current name wins — every control on
      // that row acts on the build, and it is the build that relaunches.
      // `campaign.campaignName` is the name really on the account and the
      // reconcile finds the campaign by it, so it is read here and never
      // rewritten.
      name: campaignRowName({
        storedCampaignName: campaign.campaignName,
        buildName: pipelinesById.get(campaign.pipelineId)?.name,
        removed: campaign.localStatus === "removed",
      }),
      platform: "google" as const,
      type: campaign.campaignType,
      status: campaign.localStatus,
      statusConfirmedAt: campaign.statusConfirmedAt ?? null,
      launchedAt: campaign.launchedAt,
      budgetLabel: {
        micros: campaign.budgetDailyMicros,
        currency: view.google?.currencyCode ?? null,
      },
      pipelineId: campaign.pipelineId,
      // Carried ONLY for a confirmed-removed campaign, because that is the only
      // state whose settings can still be changed — and the only state where
      // changing them does anything, since the next relaunch builds from them.
      editable:
        campaign.localStatus === "removed"
          ? (() => {
              const build = pipelinesById.get(campaign.pipelineId);
              return build
                ? {
                    name: build.name,
                    objective: build.objective,
                    budgetDailyMicros: build.budgetDailyMicros,
                    landingPageUrl: build.landingPageUrl ?? null,
                    locationCode: build.locationCode ?? null,
                  }
                : null;
            })()
          : null,
    })),
    ...metaCampaigns.map((campaign) => ({
      id: campaign._id,
      name: campaignRowName({
        storedCampaignName: campaign.campaignName,
        // A LAUNCHED Meta build is not editable — the route refuses both verbs
        // for one, and there is no Meta reconcile to confirm a removal and
        // reopen them — so there is no second name to prefer and nothing to
        // drift. A DRAFT Meta build is editable, on the In progress list.
        buildName: null,
        removed: false,
      }),
      platform: "meta" as const,
      type: "meta_ad",
      status: campaign.localStatus,
      statusConfirmedAt: campaign.statusConfirmedAt ?? null,
      launchedAt: campaign.launchedAt,
      budgetLabel: {
        minorUnits: campaign.budgetDailyMinorUnits,
        currency: campaign.currencyCode,
      },
      pipelineId: campaign.metaPipelineId,
    })),
  ];

  const { active: allActiveRows, removed: allRemovedRows } = partitionLaunched(launchedRows);
  const activeRows = filterRows(allActiveRows, filter);
  const removedRows = filterRows(allRemovedRows, filter);
  const shownGooglePipelines = platformAllowed("google", filter)
    ? openPipelines.filter((p) => matchesName(p.name, filter.query))
    : [];
  const shownMetaPipelines = platformAllowed("meta", filter)
    ? openMetaPipelines.filter((p) => matchesName(p.name, filter.query))
    : [];

  const createAction: ReactNode = setup.ready ? (
    <s-button variant="primary" href="/app/campaigns/new">
      Create campaign
    </s-button>
  ) : (
    <s-button href="/app/setup">Finish setup</s-button>
  );

  return (
    <s-page heading="Campaigns">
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
            Builds are AutoAds AI&apos;s work in progress. Launched campaigns exist on the ad platform and were created
            paused.
          </s-text>
          <s-stack direction="inline" gap="small-200">
            <s-badge tone="neutral">{openPipelines.length + openMetaPipelines.length} in progress</s-badge>
            <s-badge tone="neutral">{allActiveRows.length} launched</s-badge>
            {/* Only when there is something to attend to — a permanent "0 need
                attention" is a counter people learn to stop reading. */}
            {allRemovedRows.length > 0 ? (
              <s-badge tone="warning">{allRemovedRows.length} need attention</s-badge>
            ) : null}
          </s-stack>
        </s-stack>

        <ConnectionHealthBanner problems={connectionProblems(workspaceId, { google: view.googleView, meta: view.metaView })} />

        {!setup.ready ? (
          <s-banner tone="info" heading="This store is not ready to create campaigns yet">
            <s-paragraph>
              {setup.nextAction?.description ?? "A connected and chosen Google Ads account is the only requirement."}
            </s-paragraph>
            <s-button slot="secondary-actions" href="/app/setup">
              Finish setup
            </s-button>
          </s-banner>
        ) : null}

        <CampaignFilters filter={filter} />

        {/* ── builds in progress ─────────────────────────────────────────── */}
        <s-section heading="In progress">
          <s-stack gap="base">
            <s-text color="subdued">
              Resumable. Each one opens at the step it stopped at, and no step can drag a later one backwards.
            </s-text>
            <BuildList
              pipelines={shownGooglePipelines.map((pipeline) => ({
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
              metaPipelines={shownMetaPipelines.map((pipeline) => ({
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
              googleCurrency={view.google?.currencyCode ?? null}
              metaCurrency={view.meta?.currencyCode ?? null}
              metaObjectives={metaObjectiveOptions()}
              emptyState={
                <s-box padding="base" border="base" borderRadius="base">
                  <s-stack gap="small-200">
                    <s-text type="strong">{filtering ? "No campaigns in progress match" : "Nothing in progress"}</s-text>
                    <s-text color="subdued">
                      {filtering
                        ? "Nothing in progress matches this search. Clear it to see everything."
                        : setup.ready
                        ? "Start a campaign and it will appear here until it is launched. A draft costs nothing and can be abandoned safely."
                        : "Once this store has a connected Google Ads account you can create your first campaign."}
                    </s-text>
                    <s-box>{createAction}</s-box>
                  </s-stack>
                </s-box>
              }
            />
          </s-stack>
        </s-section>

        {/* ── launched ──────────────────────────────────────────────────── */}
        <s-section heading="Launched">
          <s-stack gap="base">
            <s-text color="subdued">
              Created on the ad platform by AutoAds AI. Status is as of the last confirmed platform call.
            </s-text>
            {activeRows.length === 0 ? (
              <s-box padding="base" border="base" borderRadius="base">
                <s-stack gap="small-200">
                  <s-text type="strong">
                    {filtering
                      ? "No launched campaigns match"
                      : removedRows.length > 0
                      ? "No campaigns are currently live from this store"
                      : "No campaigns launched from this store yet"}
                  </s-text>
                  <s-text color="subdued">
                    {filtering
                      ? "Nothing launched matches this search. Clear it to see everything."
                      : removedRows.length > 0
                      ? "Every campaign launched from this store has since been removed in Google Ads. They are below, and each one can be relaunched as a new campaign."
                      : "When you launch a campaign, AutoAds AI creates it paused on the platform after a validation pass — so nothing spends until you resume it in Google Ads" + (META_ADS_ENABLED ? " or Meta" : "") + "."}
                  </s-text>
                </s-stack>
              </s-box>
            ) : (
              <>
                <LaunchedTable rows={activeRows} />
                {/* The note the API returns with these lists, rendered rather than
                    paraphrased — it is the reason the statuses above are safe to show. */}
                <s-text color="subdued">
                  Campaign status is as of the last confirmed platform call, not a live read. {META_ADS_ENABLED ? "Google and Meta are" : "Google is"} the
                  authority on whether a campaign is serving right now. Open a campaign and press{" "}
                  <s-text type="strong">Refresh status</s-text> to re-read it.
                </s-text>
              </>
            )}
          </s-stack>
        </s-section>

        {/* ── already on the ad accounts ────────────────────────────────── */}
        <s-section heading="Already on your ad accounts">
          <s-stack gap="base">
            <s-text color="subdued">
              Campaigns that exist on {META_ADS_ENABLED ? "Google Ads or Meta" : "Google Ads"}, including ones AutoAds AI did not create. Read live when this
              page opens; open one to manage it. Nothing is stored.
            </s-text>
            <ExistingCampaignsPanel
              googleReady={Boolean(view.google?.customerId)}
              metaReady={Boolean(view.meta?.adAccountId)}
              filter={filter}
            />
          </s-stack>
        </s-section>

        {/* ── removed on the platform ───────────────────────────────────── */}
        {removedRows.length > 0 ? (
          <s-section heading="Needs attention">
            <s-stack gap="base">
              <s-text color="subdued">
                Confirmed removed in Google Ads, so nothing is spending. Removal is permanent there — relaunching
                creates a new campaign from the keywords and ad copy approved now.
              </s-text>
              <RemovedCampaignList rows={removedRows} />
            </s-stack>
          </s-section>
        ) : null}
      </s-stack>
    </s-page>
  );
}
