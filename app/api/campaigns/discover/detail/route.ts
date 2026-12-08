import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findGoogleConnection, findMetaConnection } from "@/lib/db/repo/connections";
import { readGoogleCampaignDetail } from "@/lib/google-ads/account-campaigns";
import { readCampaignInsightsPreset, readMetaCampaignStatus } from "@/lib/meta-ads/api";
import { META_INSIGHT_FIELDS } from "@/lib/meta-ads/insights";
import {
  metaAdSetBreakdown,
  metaDailySeries,
  parseExistingWindow,
} from "@/lib/campaigns/existing-metrics";

// Ported from the SaaS `app/api/workspaces/[id]/campaigns/discover/detail/route.ts` (Phase 7). Changed only where the
// conversion forces it: the workspace comes from the verified session (`requireWorkspace`,
// S3), authenticated FIRST, before the body or query is parsed; `id` below is that
// workspace's id, so every repo call is still workspace-scoped; actor ids are the Shopify
// staff `sub` (S6) — the SaaS fell back to the workspace owner, which does not exist here,
// so an absent `sub` records as "".

// ─────────────────────────────────────────────────────────────────────────────
// DETAIL — one existing campaign: a daily series and its ad groups / ad sets.
//
// A POST for the same reason as `discover`: metered platform reads, so the
// merchant asks. READ-ONLY and TRANSIENT — nothing is written or stored.
//
// The two halves are reported separately (`seriesError`, `breakdownError`), so
// one failing never hides the other, and a failed read is never an empty list.
//
// TENANCY. The credential is the workspace's own. Google's customer is named in
// the request path, so only the connected account is reachable. Meta addresses a
// campaign by a global id, so the campaign's `account_id` is checked against the
// connected ad account BEFORE any insight is read.
// ─────────────────────────────────────────────────────────────────────────────

const bodySchema = z
  .object({
    platform: z.enum(["google", "meta"]),
    campaignId: z.string().regex(/^\d{1,32}$/),
    days: z.number(),
  })
  .strict();

const META_PRESET = { 7: "last_7d", 14: "last_14d", 30: "last_30d" } as const;

export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  const days = parsed.success ? parseExistingWindow(parsed.data.days) : null;
  if (!parsed.success || days === null) {
    return NextResponse.json({ error: "Choose a campaign and 7, 14 or 30 days." }, { status: 400 });
  }
  const { platform, campaignId } = parsed.data;

  if (platform === "google") {
    const connection = await findGoogleConnection(id);
    if (!connection?.customerId) {
      return NextResponse.json({ error: "Connect a Google Ads account first." }, { status: 409 });
    }
    const detail = await readGoogleCampaignDetail({
      workspaceId: id,
      customerId: connection.customerId,
      campaignId,
      days,
    });
    return NextResponse.json({
      ok: true,
      platform,
      days,
      currencyCode: connection.currencyCode ?? null,
      breakdownLabel: "Ad groups",
      series: detail.series.ok ? detail.series.days : [],
      seriesError: detail.series.ok ? null : detail.series.message,
      breakdown: detail.adGroups.ok ? detail.adGroups.rows : [],
      breakdownError: detail.adGroups.ok ? null : detail.adGroups.message,
      note: "Read live from Google Ads just now. Ad groups with no delivery in the window are not listed. Nothing was stored or changed.",
    });
  }

  const connection = await findMetaConnection(id);
  if (!connection?.adAccountId) {
    return NextResponse.json({ error: "Connect Meta and choose an ad account first." }, { status: 409 });
  }
  const owner = await readMetaCampaignStatus(id, campaignId);
  if (!owner.ok) {
    return NextResponse.json({ ok: false, error: owner.message }, { status: 502 });
  }
  const strip = (v: unknown) => String(v ?? "").replace(/^act_/, "");
  if (strip(owner.value.accountId) !== strip(connection.adAccountId)) {
    // Same answer as a campaign that does not exist: nothing about other accounts.
    return NextResponse.json({ error: "That campaign is not on the connected ad account." }, { status: 404 });
  }

  const [daily, adSets] = await Promise.all([
    readCampaignInsightsPreset({
      workspaceId: id,
      metaCampaignId: campaignId,
      level: "campaign",
      daily: true,
      datePreset: META_PRESET[days],
      fields: META_INSIGHT_FIELDS.campaign,
    }),
    readCampaignInsightsPreset({
      workspaceId: id,
      metaCampaignId: campaignId,
      level: "adset",
      daily: false,
      datePreset: META_PRESET[days],
      fields: META_INSIGHT_FIELDS.adset,
    }),
  ]);
  return NextResponse.json({
    ok: true,
    platform,
    days,
    currencyCode: connection.currencyCode ?? null,
    breakdownLabel: "Ad sets",
    series: daily.ok ? metaDailySeries(daily.value.rows) : [],
    seriesError: daily.ok ? null : daily.message,
    breakdown: adSets.ok ? metaAdSetBreakdown(adSets.value.rows) : [],
    breakdownError: adSets.ok ? null : adSets.message,
    note: "Read live from Meta just now. Days and ad sets with no delivery are not listed. Nothing was stored or changed.",
  });
}
