import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { parseMetaStatsWindow } from "@/lib/meta-ads/insights";
import { loadMetaStatsView } from "@/lib/meta-ads/stats-view-load";
import { formatMinorUnits, OBJECTIVE_LABELS } from "@/components/ui/format";
import { MetaStatsRefreshButton } from "@/components/campaigns/meta-stats/MetaStatsRefreshButton";
import {
  MetaPerformanceTable,
  MetaStatsNotices,
  MetaStatsTiles,
  MetaStatsTrend,
  MetaStatsWindowPicker,
} from "@/components/campaigns/meta-stats/MetaStatsSections";
import { MetaCampaignControls } from "@/components/campaigns/meta-stats/MetaCampaignControls";
import { MetaRelaunchControl } from "@/components/campaigns/meta-stats/MetaRelaunchControl";
import { MetaBudgetControl } from "@/components/campaigns/meta-stats/MetaBudgetControl";
import { MetaAnalysisSection } from "@/components/campaigns/meta-stats/MetaAnalysisSection";
import { findMetaAnalysis, listMetaRecommendations } from "@/lib/db/repo/meta-recommendations";
import { isActionableRecommendation } from "@/lib/meta-ads/recommendation-apply";
import { formatUtc, LOCAL_STATUS_LABEL, metaCampaignDisplayName, minorUnitsToAmount } from "@/components/campaigns/meta-stats/format";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import { AssistantPageButton } from "@/components/ui/AssistantPageButton";

export const metadata: Metadata = { title: "Meta campaign stats" };
export const dynamic = "force-dynamic";

/**
 * ONE LAUNCHED META CAMPAIGN — its live state and its saved performance (Phase 8).
 * Ported from the SaaS `app/(dashboard)/workspaces/[id]/meta-campaigns/[campaignId]/stats/page.tsx`.
 * Changed only where the conversion forces it:
 *   · S3/S12: the workspace comes from the verified session (`requirePageSession` +
 *     `ensureInstalled`) instead of `currentUserId()` + `loadWorkspaceView(userId, id)`;
 *     `NotFoundWorkspace` → the not-connected `s-page` banner every page uses.
 *   · PageHeader → `s-page` (the campaign name as heading, "Campaigns" breadcrumb, "Back to
 *     the campaign" as a secondary action, Refresh as the primary action); its description
 *     and badges → `s-text` + `s-badge`s. Alert → `s-banner`, EmptyState → `s-section` with
 *     the same wording. No `workspaceId` props (S3); links are `/app/...`.
 *   · The SaaS `loading.tsx` skeleton is not ported: Phase 7's stats page set the precedent of
 *     none (the admin shows its own loading bar on navigation).
 *
 * NOTHING ON THIS PAGE LOAD CALLS META (§3.6.5). The figures are saved rows;
 * the status is the last CONFIRMED read. "Refresh from Meta" is the only thing
 * here that reads the Graph API, and it only reads. The analysis shown is the SAVED
 * one; it is produced only by the refresh route, never on a page load.
 *
 * Tenancy: the workspace is the verified session's, and the campaign is read
 * `{ _id, workspaceId }` — another store's id is simply not found.
 */
export default async function MetaCampaignStatsPage({
  params,
  searchParams,
}: {
  params: Promise<{ campaignId: string }>;
  searchParams: Promise<PageSearchParams>;
}) {
  const { campaignId } = await params;
  const path = `/app/meta-campaigns/${campaignId}/stats`;
  const sp = await searchParams;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Meta campaign stats">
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

  const days = parseMetaStatsWindow(sp.days);
  const workspaceId = result.workspace._id;

  const loaded = await loadMetaStatsView(workspaceId, campaignId, days);
  if (!loaded) {
    return (
      <s-page heading="Meta campaign stats">
        <s-link slot="breadcrumb-actions" href="/app/campaigns">
          Campaigns
        </s-link>
        <s-section heading="That campaign was not found">
          <s-stack gap="base">
            <s-paragraph>It may have been deleted, or it belongs to a different store.</s-paragraph>
            <s-box>
              <s-button href="/app/campaigns">Back to campaigns</s-button>
            </s-box>
          </s-stack>
        </s-section>
      </s-page>
    );
  }

  const { campaign, view } = loaded;
  // THE SAVED ANALYSIS — database only, like everything else on this page.
  const [analysisRow, recommendationRows] = await Promise.all([
    findMetaAnalysis(workspaceId, campaign._id),
    listMetaRecommendations(workspaceId, campaign._id),
  ]);
  const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);
  const analysis = analysisRow
    ? {
        generatedAt: iso(analysisRow.generatedAt) ?? "",
        windowSince: analysisRow.windowSince ?? null,
        windowUntil: analysisRow.windowUntil ?? null,
        caveats: [...analysisRow.caveats],
        indicators: analysisRow.indicators.map((i) => ({ tone: i.tone as "working_well" | "needs_attention", text: i.text })),
        skipped: analysisRow.skipped.map((s) => ({ rule: s.rule, dataSufficiency: s.dataSufficiency, reason: s.reason })),
        summary: analysisRow.summary ?? null,
        summarySource: (analysisRow.summarySource as "ai" | "fallback" | null) ?? null,
        summaryNote: analysisRow.summaryNote ?? null,
      }
    : null;
  const recommendations = recommendationRows.map((rec) => ({
    id: rec._id,
    title: rec.title,
    rationale: rec.rationale,
    type: rec.type,
    confidence: rec.confidence,
    confidenceReason: rec.confidenceReason,
    status: rec.status,
    proposedChange: rec.proposedChange ? { fromMicros: rec.proposedChange.fromMicros, toMicros: rec.proposedChange.toMicros } : null,
    currencyCode: rec.currencyCode ?? null,
    decidedAt: iso(rec.decidedAt),
    actionable: isActionableRecommendation(rec),
    applyMessage:
      rec.status === "applied"
        ? (((rec.applyResult as { message?: unknown } | null)?.message as string | undefined) ?? null)
        : (rec.applyError?.message ?? null),
  }));
  const base = `/app/meta-campaigns/${campaign._id}/stats`;

  return (
    <s-page heading={metaCampaignDisplayName(campaign.campaignName)}>
      <AssistantPageButton />
      <s-link slot="breadcrumb-actions" href="/app/campaigns">
        Campaigns
      </s-link>
      <s-button slot="secondary-actions" href={`/app/meta-pipelines/${campaign.metaPipelineId}`}>
        Back to the campaign
      </s-button>
      {/* The primary action (Refresh from Meta) and, when a refresh fails, its banner. */}
      <MetaStatsRefreshButton campaignId={campaign._id} days={days} />

      <s-stack gap="large">
        <s-stack gap="small-200">
          <s-text color="subdued">Performance and status read from your Meta ad account.</s-text>
          <s-stack direction="inline" gap="small-200">
            <s-badge tone="neutral">{OBJECTIVE_LABELS[campaign.objective] ?? campaign.objective}</s-badge>
            <s-badge tone="neutral">{formatMinorUnits(campaign.budgetDailyMinorUnits, campaign.currencyCode)} / day</s-badge>
          </s-stack>
        </s-stack>

        {/* THE LIVE STATE, as last CONFIRMED. `unknown` is never shown as a fact. */}
        <s-banner
          tone={campaign.localStatus === "unknown" ? "warning" : "info"}
          heading={`Status: ${LOCAL_STATUS_LABEL[campaign.localStatus] ?? campaign.localStatus}`}
        >
          <s-paragraph>
            {campaign.localStatus === "unknown"
              ? "AutoAds AI could not confirm this campaign's status with Meta. Nothing is assumed from that — refresh to read it again."
              : `Confirmed with Meta ${formatUtc(campaign.statusConfirmedAt ? new Date(campaign.statusConfirmedAt).toISOString() : null)}.`}
            {view.effectiveStatus ? ` Meta reports delivery as ${view.effectiveStatus}.` : ""}
          </s-paragraph>
          {campaign.localStatus === "unknown" ? <AskAssistantButton /> : null}
        </s-banner>

        {/* MANUAL controls. The server reads Meta's live status before acting. */}
        <MetaCampaignControls campaignId={campaign._id} localStatus={campaign.localStatus} />
        {campaign.localStatus === "removed" ? <MetaRelaunchControl campaignId={campaign._id} /> : null}
        {campaign.localStatus !== "removed" ? (
          <MetaBudgetControl
            campaignId={campaign._id}
            currentAmount={minorUnitsToAmount(campaign.budgetDailyMinorUnits, campaign.currencyCode)}
            currencyCode={campaign.currencyCode}
          />
        ) : null}

        {view.state === "never_refreshed" ? (
          <s-section heading="No stats saved yet">
            <s-paragraph>
              Refresh to read this campaign&apos;s figures from Meta. Opening this page never calls Meta; only Refresh
              does.
            </s-paragraph>
          </s-section>
        ) : view.state === "failed_no_data" ? (
          <s-banner tone="critical" heading="Meta's reporting could not be read">
            <s-paragraph>
              The last refresh ({formatUtc(view.attemptedAt)}) did not read any figures, and none have been saved
              before. Check the Meta connection, then refresh again.
            </s-paragraph>
            <AskAssistantButton />
          </s-banner>
        ) : (
          <>
            <s-stack direction="inline" gap="base" alignItems="center" justifyContent="space-between">
              <MetaStatsWindowPicker base={base} days={days} />
              <s-text color="subdued">
                {view.since} to {view.until}, in {view.timeZone} · {view.currencyCode} · includes partial data for{" "}
                {view.until} · refreshed {formatUtc(view.fetchedAt)}
              </s-text>
            </s-stack>
            <MetaStatsNotices view={view} />
            <MetaStatsTiles view={view} />
            <MetaStatsTrend points={view.trend} currency={view.currencyCode} />
            <MetaPerformanceTable
              title="Ad sets"
              description="Summed from the saved days in this window. Reach and frequency are campaign-level only."
              rows={view.adSets}
              currency={view.currencyCode}
            />
            <MetaPerformanceTable
              title="Ads"
              description="Summed from the saved days in this window."
              rows={view.ads}
              currency={view.currencyCode}
              showParent
            />
            <MetaAnalysisSection campaignId={campaign._id} analysis={analysis} recommendations={recommendations} />
            <s-text color="subdued">
              Conversions are Meta-reported purchases under this ad account&apos;s attribution setting, counted from a
              single purchase event type — never added across types. Opening this page makes no call to Meta.
            </s-text>
          </>
        )}
      </s-stack>
    </s-page>
  );
}
