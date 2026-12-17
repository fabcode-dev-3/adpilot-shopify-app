import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { loadWorkspaceSetup } from "@/lib/ui/workspace-setup";
import { loadStatsView } from "@/lib/google-ads/stats/view";
import { listOptimizerRuns } from "@/lib/db/repo/optimizer";
import { CampaignStatusBar } from "@/components/campaigns/CampaignStatusBar";
import { StatsWorkspace } from "@/components/campaigns/stats/StatsWorkspace";
import { DEFAULT_WINDOW } from "@/lib/google-ads/stats/window";
import { CAMPAIGN_TYPE_LABELS, OBJECTIVE_LABELS, formatMicros, NO_VALUE } from "@/components/ui/format";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

export const dynamic = "force-dynamic";

/**
 * CAMPAIGN STATS — one launched Google campaign's performance (Phase 7).
 * Ported from the SaaS `app/(dashboard)/workspaces/[id]/campaigns/[campaignId]/stats/page.tsx`.
 * Changed only where the conversion forces it: the workspace comes from the verified session
 * (S3) instead of a URL id; PageHeader → `s-page` with a breadcrumb and the back link as a
 * secondary action; Alert → `s-banner`; EmptyState → an `s-section` with the same wording.
 *
 * ── TENANCY IS RESOLVED HERE, BEFORE ANYTHING IS READ ──
 *
 * The workspace is the verified session's, and every read below is a repository function
 * taking `workspaceId` first. A campaign id belonging to another store is simply not found —
 * the id is never an authorization check (invariant 3).
 *
 * ── NOTHING ON THIS PAGE LOAD CALLS GOOGLE ── (§3.6.5). Refreshing is a button.
 *
 * ── A CAMPAIGN THAT NEVER LAUNCHED IS NOT AN ERROR ── It is a build, with a stated next step.
 */
export default async function CampaignStatsPage({
  params,
  searchParams,
}: {
  params: Promise<{ campaignId: string }>;
  searchParams: Promise<PageSearchParams>;
}) {
  const { campaignId } = await params;
  const path = `/app/campaigns/${campaignId}/stats`;
  const sp = await searchParams;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Campaign stats">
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
  const view = await loadWorkspaceSetup(workspace);
  const currency = view.google?.currencyCode ?? null;

  // THE SAME LOADER THE STATS ROUTE CALLS, so the figures the server renders
  // and the figures a window change fetches are produced by one implementation.
  const loaded = await loadStatsView(workspaceId, campaignId, DEFAULT_WINDOW);

  if (!loaded) {
    return (
      <s-page heading="Campaign stats">
        <s-link slot="breadcrumb-actions" href="/app/campaigns">
          Campaigns
        </s-link>
        <s-section heading="That campaign was not found">
          <s-stack gap="base">
            <s-paragraph>
              It may have been deleted, or it belongs to a different store. Your campaign list has everything this
              store has launched.
            </s-paragraph>
            <s-box>
              <s-button href="/app/campaigns">Back to campaigns</s-button>
            </s-box>
          </s-stack>
        </s-section>
      </s-page>
    );
  }

  const { campaign, view: statsView, objective, targetCostMicros } = loaded;

  // `ranAt` IS SENT AS AN ISO STRING, not as a Date — a `Date` crossing the boundary is
  // where a server and a browser in different locales start disagreeing about the same row.
  const runs = (await listOptimizerRuns(workspaceId, campaign._id)).map((run) => ({
    id: String(run._id),
    ranAt: new Date(run.ranAt).toISOString(),
    windowFrom: run.windowFrom,
    windowTo: run.windowTo,
    daysWithData: run.daysWithData,
    impressions: run.impressions ?? null,
    clicks: run.clicks ?? null,
    costMicros: run.costMicros ?? null,
    conversions: run.conversions ?? null,
    actionTaken: run.actionTaken,
    findingCount: run.findingCount,
    criticalCount: run.criticalCount,
    summary: run.summary,
    findingTitles: [...run.findingTitles],
  }));

  return (
    <s-page heading="Campaign stats">
      <AssistantPageButton />
      <s-link slot="breadcrumb-actions" href="/app/campaigns">
        Campaigns
      </s-link>
      <s-button slot="secondary-actions" href={`/app/pipelines/${campaign.pipelineId}`}>
        Back to the campaign
      </s-button>

      <s-stack gap="large">
        <s-stack gap="small-200">
          <s-text color="subdued">
            {`${campaign.campaignName} — performance from confirmed reads of your Google Ads account.`}
          </s-text>
          <s-stack direction="inline" gap="small-200">
            <s-badge tone="neutral">{CAMPAIGN_TYPE_LABELS[campaign.campaignType] ?? campaign.campaignType}</s-badge>
            <s-badge tone="neutral">{OBJECTIVE_LABELS[objective] ?? objective}</s-badge>
            <s-badge tone="neutral">{formatMicros(campaign.budgetDailyMicros, currency)} / day</s-badge>
            <s-badge tone="neutral">
              Target {targetCostMicros ? formatMicros(targetCostMicros, currency) : NO_VALUE}
            </s-badge>
          </s-stack>
        </s-stack>

        {/* THE CAMPAIGN'S OWN STATUS, from the last CONFIRMED read — the same component
            the overview uses, so the two screens can never disagree. */}
        <CampaignStatusBar
          campaignId={campaign._id}
          status={campaign.localStatus}
          confirmedAt={campaign.statusConfirmedAt ? new Date(campaign.statusConfirmedAt).toISOString() : null}
          dailyBudgetMicros={campaign.budgetDailyMicros}
        />

        <s-banner tone="info" heading="How to read these figures">
          <s-paragraph>
            Every number here comes from a day AutoAds AI successfully read from Google Ads. A missing day means the read
            did not happen — never that the campaign had no activity. Nothing is estimated, interpolated or filled in,
            and a period is never totalled as though absent days were zeros.
          </s-paragraph>
        </s-banner>

        <StatsWorkspace
          campaignId={campaign._id}
          objective={objective}
          targetCostMicros={targetCostMicros}
          initialDays={DEFAULT_WINDOW}
          initialData={statsView}
          initialRuns={runs}
        />
      </s-stack>
    </s-page>
  );
}
