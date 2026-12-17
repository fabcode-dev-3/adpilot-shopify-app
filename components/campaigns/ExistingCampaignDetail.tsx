"use client";

import { useState } from "react";
import { formatMicros } from "@/components/ui/format";
import { PerformanceCharts } from "@/components/campaigns/stats/PerformanceCharts";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// One existing campaign in detail. READ-ONLY and TRANSIENT, fetched on a click
// and held in this component's state only. The server decides what is shown.
//
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/ExistingCampaignDetail.tsx.
// Same state, handler and wording. Changed only where the conversion forces it: no
// `workspaceId` prop (S3), the route is `/api/campaigns/discover/detail`; Button →
// `s-button`, Alert → `s-banner`, the ScrollArea + `<table>` → `s-table`.

type Platform = "google" | "meta";

interface Metrics {
  spendMicros: number | null;
  impressions: number | null;
  clicks: number | null;
  ctr: number | null;
  cpcMicros: number | null;
  conversions: number | null;
  costPerConversionMicros: number | null;
  roas: number | null;
}

interface Detail {
  days: number;
  currencyCode: string | null;
  breakdownLabel: string;
  series: {
    dateKey: string;
    impressions: number | null;
    clicks: number | null;
    costMicros: number | null;
    conversions: number | null;
    conversionValueMicros: number | null;
  }[];
  seriesError: string | null;
  breakdown: { id: string; name: string; status: string | null; metrics: Metrics }[];
  breakdownError: string | null;
  note: string;
}

const count = (n: number | null) => (n === null ? "—" : Math.round(n).toLocaleString("en-US"));
const money = (n: number | null, currency: string | null) => (n === null ? "—" : formatMicros(n, currency));

export function ExistingCampaignDetail({
  platform,
  campaignId,
  days,
}: {
  platform: Platform;
  campaignId: string;
  days: number;
}) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);

  async function load() {
    if (loading) return;
    setOpen(true);
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/campaigns/discover/detail`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ platform, campaignId, days }),
      });
      const body = (await response.json().catch(() => null)) as (Partial<Detail> & { error?: string }) | null;
      if (!response.ok || !body?.series) {
        setError(body?.error ?? "Could not read this campaign.");
        return;
      }
      setDetail(body as Detail);
    } catch {
      setError("Could not reach AutoAds AI. Nothing was changed.");
    } finally {
      setLoading(false);
    }
  }

  const conversionLabel = platform === "google" ? "Conversions" : "Purchases";

  return (
    <s-stack gap="small-300">
      <s-stack direction="inline" gap="small-200">
        <s-button variant="tertiary" loading={loading} onClick={load}>
          {detail ? `Refresh details (${days}d)` : `Show details (${days}d)`}
        </s-button>
        {open && !loading ? (
          <s-button variant="tertiary" onClick={() => setOpen(false)}>
            Hide
          </s-button>
        ) : null}
      </s-stack>

      {open && error ? (
        <s-banner tone="critical" heading="Details could not be read">
          <s-paragraph>{error} Nothing was assumed.</s-paragraph>
          <AskAssistantButton />
        </s-banner>
      ) : null}

      {open && detail ? (
        <s-stack gap="base">
          {detail.seriesError ? (
            <s-banner tone="warning" heading="The daily series could not be read">
              <s-paragraph>{detail.seriesError}</s-paragraph>
              <AskAssistantButton />
            </s-banner>
          ) : (
            <PerformanceCharts
              series={detail.series}
              currency={detail.currencyCode}
              targetCostMicros={null}
              conversionLabel={conversionLabel}
            />
          )}

          {detail.breakdownError ? (
            <s-banner tone="warning" heading={`${detail.breakdownLabel} could not be read`}>
              <s-paragraph>{detail.breakdownError}</s-paragraph>
              <AskAssistantButton />
            </s-banner>
          ) : detail.breakdown.length === 0 ? (
            <s-text color="subdued">
              No {detail.breakdownLabel.toLowerCase()} reported delivery in the last {detail.days} days — not a measured
              zero.
            </s-text>
          ) : (
            <s-section padding="none" accessibilityLabel={detail.breakdownLabel}>
              <s-table>
                <s-table-header-row>
                  <s-table-header listSlot="primary">{detail.breakdownLabel.replace(/s$/, "")}</s-table-header>
                  <s-table-header format="currency">Spend</s-table-header>
                  <s-table-header format="numeric">Impr.</s-table-header>
                  <s-table-header format="numeric">Clicks</s-table-header>
                  <s-table-header format="numeric">CTR</s-table-header>
                  <s-table-header format="numeric">{conversionLabel}</s-table-header>
                  <s-table-header format="currency">Cost / conv.</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {detail.breakdown.map((row) => (
                    <s-table-row key={row.id}>
                      <s-table-cell>{row.name}</s-table-cell>
                      <s-table-cell>{money(row.metrics.spendMicros, detail.currencyCode)}</s-table-cell>
                      <s-table-cell>{count(row.metrics.impressions)}</s-table-cell>
                      <s-table-cell>{count(row.metrics.clicks)}</s-table-cell>
                      <s-table-cell>
                        {row.metrics.ctr === null ? "—" : `${(row.metrics.ctr * 100).toFixed(2)}%`}
                      </s-table-cell>
                      <s-table-cell>
                        {row.metrics.conversions === null ? "—" : String(Math.round(row.metrics.conversions * 100) / 100)}
                      </s-table-cell>
                      <s-table-cell>{money(row.metrics.costPerConversionMicros, detail.currencyCode)}</s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            </s-section>
          )}
          <s-text color="subdued">
            {detail.note} Last {detail.days} days, in the ad account&apos;s own timezone, excluding today.
          </s-text>
        </s-stack>
      ) : null}
    </s-stack>
  );
}
