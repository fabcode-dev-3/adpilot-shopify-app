import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findGoogleConnection, findMetaConnection } from "@/lib/db/repo/connections";
import { listCampaigns } from "@/lib/db/repo/campaigns";
import { listMetaCampaigns } from "@/lib/db/repo/meta-campaigns";
import { listAccountCampaigns, readAccountCampaignMetrics } from "@/lib/google-ads/account-campaigns";
import { listAdAccountCampaigns, readAccountCampaignInsights } from "@/lib/meta-ads/api";
import { META_INSIGHT_FIELDS } from "@/lib/meta-ads/insights";
import { metricsByMetaCampaign, parseExistingWindow } from "@/lib/campaigns/existing-metrics";

// Ported from the SaaS `app/api/workspaces/[id]/campaigns/discover/route.ts` (Phase 7). Changed only where the
// conversion forces it: the workspace comes from the verified session (`requireWorkspace`,
// S3), authenticated FIRST, before the body or query is parsed; `id` below is that
// workspace's id, so every repo call is still workspace-scoped; actor ids are the Shopify
// staff `sub` (S6) — the SaaS fell back to the workspace owner, which does not exist here,
// so an absent `sub` records as "".

// ─────────────────────────────────────────────────────────────────────────────
// DISCOVER — list the campaigns already on the connected ad account.
//
// A POST, like `reconcile`, for the same reason: it costs a metered platform
// read, and §3.6.5 says a page load never spends. The merchant asks for it.
//
// READ-ONLY AND TRANSIENT. Nothing is written — not the rows, not a cache — and
// nothing on the ad account is changed. A campaign is flagged `managedByAdsPilot`
// when its platform id matches one this workspace launched, so the list can say
// which are ours without a second copy of anything.
//
// A FAILED READ IS NEVER AN EMPTY LIST. `ok: false` carries our own sentence.
// ─────────────────────────────────────────────────────────────────────────────

const bodySchema = z
  .object({ platform: z.enum(["google", "meta"]), days: z.number().optional() })
  .strict();

const META_PRESET = { 7: "last_7d", 14: "last_14d", 30: "last_30d" } as const;

export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Choose google or meta." }, { status: 400 });
  }
  // `days` is optional: without it this is the listing alone. With it, metrics
  // for that window are read as a SECOND call, so a metrics failure never costs
  // the merchant the list.
  const days = parsed.data.days === undefined ? null : parseExistingWindow(parsed.data.days);
  if (parsed.data.days !== undefined && days === null) {
    return NextResponse.json({ error: "Choose 7, 14 or 30 days." }, { status: 400 });
  }

  if (parsed.data.platform === "google") {
    const connection = await findGoogleConnection(id);
    if (!connection?.customerId) {
      return NextResponse.json(
        { error: "Connect a Google Ads account and choose a customer first." },
        { status: 409 },
      );
    }
    const [live, ours, metrics] = await Promise.all([
      listAccountCampaigns({ workspaceId: id, customerId: connection.customerId }),
      listCampaigns(id, 200),
      days === null
        ? Promise.resolve(null)
        : readAccountCampaignMetrics({ workspaceId: id, customerId: connection.customerId, days }),
    ]);
    if (!live.ok) {
      return NextResponse.json({ ok: false, code: live.code, error: live.message }, { status: 502 });
    }
    const ourIds = new Set(ours.map((c) => c.googleCampaignId));
    return NextResponse.json({
      ok: true,
      platform: "google",
      currencyCode: connection.currencyCode ?? null,
      truncated: live.truncated,
      days,
      metricsError: metrics && !metrics.ok ? metrics.message : null,
      campaigns: live.campaigns.map((c) => ({
        ...c,
        managedByAdsPilot: ourIds.has(c.id),
        // null = no row in the window, which is NOT a measured zero.
        metrics: metrics?.ok ? (metrics.byCampaign[c.id] ?? null) : null,
      })),
      note: "Read live from Google Ads just now. Nothing was stored or changed.",
    });
  }

  const connection = await findMetaConnection(id);
  if (!connection?.adAccountId) {
    return NextResponse.json(
      { error: "Connect Meta and choose an ad account first." },
      { status: 409 },
    );
  }
  const [live, ours, insights] = await Promise.all([
    listAdAccountCampaigns(id, connection.adAccountId),
    listMetaCampaigns(id, 200),
    days === null
      ? Promise.resolve(null)
      : readAccountCampaignInsights(id, connection.adAccountId, META_PRESET[days], META_INSIGHT_FIELDS.campaign),
  ]);
  if (!live.ok) {
    return NextResponse.json({ ok: false, code: live.code, error: live.message }, { status: 502 });
  }
  const ourIds = new Set(ours.map((c) => c.metaCampaignId));
  const metaMetrics = insights?.ok ? metricsByMetaCampaign(insights.value.rows) : null;
  return NextResponse.json({
    ok: true,
    platform: "meta",
    currencyCode: connection.currencyCode ?? null,
    truncated: live.value.truncated,
    days,
    metricsError: insights && !insights.ok ? insights.message : null,
    campaigns: live.value.campaigns.map((c) => ({
      ...c,
      managedByAdsPilot: ourIds.has(c.id),
      metrics: metaMetrics ? (metaMetrics[c.id] ?? null) : null,
    })),
    note: "Read live from Meta just now. Nothing was stored or changed.",
  });
}
