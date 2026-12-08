import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findGoogleConnection } from "@/lib/db/repo/connections";
import { findCampaign } from "@/lib/db/repo/campaigns";
import { findPipeline } from "@/lib/db/repo/pipelines";
import {
  listReportsBetween,
  upsertDailyReport,
  ttlAnchorFor,
} from "@/lib/db/repo/reports";
import {
  resolveWindow,
  previousWindow,
  WINDOW_PRESETS,
  DEFAULT_WINDOW,
  type WindowPreset,
} from "@/lib/google-ads/stats/window";
import { fetchDailyMetrics } from "@/lib/google-ads/stats/sync";
import { summarize } from "@/lib/google-ads/stats/summary";
import {
  assemble,
  loadStatsView,
  toDailyRow,
  topKeywordsIn,
} from "@/lib/google-ads/stats/view";

// Ported from the SaaS `app/api/workspaces/[id]/campaigns/[campaignId]/stats/route.ts` (Phase 7). Changed only where the
// conversion forces it: the workspace comes from the verified session (`requireWorkspace`,
// S3), authenticated FIRST, before the body or query is parsed; `id` below is that
// workspace's id, so every repo call is still workspace-scoped; actor ids are the Shopify
// staff `sub` (S6) — the SaaS fell back to the workspace owner, which does not exist here,
// so an absent `sub` records as "".

// ─────────────────────────────────────────────────────────────────────────────
// CAMPAIGN STATS.
//
// GET  — read what is already stored and assemble the view. NO GOOGLE CALL.
// POST — refresh from Google, store the derived aggregates, return the view.
//
// ── THE SPLIT IS THE §3.6.5 RULE, APPLIED WHERE IT COSTS MOST ──
//
// "No API call on page load." A stats page rendered on every navigation, for
// every campaign, in every Workspace, would burn the app-level developer-token
// allowance (register item **V1**) on nobody's behalf — the figures barely
// change between two loads a minute apart. So the page reads stored rows and
// says how fresh they are, and the merchant asks for a refresh.
//
// ── WHAT IS STORED IS DERIVED AND BOUNDED ──
//
// Six counters per campaign per day, plus a capped spend-ranked keyword list.
// §3.5.2 classes that as PERSIST and the raw GAQL rows it came from as AVOID, so
// the response is read, reduced and discarded. No search terms, no per-ad
// metrics, no geographic rows, no conversion events — see `stats/sync.ts`.
//
// ── A DAY WE COULD NOT READ IS NOT A DAY WITH NO SPEND ──
//
// Nothing is written for a day Google returned no row for. Zero-filling would
// destroy the one distinction that makes the stored numbers trustworthy, and the
// window's coverage is reported instead so a partial answer is never presented
// as a whole one.
// ─────────────────────────────────────────────────────────────────────────────

const querySchema = z.object({
  days: z.coerce
    .number()
    .int()
    .refine((value) => (WINDOW_PRESETS as readonly number[]).includes(value), {
      message: `Choose one of ${WINDOW_PRESETS.join(", ")} days.`,
    })
    .default(DEFAULT_WINDOW),
});

async function resolve(
  ctx: { params: Promise<{ campaignId: string }> },
  id: string,
  url: string,
) {
  const { campaignId } = await ctx.params;
  const days = querySchema.safeParse({
    days: new URL(url).searchParams.get("days") ?? DEFAULT_WINDOW,
  });
  // Narrowed to the preset union here rather than at every call site: the zod
  // schema already refuses anything outside `WINDOW_PRESETS`, so this is the one
  // place that fact has to be expressed to the type system.
  const value = (days.success ? days.data.days : DEFAULT_WINDOW) as WindowPreset;
  return { id, campaignId, days: value };
}

export async function GET(
  request: Request,
  ctx: { params: Promise<{ campaignId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const resolved = await resolve(ctx, auth.workspace._id, request.url);

  const { id, campaignId, days } = resolved;

  // THE SAME LOADER THE PAGE CALLS. One implementation, so the figures rendered
  // on the server and the figures a window change fetches cannot disagree.
  const loaded = await loadStatsView(id, campaignId, days);
  if (!loaded) {
    return NextResponse.json({ error: "That campaign was not found." }, { status: 404 });
  }

  return NextResponse.json(loaded.view);
}

export async function POST(
  request: Request,
  ctx: { params: Promise<{ campaignId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const resolved = await resolve(ctx, auth.workspace._id, request.url);

  const { id, campaignId, days } = resolved;
  const campaign = await findCampaign(id, campaignId);
  if (!campaign) {
    return NextResponse.json({ error: "That campaign was not found." }, { status: 404 });
  }

  const [connection, pipeline] = await Promise.all([
    findGoogleConnection(id),
    findPipeline(id, campaign.pipelineId),
  ]);

  if (!connection?.customerId) {
    return NextResponse.json(
      {
        error:
          "This workspace has no connected Google Ads account, so nothing can be refreshed. " +
          "Any figures shown are what was last read.",
      },
      { status: 409 },
    );
  }

  const window = resolveWindow({ now: new Date(), timeZone: connection.timeZone ?? null, days });
  const previous = previousWindow(window);

  // Both windows in ONE fetch, so the comparison is against data read at the
  // same moment. Refreshing them separately would let a campaign that spent
  // between the two calls appear to have changed period-on-period when it did not.
  const fetched = await fetchDailyMetrics({
    workspaceId: id,
    customerId: connection.customerId,
    googleCampaignId: campaign.googleCampaignId,
    window: { ...window, from: previous.from, days: window.days * 2 },
  });

  if (!fetched.ok) {
    // Degraded with the reason, and the STORED figures are still returned. A
    // failed refresh must not blank a page that had perfectly good numbers on it
    // a second ago.
    const rows = await listReportsBetween(id, campaignId, previous.from, window.to);
    const view = summarize({
      window,
      rows: rows.map(toDailyRow),
      previousRows: rows.map(toDailyRow),
    });
    return NextResponse.json(
      {
        ...assemble({
          summary: view,
          objective: pipeline?.objective ?? "website_traffic",
          currencyCode: connection.currencyCode ?? null,
          refreshed: false,
          keywords: topKeywordsIn(rows, window.from, window.to),
          targetCostMicros: pipeline?.targetCplMicros ?? null,
          targetRoas: pipeline?.targetRoas ?? null,
          budgetDailyMicros: campaign.budgetDailyMicros ?? null,
        }),
        refreshError: fetched.message,
        refreshCode: fetched.code,
      },
      { status: 200 },
    );
  }

  // Written per day. A day Google returned NO ROW for is skipped entirely — see
  // the header.
  for (const day of fetched.value.days) {
    await upsertDailyReport(id, campaignId, {
      dateKey: day.dateKey,
      date: ttlAnchorFor(day.dateKey),
      // `?? undefined` at the one boundary where a null would become a stored
      // absence with a different meaning: the sync returns null for "Google did
      // not report this", and the model stores absent for exactly that — so the
      // two must not be allowed to diverge into null-vs-undefined.
      impressions: day.impressions ?? undefined,
      clicks: day.clicks ?? undefined,
      costMicros: day.costMicros ?? undefined,
      conversions: day.conversions ?? undefined,
      conversionValueMicros: day.conversionValueMicros ?? undefined,
      // The spend-ranked cap is over the WHOLE fetched window, so it is written
      // against the most recent day rather than repeated on every one — thirty
      // copies of the same list is thirty times the storage for one answer.
      topKeywords:
        day.dateKey === fetched.value.days[fetched.value.days.length - 1]?.dateKey
          ? fetched.value.topKeywords
          : undefined,
    });
  }

  const rows = await listReportsBetween(id, campaignId, previous.from, window.to);
  const view = summarize({
    window,
    rows: rows.map(toDailyRow),
    previousRows: rows.map(toDailyRow),
  });

  return NextResponse.json({
    ...assemble({
      summary: view,
      objective: pipeline?.objective ?? "website_traffic",
      currencyCode: connection.currencyCode ?? null,
      refreshed: true,
      keywords: fetched.value.topKeywords,
      targetCostMicros: pipeline?.targetCplMicros ?? null,
      targetRoas: pipeline?.targetRoas ?? null,
      budgetDailyMicros: campaign.budgetDailyMicros ?? null,
    }),
    daysRead: fetched.value.days.length,
    // Days Google reported nothing for. Named rather than zero-filled: for a
    // paused campaign that is most of them, and it is not a fault.
    daysWithNoActivity: fetched.value.missingDays.length,
    topKeywords: fetched.value.topKeywords,
  });
}
