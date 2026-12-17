"use client";

import { formatMicros, formatNumber, formatDateTime } from "@/components/ui/format";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// THE OPTIMIZER LOG.
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/stats/OptimizerPanel.tsx.
// Same props, type and wording; Card → `s-section`, Button → `s-button`, Alert →
// `s-banner`, EmptyState → a bordered `s-box` with the same title and description.
//
// ── WHAT THE BUTTON DOES, SAID ON THE BUTTON ──
//
// Decision **D1**: no platform auto-pauses a campaign. So "Run optimizer" here
// evaluates the deterministic rules over the figures already read and RECORDS
// the conclusion. It changes nothing on Google Ads, and the panel says so.
//
// ── A RUN IS FROZEN WITH ITS FIGURES ──
//
// Each row carries the window totals as that run read them, so a conclusion
// stays checkable after a re-sync legitimately updates a day.
// ─────────────────────────────────────────────────────────────────────────────

export interface OptimizerRun {
  id: string;
  ranAt: string;
  windowFrom: string;
  windowTo: string;
  daysWithData: number;
  impressions?: number | null;
  clicks?: number | null;
  costMicros?: number | null;
  conversions?: number | null;
  actionTaken: string;
  findingCount: number;
  criticalCount: number;
  summary: string;
  findingTitles: string[];
}

export function OptimizerPanel({
  runs,
  currency,
  conversionLabel,
  running,
  error,
  onRun,
}: {
  runs: OptimizerRun[];
  currency: string | null;
  conversionLabel: string;
  running: boolean;
  error: string | null;
  onRun: () => void;
}) {
  return (
    <s-section heading="Optimizer">
      <s-stack gap="base">
        <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="base" alignItems="start">
          <s-text color="subdued">
            Evaluates the checks over the figures already read and records what it concluded. It never changes your
            campaign — AutoAds AI reports, and the decision stays yours.
          </s-text>
          <s-button variant="secondary" icon="wand" loading={running} onClick={onRun}>
            Run optimizer
          </s-button>
        </s-grid>

        {error ? (
          <s-banner tone="critical" heading="That run did not complete">
            <s-paragraph>{error}</s-paragraph>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {runs.length === 0 ? (
          <s-box padding="large" border="base" borderRadius="base">
            <s-stack gap="small-200" alignItems="center">
              <s-icon type="chart-vertical" />
              <s-text type="strong">No optimizer runs yet</s-text>
              <s-text color="subdued">
                Run it to evaluate this campaign&apos;s figures against your own targets and keep a dated record of what
                it found. Nothing on your Google Ads account changes.
              </s-text>
            </s-stack>
          </s-box>
        ) : (
          <s-stack gap="small-300">
            {runs.map((run) => (
              <s-box key={run.id} padding="base" border="base" borderRadius="base">
                <s-stack gap="small-200">
                  <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="small-200" alignItems="start">
                    <s-stack gap="none">
                      <s-text type="strong">{formatDateTime(run.ranAt)}</s-text>
                      <s-text color="subdued">
                        {run.windowFrom} → {run.windowTo} · {run.daysWithData} day
                        {run.daysWithData === 1 ? "" : "s"} of data
                      </s-text>
                    </s-stack>
                    <s-stack direction="inline" gap="small-200">
                      {run.criticalCount > 0 ? (
                        <s-badge tone="critical">{run.criticalCount} needing attention</s-badge>
                      ) : null}
                      <s-badge tone={run.findingCount > 0 ? "warning" : "neutral"}>
                        {run.findingCount} finding{run.findingCount === 1 ? "" : "s"}
                      </s-badge>
                      {/* WHAT THE RUN DID. `reported` on every row this app writes — D1. */}
                      <s-badge tone="neutral">
                        {run.actionTaken === "reported" ? "Nothing changed" : run.actionTaken}
                      </s-badge>
                    </s-stack>
                  </s-grid>

                  <s-paragraph>{run.summary}</s-paragraph>

                  {/* The figures this run actually saw. */}
                  <s-stack direction="inline" gap="base">
                    {[
                      { label: "Spend", value: formatMicros(run.costMicros ?? null, currency) },
                      { label: "Clicks", value: formatNumber(run.clicks ?? null) },
                      { label: "Impressions", value: formatNumber(run.impressions ?? null) },
                      { label: conversionLabel, value: formatNumber(run.conversions ?? null) },
                    ].map((metric) => (
                      <s-stack key={metric.label} direction="inline" gap="small-100">
                        <s-text color="subdued">{metric.label}</s-text>
                        <s-text type="strong">{metric.value}</s-text>
                      </s-stack>
                    ))}
                  </s-stack>

                  {run.findingTitles.length > 0 ? (
                    <s-unordered-list>
                      {run.findingTitles.map((title, i) => (
                        <s-list-item key={i}>{title}</s-list-item>
                      ))}
                    </s-unordered-list>
                  ) : null}
                </s-stack>
              </s-box>
            ))}
          </s-stack>
        )}
      </s-stack>
    </s-section>
  );
}
