"use client";

import { useCallback, useState, type ReactNode } from "react";
import { formatMicros, formatNumber, formatPercent, NO_VALUE } from "@/components/ui/format";
import type { CampaignObjective } from "@/lib/domain/vocabulary";
import type { SkippedCheck, StatsFinding, AdviceKeyword } from "@/lib/google-ads/stats/advice";
import { conversionNoun } from "@/lib/google-ads/stats/advice";
import { GlossaryTip } from "@/components/polaris/GlossaryTip";
import type { GlossaryId } from "@/lib/ui/glossary";
import { PerformanceCharts, type SeriesDay } from "./PerformanceCharts";
import { AnalysisPanel } from "./AnalysisPanel";
import { KeywordBreakdown } from "./KeywordBreakdown";
import { OptimizerPanel, type OptimizerRun } from "./OptimizerPanel";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// THE STATS PAGE.
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/stats/StatsWorkspace.tsx.
// Same state, handlers, payload and wording. Changed only where the conversion forces it:
//   · S3: no `workspaceId` prop; the routes are `/api/campaigns/{campaignId}/stats` and
//     `/optimizer`.
//   · Markup: the window pill group → `s-button`s, Badge → `s-badge`, Alert → `s-banner`,
//     Stat → a bordered `s-box` metric tile (the label carries a `GlossaryTip`, which the
//     kit's StatTile cannot, its label being a string), the sticky section index → a row of
//     `s-link` anchors (not sticky: Polaris has no sticky container), the loading skeleton
//     → a "Loading…" line. A figure's reason, which was a hover title, is printed under it.
//
// ── THE PAGE OWNS THE WINDOW, NOT THE PANELS ──
//
// One `days` state, passed down: the Analysis, the keyword table and the daily table all
// read the same period by construction, because there is only one.
//
// ── A PAGE LOAD READS STORED ROWS. REFRESH IS THE ONLY THING THAT SPENDS ──
//
// §3.6.5: no third-party call on a page load. `GET` assembles from what this store already
// holds and says how complete it is; `POST` is the metered read from Google, and it happens
// only when the merchant presses the button. Changing the window is a GET.
//
// ── A FAILED REFRESH KEEPS THE FIGURES ON SCREEN ──
//
// The route degrades with `refreshError` and returns the stored view anyway.
//
// ── THE FIRST RENDER FETCHES NOTHING ──
//
// Both the stats view and the optimizer log arrive as PROPS (D24). Every fetch below is
// inside a handler, on something the merchant pressed.
// ─────────────────────────────────────────────────────────────────────────────

const WINDOWS = [7, 14, 30, 90] as const;

interface Derived {
  value: number | null;
  reason?: string;
}

interface StatsPayload {
  window: { from: string; to: string; days: number };
  totals: {
    impressions?: number | null;
    clicks?: number | null;
    costMicros?: number | null;
    conversions?: number | null;
    conversionValueMicros?: number | null;
  };
  derived: {
    ctr: Derived;
    averageCpcMicros: Derived;
    conversionRate: Derived;
    costPerConversionMicros: Derived;
    roas: Derived;
    cpmMicros: Derived;
  };
  coverage: { days: number; daysWithData: number; missingDays: string[]; complete: boolean };
  coverageNote: string | null;
  comparison: {
    window: { from: string; to: string; days: number };
    changes: { clicks: Derived; costMicros: Derived; conversions: Derived };
  } | null;
  series: SeriesDay[];
  headline: { key: string; label: string; value: Derived; because: string };
  keywords: readonly AdviceKeyword[];
  findings: readonly StatsFinding[];
  skipped: readonly SkippedCheck[];
  currencyCode: string | null;
  refreshed: boolean;
  refreshError?: string;
  daysRead?: number;
  daysWithNoActivity?: number;
}

const SECTIONS = [
  { id: "performance", label: "Performance" },
  { id: "analysis", label: "Analysis" },
  { id: "breakdown", label: "Where money went" },
  { id: "optimizer", label: "Optimizer" },
] as const;

/** A `Derived` rendered with its own reason. Never a zero. */
function derivedText(
  derived: Derived | undefined,
  render: (value: number) => string,
): { text: string; title?: string } {
  if (!derived || derived.value === null || !Number.isFinite(derived.value)) {
    return { text: NO_VALUE, title: derived?.reason };
  }
  return { text: render(derived.value) };
}

/** A period-on-period change as a short caption, with the direction in words. */
function changeNote(delta: Derived | undefined, lowerIsBetter: boolean, previousDays: number): string | undefined {
  if (!delta || delta.value === null || !Number.isFinite(delta.value)) return undefined;
  const pct = Math.abs(delta.value * 100);
  if (pct < 0.5) return `Unchanged on the previous ${previousDays} days`;
  const rounded = pct >= 10 ? Math.round(pct) : Math.round(pct * 10) / 10;
  const direction = delta.value > 0 ? "up" : "down";
  const good = lowerIsBetter ? delta.value < 0 : delta.value > 0;
  return `${direction} ${rounded}% on the previous ${previousDays} days${good ? "" : " — worth a look"}`;
}

/** One metric tile. The label may carry a glossary term; a note says why a dash is a dash. */
function Metric({
  label,
  term,
  value,
  note,
}: {
  label: ReactNode;
  term?: GlossaryId;
  value: string;
  note?: string;
}) {
  return (
    <s-box padding="base" border="base" borderRadius="base">
      <s-stack gap="small-200">
        <s-stack direction="inline" gap="small-100" alignItems="center">
          <s-text color="subdued">{label}</s-text>
          {term ? <GlossaryTip term={term} /> : null}
        </s-stack>
        <s-heading>{value}</s-heading>
        {note ? <s-text color="subdued">{note}</s-text> : null}
      </s-stack>
    </s-box>
  );
}

export function StatsWorkspace({
  campaignId,
  objective,
  targetCostMicros,
  initialDays,
  initialData,
  initialRuns,
}: {
  campaignId: string;
  objective: CampaignObjective;
  /**
   * The merchant's OWN cost target. Passed down rather than re-read, and null
   * when they have not set one — no target is shown in that case instead of
   * inventing a yardstick nobody chose.
   */
  targetCostMicros: number | null;
  initialDays: number;
  /** The server's own render of this campaign's stored figures. */
  initialData: StatsPayload;
  initialRuns: OptimizerRun[];
}) {
  const base = `/api/campaigns/${campaignId}`;

  const [days, setDays] = useState<number>(initialDays);
  const [data, setData] = useState<StatsPayload>(initialData);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [runs, setRuns] = useState<OptimizerRun[]>(initialRuns);
  const [running, setRunning] = useState(false);
  const [optimizerError, setOptimizerError] = useState<string | null>(null);

  const nouns = conversionNoun(objective);
  const conversionLabel = nouns.plural.replace(/^./, (c) => c.toUpperCase());

  // ── Changing the window. A GET over STORED rows, so it costs no quota, and
  //    it is a press rather than an effect — see the header.
  const selectWindow = useCallback(
    async (windowDays: number) => {
      if (windowDays === days) return;
      setDays(windowDays);
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(`${base}/stats?days=${windowDays}`);
        const body = (await res.json().catch(() => null)) as (StatsPayload & { error?: string }) | null;
        if (!res.ok || !body || body.error) {
          setError(body?.error ?? "These figures could not be read.");
          return;
        }
        setData(body);
      } catch {
        // NEVER SWALLOWED. A dropped request that left the page looking
        // unchanged would be indistinguishable from a period with no movement.
        setError("That did not reach AutoAds AI — check your connection and try again.");
      } finally {
        setLoading(false);
      }
    },
    [base, days],
  );

  // ── The metered read. THE ONLY THING ON THIS PAGE THAT CALLS GOOGLE. ──────
  const refresh = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    try {
      const res = await fetch(`${base}/stats?days=${days}`, { method: "POST" });
      const body = (await res.json().catch(() => null)) as (StatsPayload & { error?: string }) | null;
      if (!res.ok || !body || body.error) {
        setError(body?.error ?? "That refresh did not complete.");
        return;
      }
      setData(body);
    } catch {
      setError("That did not reach AutoAds AI — check your connection and try again.");
    } finally {
      setRefreshing(false);
    }
  }, [base, days]);

  const runOptimizer = useCallback(async () => {
    setRunning(true);
    setOptimizerError(null);
    try {
      const res = await fetch(`${base}/optimizer`, { method: "POST" });
      const body = (await res.json().catch(() => null)) as { runs?: OptimizerRun[]; error?: string } | null;
      if (!res.ok || !body || body.error) {
        setOptimizerError(body?.error ?? "The optimizer could not complete this run.");
        return;
      }
      setRuns(body.runs ?? []);
    } catch {
      setOptimizerError("That did not reach AutoAds AI — check your connection and try again.");
    } finally {
      setRunning(false);
    }
  }, [base]);

  const { totals, derived, coverage, comparison } = data;
  const currency = data.currencyCode;
  const previousDays = comparison?.window.days ?? data.window.days;

  const ctr = derivedText(derived.ctr, (v) => formatPercent(v, 2));
  const cpc = derivedText(derived.averageCpcMicros, (v) => formatMicros(v, currency));
  const cpa = derivedText(derived.costPerConversionMicros, (v) => formatMicros(v, currency));
  const headline = derivedText(data.headline.value, (v) =>
    data.headline.key === "roas" ? `${v.toFixed(2)}×` : formatMicros(v, currency),
  );

  return (
    <s-stack gap="large">
      {/* ── The window, and the one control that spends ──────────────────── */}
      <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="base" alignItems="center">
        <s-stack direction="inline" gap="small-100">
          {WINDOWS.map((preset) => (
            <s-button
              key={preset}
              variant={days === preset ? "primary" : "secondary"}
              disabled={loading}
              accessibilityLabel={`Reporting period: ${preset} days`}
              onClick={() => void selectWindow(preset)}
            >
              {preset} days
            </s-button>
          ))}
        </s-stack>
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-badge tone={coverage.complete ? "success" : "warning"}>
            {coverage.daysWithData} of {coverage.days} days read
          </s-badge>
          <s-button variant="secondary" icon="refresh" loading={refreshing} onClick={() => void refresh()}>
            Refresh from Google
          </s-button>
        </s-stack>
      </s-grid>

      {error ? (
        <s-banner tone="critical" heading="That did not work">
          <s-paragraph>{error}</s-paragraph>
          <AskAssistantButton />
        </s-banner>
      ) : null}

      {/* THE FIGURES STAY ON SCREEN while a new window loads. */}
      {loading ? <s-text color="subdued">Loading the {days}-day figures…</s-text> : null}

      {data.refreshError ? (
        <s-banner tone="warning" heading="The refresh could not be completed">
          <s-paragraph>
            {data.refreshError} The figures below are what was last read — nothing has been assumed from the failed
            read.
          </s-paragraph>
          <AskAssistantButton />
        </s-banner>
      ) : null}

      {/* A WINDOW THAT IS NOT FULLY READ SAYS SO. Absence is never presented as a whole answer. */}
      {data.coverageNote ? (
        <s-banner tone="info">
          <s-paragraph>{data.coverageNote}</s-paragraph>
        </s-banner>
      ) : null}

      {data.refreshed && typeof data.daysWithNoActivity === "number" && data.daysWithNoActivity > 0 ? (
        <s-banner tone="info">
          <s-paragraph>
            Google reported no activity for {data.daysWithNoActivity} day
            {data.daysWithNoActivity === 1 ? "" : "s"} in this period. Those days are left empty rather than written as
            zeros.
          </s-paragraph>
        </s-banner>
      ) : null}

      {/* ── Section index. Built from what actually renders. ──────────────── */}
      <s-stack direction="inline" gap="base">
        {SECTIONS.map((section) => (
          <s-link key={section.id} href={`#${section.id}`}>
            {section.label}
          </s-link>
        ))}
      </s-stack>

      {/* ── Performance ───────────────────────────────────────────────────── */}
      <s-box id="performance">
        <s-stack gap="base">
          <s-grid gridTemplateColumns="repeat(auto-fit, minmax(160px, 1fr))" gap="base">
            <Metric
              label="Spend"
              value={formatMicros(totals.costMicros ?? null, currency)}
              note={changeNote(comparison?.changes.costMicros, false, previousDays)}
            />
            <Metric
              label="Clicks"
              term="clicks"
              value={formatNumber(totals.clicks ?? null)}
              note={changeNote(comparison?.changes.clicks, false, previousDays)}
            />
            <Metric
              label="Impressions"
              term="impressions"
              value={formatNumber(totals.impressions ?? null)}
              note={
                totals.impressions === null || totals.impressions === undefined
                  ? "Not recorded in this period"
                  : undefined
              }
            />
            <Metric
              label={conversionLabel}
              term="conversions"
              value={formatNumber(totals.conversions ?? null)}
              note={changeNote(comparison?.changes.conversions, false, previousDays)}
            />
            <Metric label="CTR" term="ctr" value={ctr.text} note={ctr.title} />
            <Metric label="Avg. CPC" term="cpc" value={cpc.text} note={cpc.title} />
          </s-grid>

          {/* THE HEADLINE IS CHOSEN BY THE CAMPAIGN'S OWN OBJECTIVE, and the reason is
              printed rather than left mysterious. */}
          <s-box padding="base" border="base" borderRadius="base">
            <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="base" alignItems="center">
              <s-stack gap="small-200">
                <s-text color="subdued">{data.headline.label}</s-text>
                <s-heading>{headline.text}</s-heading>
                {headline.title ? <s-text color="subdued">{headline.title}</s-text> : null}
                <s-text color="subdued">{data.headline.because}</s-text>
              </s-stack>
              <s-stack gap="none">
                <s-text color="subdued">{nouns.costLabel}</s-text>
                <s-text type="strong">{cpa.text}</s-text>
                {cpa.title ? <s-text color="subdued">{cpa.title}</s-text> : null}
              </s-stack>
            </s-grid>
          </s-box>

          <PerformanceCharts
            series={data.series}
            currency={currency}
            targetCostMicros={targetCostMicros}
            conversionLabel={nouns.costLabel}
          />
        </s-stack>
      </s-box>

      {/* ── Analysis ──────────────────────────────────────────────────────── */}
      <s-box id="analysis">
        <AnalysisPanel findings={data.findings} skipped={data.skipped} refreshing={refreshing} />
      </s-box>

      {/* ── Where the money went ──────────────────────────────────────────── */}
      <s-box id="breakdown">
        <KeywordBreakdown
          keywords={data.keywords}
          currency={currency}
          campaignSpendMicros={totals.costMicros ?? null}
          campaignCpcMicros={derived.averageCpcMicros.value}
          conversionLabel={conversionLabel}
          windowDays={data.window.days}
        />
      </s-box>

      {/* ── Optimizer ─────────────────────────────────────────────────────── */}
      <s-box id="optimizer">
        <OptimizerPanel
          runs={runs}
          currency={currency}
          conversionLabel={conversionLabel}
          running={running}
          error={optimizerError}
          onRun={() => void runOptimizer()}
        />
      </s-box>

      <s-text color="subdued">
        {data.window.from} to {data.window.to}, in the connected account&rsquo;s own time zone. Google Ads remains the
        authority on live performance.
      </s-text>
    </s-stack>
  );
}
