import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { findGoogleConnection } from "@/lib/db/repo/connections";
import { findCampaign } from "@/lib/db/repo/campaigns";
import { findPipeline } from "@/lib/db/repo/pipelines";
import { listReportsBetween } from "@/lib/db/repo/reports";
import { listOptimizerRuns, recordOptimizerRun } from "@/lib/db/repo/optimizer";
import {
  resolveWindow,
  previousWindow,
  DEFAULT_WINDOW,
} from "@/lib/google-ads/stats/window";
import { summarize } from "@/lib/google-ads/stats/summary";
import { buildStatsAdvice, type AdviceKeyword } from "@/lib/google-ads/stats/advice";
import { serializeDocs } from "@/lib/db/serialize";

// Ported from the SaaS `app/api/workspaces/[id]/campaigns/[campaignId]/optimizer/route.ts` (Phase 7). Changed only where the
// conversion forces it: the workspace comes from the verified session (`requireWorkspace`,
// S3), authenticated FIRST, before the body or query is parsed; `id` below is that
// workspace's id, so every repo call is still workspace-scoped; actor ids are the Shopify
// staff `sub` (S6) — the SaaS fell back to the workspace owner, which does not exist here,
// so an absent `sub` records as "".

// ─────────────────────────────────────────────────────────────────────────────
// THE OPTIMIZER.
//
// GET  — the run history. Stored rows only, NO Google call, no re-evaluation.
// POST — evaluate the deterministic rules over the stored window and RECORD the
//        conclusion. No Google call either, and nothing is applied.
//
// ── WHAT THIS OPTIMIZER DOES, AND WHAT IT DELIBERATELY DOES NOT ──
//
// Decision **D1**, which this project inherited from the reference and extended
// to both platforms: NO PLATFORM AUTO-PAUSES A CAMPAIGN. The stop-loss
// condition — spend past the merchant's own cost target with no conversions —
// is still evaluated and still stated in the run's own summary, because the
// signal is the valuable part. What does not happen is the pause.
//
// The reference's own history is why: a live campaign stopped off EIGHT clicks,
// where the pause never reached Google Ads, so the database said `paused`, the
// merchant was emailed to say spending had stopped, and the campaign was still
// ENABLED and still spending. Reporting cannot fail that way.
//
// So there is no apply path here and no bid, budget or status write of any
// kind. A run reads figures this workspace already holds, reaches a conclusion,
// and writes ONE row saying so.
//
// ── IT EVALUATES STORED FIGURES, NOT A FRESH READ ──
//
// Pressing this must not be a way around the §3.6.5 "no API call on page load"
// rule by another door. Refreshing from Google is what the stats route's POST
// is for, it is metered there, and a merchant refreshes and then runs. A run
// over a window with nothing stored says exactly that rather than reading zero.
// ─────────────────────────────────────────────────────────────────────────────

export const maxDuration = 30;

export async function GET(
  request: Request,
  ctx: { params: Promise<{ campaignId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;
  const { campaignId } = await ctx.params;
  const campaign = await findCampaign(id, campaignId);
  if (!campaign) {
    return NextResponse.json({ error: "That campaign was not found." }, { status: 404 });
  }

  const runs = await listOptimizerRuns(id, campaignId);
  return NextResponse.json({ runs: serializeDocs(runs) });
}

export async function POST(
  request: Request,
  ctx: { params: Promise<{ campaignId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;
  const { campaignId } = await ctx.params;
  const campaign = await findCampaign(id, campaignId);
  if (!campaign) {
    return NextResponse.json({ error: "That campaign was not found." }, { status: 404 });
  }

  const [connection, pipeline] = await Promise.all([
    findGoogleConnection(id),
    findPipeline(id, campaign.pipelineId),
  ]);

  const window = resolveWindow({
    now: new Date(),
    timeZone: connection?.timeZone ?? null,
    days: DEFAULT_WINDOW,
  });
  const previous = previousWindow(window);

  const rows = await listReportsBetween(id, campaignId, previous.from, window.to);
  const daily = rows.map((row) => ({
    dateKey: row.dateKey,
    impressions: row.impressions ?? undefined,
    clicks: row.clicks ?? undefined,
    costMicros: row.costMicros ?? undefined,
    conversions: row.conversions ?? undefined,
    conversionValueMicros: row.conversionValueMicros ?? undefined,
  }));
  const view = summarize({ window, rows: daily, previousRows: daily });

  const keywords: AdviceKeyword[] = (() => {
    const inWindow = rows
      .filter((row) => row.dateKey >= window.from && row.dateKey <= window.to)
      .sort((a, b) => b.dateKey.localeCompare(a.dateKey));
    for (const row of inWindow) {
      if (row.topKeywords && row.topKeywords.length > 0) return row.topKeywords;
    }
    return [];
  })();

  const advice = buildStatsAdvice({
    summary: view,
    keywords,
    objective: pipeline?.objective ?? "website_traffic",
    targetCostMicros: pipeline?.targetCplMicros ?? null,
    targetRoas: pipeline?.targetRoas ?? null,
    budgetDailyMicros: campaign.budgetDailyMicros ?? null,
    currencyCode: connection?.currencyCode ?? null,
  });

  const criticalCount = advice.findings.filter((f) => f.severity === "critical").length;

  // ── THE RUN'S OWN SENTENCE, and a run that found NOTHING says so plainly.
  //
  // "No changes needed" would be a claim about the campaign; what is true is
  // that the rules that COULD be evaluated found nothing, and the skipped list
  // beside it names the ones that could not. Silence must not read as health.
  const summary = (() => {
    if (view.coverage.daysWithData === 0) {
      return (
        `Nothing has been read for ${window.from} to ${window.to}, so there was nothing to ` +
        "judge. This is not a finding about the campaign — refresh the stats first."
      );
    }
    if (advice.findings.length === 0) {
      return (
        `Evaluated ${view.coverage.daysWithData} day${view.coverage.daysWithData === 1 ? "" : "s"} ` +
        `of data and found nothing to flag. ${advice.skipped.length} check` +
        `${advice.skipped.length === 1 ? "" : "s"} could not be run — see the analysis for which.`
      );
    }
    return (
      `Evaluated ${view.coverage.daysWithData} day${view.coverage.daysWithData === 1 ? "" : "s"} ` +
      `of data: ${advice.findings.length} finding${advice.findings.length === 1 ? "" : "s"}` +
      `${criticalCount > 0 ? `, ${criticalCount} needing attention now` : ""}. ` +
      "Nothing was changed on the account — AutoAds AI reports, it does not act."
    );
  })();

  const run = await recordOptimizerRun(id, campaignId, {
    windowFrom: window.from,
    windowTo: window.to,
    daysWithData: view.coverage.daysWithData,
    impressions: view.totals.impressions ?? undefined,
    clicks: view.totals.clicks ?? undefined,
    costMicros: view.totals.costMicros ?? undefined,
    conversions: view.totals.conversions ?? undefined,
    conversionValueMicros: view.totals.conversionValueMicros ?? undefined,
    findingCount: advice.findings.length,
    criticalCount,
    summary,
    findingTitles: advice.findings.map((finding) => finding.title),
  });

  const runs = await listOptimizerRuns(id, campaignId);

  return NextResponse.json({
    run: serializeDocs([run])[0],
    runs: serializeDocs(runs),
    findings: advice.findings,
    skipped: advice.skipped,
    // Stated in the payload as well as in the copy, so a caller cannot read a
    // successful run as something having been applied.
    applied: false,
  });
}
