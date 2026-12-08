import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { parseMetaStatsWindow } from "@/lib/meta-ads/insights";
import { loadMetaStatsView } from "@/lib/meta-ads/stats-view-load";
import { refreshMetaCampaignInsights } from "@/lib/meta-ads/insights-refresh";
import { runMetaCampaignAnalysis } from "@/lib/meta-ads/analysis-run";

// Ported from the SaaS `app/api/workspaces/[id]/meta-campaigns/[campaignId]/stats/route.ts`
// (Phase 8). Changed only where the conversion forces it: the SaaS `authorize(ctx)` helper
// (`currentUserId()` + `assertWorkspaceAccess(userId, id)`) now runs `requireWorkspace(request)`
// as its first statement (S3), so the workspace is the verified session's. It still returns
// `{ workspaceId, campaignId }` or `{ error }`, so both handlers read exactly as before.

// ─────────────────────────────────────────────────────────────────────────────
// ONE LAUNCHED META CAMPAIGN'S STATS.
//
//   GET   the saved figures for a 7/14/30-day window. DATABASE ONLY — no Graph
//         call, no spend (§3.6.5). Safe on every page load and window change.
//   POST  REFRESH: read Meta (status + insights, all reads, metered), normalise,
//         persist, then answer with the fresh view. The only verb that calls Meta.
//
// Tenancy: the session first, then the workspace, then every read is
// `{ _id, workspaceId }` — another workspace's campaign id is simply not found.
// Nothing here changes anything on the merchant's Meta account.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ campaignId: string }> };

async function authorize(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return { error: auth };
  const { campaignId } = await ctx.params;
  return { workspaceId: auth.workspace._id, campaignId };
}

export async function GET(request: Request, ctx: Ctx) {
  const auth = await authorize(request, ctx);
  if ("error" in auth) return auth.error;
  const days = parseMetaStatsWindow(new URL(request.url).searchParams.get("days"));

  const loaded = await loadMetaStatsView(auth.workspaceId, auth.campaignId, days);
  if (!loaded) return NextResponse.json({ error: "That Meta campaign was not found." }, { status: 404 });
  return NextResponse.json({ stats: loaded.view });
}

export async function POST(request: Request, ctx: Ctx) {
  const auth = await authorize(request, ctx);
  if ("error" in auth) return auth.error;
  const days = parseMetaStatsWindow(new URL(request.url).searchParams.get("days"));

  const result = await refreshMetaCampaignInsights(auth.workspaceId, auth.campaignId);

  // ANALYSIS, from the figures just saved — advisory only, no Meta call. Run
  // only when the refresh read something; a failed refresh keeps the previous
  // analysis. An analysis failure never turns a successful refresh into an error.
  let analysisFailed = false;
  if (result.ok) {
    try {
      await runMetaCampaignAnalysis(auth.workspaceId, auth.campaignId);
    } catch (err) {
      analysisFailed = true;
      console.error("[meta-analysis] run failed", err instanceof Error ? err.message : "unknown");
    }
  }

  const loaded = await loadMetaStatsView(auth.workspaceId, auth.campaignId, days);

  if (!result.ok) {
    return NextResponse.json(
      { error: result.message, code: result.code, stats: loaded?.view ?? null },
      { status: result.status },
    );
  }
  return NextResponse.json({ outcome: result.outcome, analysisFailed, stats: loaded?.view ?? null });
}
