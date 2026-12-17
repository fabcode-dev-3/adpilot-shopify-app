import { redirect } from "next/navigation";
import { bounceUrl, requirePageSession, type PageSearchParams } from "@/lib/shopify-auth/page";
import { ensureInstalled } from "@/lib/shopify-auth/install";
import { findPipeline } from "@/lib/db/repo/pipelines";
import { listKeywords } from "@/lib/db/repo/campaign-build";
import { listNegatives } from "@/lib/db/repo/campaign-structure";
import { listReportsForWorkspace } from "@/lib/db/repo/reports";
import { findGoogleConnection } from "@/lib/db/repo/connections";
import { toPublicGoogleConnection } from "@/lib/workspace/serialize";
import { summarizeConversionHistory } from "@/lib/keywords/conversion-history";
import { findCampaignForPipeline } from "@/lib/db/repo/campaigns";
import { loadStoreContext } from "@/lib/store/knowledge";
import { geoTargetName } from "@/lib/google-ads/geo";
import { KeywordsWorkspace } from "@/components/campaigns/keywords/KeywordsWorkspace";
import type { KeywordRow } from "@/components/campaigns/keywords/types";

export const dynamic = "force-dynamic";

// ─────────────────────────────────────────────────────────────────────────────
// Ported (Phase 7) from the SaaS
// `app/(dashboard)/workspaces/[id]/pipelines/[pipelineId]/keywords/page.tsx`. Every read
// and every row/settings mapping is the SaaS's. Changed only where the conversion forces it:
//   · the workspace comes from the verified Shopify session (`requirePageSession` +
//     `ensureInstalled`, S3/S12) instead of `currentUserId` + `loadWorkspaceView(userId, id)`;
//     a missing pipeline is an `s-page` + `s-banner` with a link back to Campaigns;
//   · the account currency (SaaS `view.google?.currencyCode`) is read from this workspace's
//     own Google connection (`findGoogleConnection`), the same field the view carried;
//   · breadcrumbs drop "Businesses" and the workspace (there is one store); links are
//     /app/...; no `workspaceId` prop is passed (S3); `metadata` is dropped (the admin owns
//     the title); the wrapping <div> is gone — `KeywordsWorkspace` renders the `s-page`.
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// THE KEYWORDS STEP — its own route, the way the reference has one.
//
// A step deserves a URL because a merchant working through five hundred
// keywords leaves and comes back, sends the link to a colleague, and reloads
// after an analysis run.
//
// NO PLATFORM READ HAPPENS ON LOAD. Stored rows only, like the campaign page —
// analysis and import are explicit, metered actions.
// ─────────────────────────────────────────────────────────────────────────────

export default async function KeywordsStepPage({
  params,
  searchParams,
}: {
  params: Promise<{ pipelineId: string }>;
  searchParams: Promise<PageSearchParams>;
}) {
  const { pipelineId } = await params;
  const path = `/app/pipelines/${pipelineId}/keywords`;
  const sp = await searchParams;
  const session = await requirePageSession(path, sp);
  const result = await ensureInstalled(session);

  if (!result.ok) {
    if (result.reason === "retry_session") redirect(bounceUrl(path, sp));
    return (
      <s-page heading="Keywords">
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

  const pipeline = await findPipeline(workspaceId, pipelineId);
  if (!pipeline) {
    return (
      <s-page heading="Keywords">
        <s-banner tone="warning" heading="That campaign could not be found">
          <s-paragraph>
            It may have been deleted, or the link may be out of date. Your other campaigns are in
            Campaigns.
          </s-paragraph>
          <s-button slot="secondary-actions" href="/app/campaigns">
            Back to campaigns
          </s-button>
        </s-banner>
      </s-page>
    );
  }

  const [keywords, negatives, launchedCampaign, storeContext, rawConnection] = await Promise.all([
    listKeywords(workspaceId, pipelineId),
    listNegatives(workspaceId, pipelineId),
    findCampaignForPipeline(workspaceId, pipelineId),
    // The SAME store context the analyze route passes to the classifier, so the
    // product category on screen is the one the scoring actually used rather
    // than a second guess at it.
    loadStoreContext(workspaceId),
    findGoogleConnection(workspaceId),
  ]);

  // The SAME history the analyze route feeds its stored verdict, so the panel on
  // screen and the sentence the server wrote cannot disagree.
  const history = summarizeConversionHistory(await listReportsForWorkspace(workspaceId));

  // The PUBLIC view of the connection (no token fields), as the SaaS workspace view held it.
  const connection = rawConnection ? toPublicGoogleConnection(rawConnection) : null;

  const launched = Boolean(launchedCampaign) || pipeline.stage === "launched";

  // Absence stays absence all the way to the client: `?? null`, never `?? 0`.
  const rows: KeywordRow[] = keywords.map((keyword) => ({
    _id: String(keyword._id),
    text: keyword.text,
    matchType: keyword.matchType,
    source: keyword.source,
    isSeed: keyword.isSeed ?? false,
    enabled: keyword.enabled ?? false,
    avgMonthlySearches: keyword.avgMonthlySearches ?? null,
    competition: keyword.competition ?? null,
    competitionIndex: keyword.competitionIndex ?? null,
    topOfPageBidLowMicros: keyword.topOfPageBidLowMicros ?? null,
    topOfPageBidHighMicros: keyword.topOfPageBidHighMicros ?? null,
    trend3m: keyword.trend3m ?? null,
    trendYoy: keyword.trendYoy ?? null,
    verdict: keyword.verdict ?? null,
    priorityScore: keyword.priorityScore ?? null,
    priorityLabel: keyword.priorityLabel ?? null,
    funnelStage: keyword.funnelStage ?? null,
    excludeReason: keyword.excludeReason ?? null,
    adGroupName: keyword.adGroupName ?? null,
    landingPageUrl: keyword.landingPageUrl ?? null,
  }));

  return (
    // The header is rendered by `KeywordsWorkspace`, not here: its title row
    // carries the "Continue to ad copy" action, and whether that action is open
    // depends on client state this server component cannot see.
    <KeywordsWorkspace
      header={{
        breadcrumbs: [
          { label: "Campaigns", href: "/app/campaigns" },
          { label: pipeline.name, href: `/app/pipelines/${pipelineId}` },
        ],
        title: "Keywords",
        description:
          "Add the terms this campaign should match, analyze them, and pick the set that launches.",
      }}
      pipelineId={pipelineId}
      locked={launched}
      initialRows={rows}
      initialNegatives={negatives.map((negative) => ({
        _id: String(negative._id),
        text: negative.text,
        matchType: negative.matchType,
        level: negative.level,
        adGroupName: null,
        source: negative.source,
        reason: negative.reason ?? null,
      }))}
      settings={{
        budgetDailyMicros: pipeline.budgetDailyMicros,
        bidCapMicros: pipeline.bidCapMicros ?? null,
        targetCplMicros: pipeline.targetCplMicros ?? null,
        aovMicros: pipeline.aovMicros ?? null,
        targetRoas: pipeline.targetRoas ?? null,
        targetMarketName:
          pipeline.targetMarketName ??
          (pipeline.locationCode != null ? geoTargetName(pipeline.locationCode) : null) ??
          null,
        productCategory: storeContext?.niche ?? null,
        currencyCode: connection?.currencyCode ?? null,
        objective: pipeline.objective,
        landingPageUrl: pipeline.landingPageUrl ?? null,
        locationCode: pipeline.locationCode ?? null,
        history,
      }}
    />
  );
}
