import { findGoogleConnection } from "../../db/repo/connections";
import { findCampaign } from "../../db/repo/campaigns";
import { findPipeline } from "../../db/repo/pipelines";
import { listReportsBetween } from "../../db/repo/reports";
import { resolveWindow, previousWindow, type WindowPreset } from "./window";
import { summarize, describeCoverage, headlineMetric } from "./summary";
import { buildStatsAdvice, type AdviceKeyword } from "./advice";
import type { CampaignObjective } from "../../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// THE ASSEMBLED STATS VIEW — the I/O half of this layer.
//
// ── ONE IMPLEMENTATION, TWO CALLERS ──
//
// The stats page renders this on the server and the stats route returns it as
// JSON, and both call THIS. The alternative was the page fetching its own API
// route from a `useEffect`, which `react-hooks/set-state-in-effect` refuses —
// correctly, and this project already recorded the same lesson once in D24 when
// the Google account picker was built that way. A server component that calls
// the loader directly also removes a client fetch waterfall for data the server
// already had.
//
// ── NOTHING HERE CALLS GOOGLE ──
//
// Every read is a repository function over rows this workspace already holds.
// Refreshing from Google is the stats route's POST, it is metered there, and it
// happens only on an explicit press — §3.6.5's "no API call on a page load"
// applied at the one place on this page that could break it.
//
// ── TENANCY ──
//
// `workspaceId` is the first argument of every read below, and `findCampaign`
// filters on `{ _id, workspaceId }` so a campaign id from another workspace is
// simply absent rather than found-and-then-checked. This module performs NO
// authorization of its own: both callers run `assertWorkspaceAccess` first, and
// a second opinion here would be a weaker copy of the one helper invariant 2
// says must be the only one.
// ─────────────────────────────────────────────────────────────────────────────

export type StatsView = ReturnType<typeof assemble>;

export interface LoadedStatsView {
  view: StatsView;
  /** The stored campaign row, so a caller need not read it twice. */
  campaign: NonNullable<Awaited<ReturnType<typeof findCampaign>>>;
  objective: CampaignObjective;
  targetCostMicros: number | null;
}

/**
 * The spend-ranked keyword list belonging to THIS window.
 *
 * The sync writes the whole window's list against its most recent day rather
 * than repeating it on all thirty, so the list is found by walking the window's
 * days backwards and taking the first that carries one. Reading the newest row
 * unconditionally would pick up the PREVIOUS window's list whenever the current
 * one has not been refreshed yet — figures from one period printed under the
 * heading of another.
 */
export function topKeywordsIn(
  rows: readonly { dateKey: string; topKeywords?: AdviceKeyword[] | null }[],
  from: string,
  to: string,
): AdviceKeyword[] {
  const inWindow = rows
    .filter((row) => row.dateKey >= from && row.dateKey <= to)
    .sort((a, b) => b.dateKey.localeCompare(a.dateKey));
  for (const row of inWindow) {
    if (row.topKeywords && row.topKeywords.length > 0) return row.topKeywords;
  }
  return [];
}

export function toDailyRow(row: {
  dateKey: string;
  impressions?: number | null;
  clicks?: number | null;
  costMicros?: number | null;
  conversions?: number | null;
  conversionValueMicros?: number | null;
}) {
  return {
    dateKey: row.dateKey,
    impressions: row.impressions ?? undefined,
    clicks: row.clicks ?? undefined,
    costMicros: row.costMicros ?? undefined,
    conversions: row.conversions ?? undefined,
    conversionValueMicros: row.conversionValueMicros ?? undefined,
  };
}

/** Shapes the response. Pure — the reads happen in `loadStatsView`. */
export function assemble(input: {
  summary: ReturnType<typeof summarize>;
  objective: CampaignObjective;
  currencyCode: string | null;
  refreshed: boolean;
  keywords: readonly AdviceKeyword[];
  targetCostMicros: number | null;
  targetRoas: number | null;
  budgetDailyMicros: number | null;
}) {
  // THE ANALYSIS IS DERIVED ON READ AND NOT STORED. It is a conclusion about
  // figures that can legitimately change — Google's numbers settle over about
  // three days and a re-sync UPDATES a day — so a cached finding would go on
  // asserting something the evidence beneath it no longer says. The optimizer
  // log is where a conclusion is frozen, and it freezes the figures with it.
  const advice = buildStatsAdvice({
    summary: input.summary,
    keywords: input.keywords,
    objective: input.objective,
    targetCostMicros: input.targetCostMicros,
    targetRoas: input.targetRoas,
    budgetDailyMicros: input.budgetDailyMicros,
    currencyCode: input.currencyCode,
  });

  return {
    window: input.summary.window,
    totals: input.summary.totals,
    derived: input.summary.derived,
    coverage: input.summary.coverage,
    // Null when the window is complete. A caption stating the obvious on every
    // load is a caption nobody reads.
    coverageNote: describeCoverage(input.summary.coverage),
    comparison: input.summary.comparison,
    series: input.summary.series,
    // The figure that answers the question the merchant's OBJECTIVE asked, not
    // the one an analyst would pick in the abstract.
    headline: headlineMetric(input.objective, input.summary.derived),
    keywords: input.keywords,
    findings: advice.findings,
    skipped: advice.skipped,
    currencyCode: input.currencyCode,
    refreshed: input.refreshed,
  };
}

/**
 * Everything the stats page shows, from stored rows only.
 *
 * Returns null when the campaign is not this workspace's, which both callers
 * render as "not found" rather than distinguishing — an id that exists
 * elsewhere and an id that does not exist must answer identically, or the route
 * becomes a way to probe which campaign ids are real.
 */
export async function loadStatsView(
  workspaceId: string,
  campaignId: string,
  days: WindowPreset,
): Promise<LoadedStatsView | null> {
  const campaign = await findCampaign(workspaceId, campaignId);
  if (!campaign) return null;

  const [connection, pipeline] = await Promise.all([
    findGoogleConnection(workspaceId),
    findPipeline(workspaceId, campaign.pipelineId),
  ]);

  const window = resolveWindow({
    now: new Date(),
    timeZone: connection?.timeZone ?? null,
    days,
  });
  const previous = previousWindow(window);

  // ONE READ covering both windows, then split by `summarize`. Two reads would
  // be two round trips for rows that sit next to each other in the same index.
  const rows = await listReportsBetween(workspaceId, campaignId, previous.from, window.to);
  const daily = rows.map(toDailyRow);
  const summary = summarize({ window, rows: daily, previousRows: daily });

  const objective: CampaignObjective = pipeline?.objective ?? "website_traffic";
  const targetCostMicros = pipeline?.targetCplMicros ?? null;

  return {
    campaign,
    objective,
    targetCostMicros,
    view: assemble({
      summary,
      objective,
      currencyCode: connection?.currencyCode ?? null,
      refreshed: false,
      keywords: topKeywordsIn(rows, window.from, window.to),
      targetCostMicros,
      targetRoas: pipeline?.targetRoas ?? null,
      budgetDailyMicros: campaign.budgetDailyMicros ?? null,
    }),
  };
}
