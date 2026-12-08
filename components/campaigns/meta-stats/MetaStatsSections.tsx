import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import { LocalTime } from "@/components/polaris/LocalTime";
import { StatTile } from "@/components/polaris/StatTile";
import { GlossaryTip } from "@/components/polaris/GlossaryTip";
import { formatMicros, formatNumber, formatPercent, NO_VALUE } from "@/components/ui/format";
import { META_STATS_WINDOWS } from "@/lib/meta-ads/insights";
import type { MetaObjectPerformance, MetaStatsView, MetaTrendPoint } from "@/lib/meta-ads/stats-view";
import { formatTileValue } from "./format";
import { GLOSSARY, type GlossaryId } from "@/lib/ui/glossary";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 8) from ../adpilot-saas/components/campaigns/meta-stats/MetaStatsSections.tsx.
// Same exports, same props, same sentences. Changed only where the conversion forces it:
//   · The window picker's `Link` pills → `s-button`s with an `href` in an `s-button-group`
//     (the current window is `variant="primary"`). Still a navigation to `?days=`, so the
//     page re-renders on the server from saved rows.
//   · Alert → `s-banner` (`ProblemBanner` for the warning/critical ones), Card → `s-section`,
//     the tile grid → `s-grid` of tiles drawn like `StatTile` with the `GlossaryTip` beside
//     the label (as Phase 7's StatsWorkspace does), InfoTip → `GlossaryTip`.
//   · THE DAILY SPEND BAR CHART → two `StatTile`s (days with delivery reported, highest daily
//     spend) plus a daily `s-table` (CLAUDE.md §1: no charts). A day with no saved row — the
//     SaaS's hairline — shows "—", never 0. "No spend reported in this window." is kept.
//   · The raw `<table className="stack-table">` → `s-table` with a primary column (`s-table`
//     stacks itself on a narrow screen); missing figures stay "—".
//
// SERVER COMPONENTS. Everything here renders saved figures; nothing calls Meta
// and nothing re-decides a rule — the view (`buildMetaStatsView`) already did.
// ─────────────────────────────────────────────────────────────────────────────

export function MetaStatsWindowPicker({ base, days }: { base: string; days: number }) {
  return (
    <s-button-group accessibilityLabel="Reporting window">
      {META_STATS_WINDOWS.map((window) => (
        <s-button
          key={window}
          slot="secondary-actions"
          href={`${base}?days=${window}`}
          variant={window === days ? "primary" : "secondary"}
        >
          Last {window} days
        </s-button>
      ))}
    </s-button-group>
  );
}

export function MetaStatsNotices({ view }: { view: MetaStatsView }) {
  return (
    <s-stack gap="small-300">
      {view.lastRefreshFailed ? (
        <ProblemBanner tone="critical" heading="The last refresh could not read Meta">
          <s-paragraph>
            Attempted <LocalTime iso={view.attemptedAt} />. The figures below are from the last successful refresh (
            <LocalTime iso={view.fetchedAt} />) and were not changed.
          </s-paragraph>
        </ProblemBanner>
      ) : null}
      {view.partial.length > 0 ? (
        <ProblemBanner tone="warning" heading="Some figures could not be read in the last refresh">
          <s-paragraph>
            Not read: {view.partial.join(", ")}. What was read is shown; anything missing shows as {NO_VALUE} rather
            than as zero.
          </s-paragraph>
        </ProblemBanner>
      ) : null}
      {view.stale ? (
        <ProblemBanner tone="warning" heading="These figures may be out of date">
          <s-paragraph>
            Last refreshed <LocalTime iso={view.fetchedAt} />. Refresh to read the latest from Meta.
          </s-paragraph>
        </ProblemBanner>
      ) : null}
      {view.noDelivery ? (
        <s-banner tone="info" heading="No delivery in this window">
          <s-paragraph>
            Meta reported no impressions for this campaign between {view.since} and {view.until}. A paused campaign, or
            one still in review, delivers nothing.
          </s-paragraph>
        </s-banner>
      ) : null}
    </s-stack>
  );
}

export function MetaStatsTiles({ view }: { view: MetaStatsView }) {
  return (
    <s-grid gridTemplateColumns="repeat(auto-fit, minmax(180px, 1fr))" gap="base">
      {view.tiles.map((tile) => (
        <s-box key={tile.key} padding="base" border="base" borderRadius="base">
          <s-stack gap="small-200">
            <s-stack direction="inline" gap="small-100" alignItems="center">
              <s-text color="subdued">{tile.label}</s-text>
              {tile.key in GLOSSARY ? <GlossaryTip term={tile.key as GlossaryId} /> : null}
            </s-stack>
            <s-heading>{formatTileValue(tile, view.currencyCode)}</s-heading>
            {tile.reason ? <s-text color="subdued">{tile.reason}</s-text> : null}
          </s-stack>
        </s-box>
      ))}
    </s-grid>
  );
}

/** Daily spend. A day with no saved row is shown as a GAP ("—"), never a zero. */
export function MetaStatsTrend({ points, currency }: { points: MetaTrendPoint[]; currency: string | null }) {
  const max = Math.max(...points.map((p) => p.spendMicros ?? 0), 0);
  const reported = points.filter((p) => p.spendMicros !== null).length;
  return (
    <s-section heading="Daily spend">
      <s-stack gap="base">
        <s-text color="subdued">
          Each row is one day in the ad account&apos;s timezone. {NO_VALUE} is a day with no delivery reported.
        </s-text>
        {max <= 0 ? (
          <s-text color="subdued">No spend reported in this window.</s-text>
        ) : (
          <>
            <s-grid gridTemplateColumns="repeat(auto-fit, minmax(180px, 1fr))" gap="base">
              <StatTile
                label="Days with delivery reported"
                value={`${reported} of ${points.length}`}
                detail="A day with no figure had no delivery reported — it is not counted as zero."
              />
              <StatTile label="Highest daily spend" value={formatMicros(max, currency)} />
            </s-grid>
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Day</s-table-header>
                <s-table-header format="currency">Spend</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {points.map((point) => (
                  <s-table-row key={point.dateKey}>
                    <s-table-cell>{point.dateKey}</s-table-cell>
                    <s-table-cell>
                      {point.spendMicros === null ? NO_VALUE : formatMicros(point.spendMicros, currency)}
                    </s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          </>
        )}
      </s-stack>
    </s-section>
  );
}

export function MetaPerformanceTable({
  title,
  description,
  rows,
  currency,
  showParent = false,
}: {
  title: string;
  description: string;
  rows: MetaObjectPerformance[];
  currency: string | null;
  showParent?: boolean;
}) {
  return (
    <s-section heading={title}>
      <s-stack gap="base">
        <s-text color="subdued">{description}</s-text>
        {rows.length === 0 ? (
          <s-text color="subdued">No delivery reported at this level in this window.</s-text>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Name</s-table-header>
              {showParent ? <s-table-header>Ad set</s-table-header> : null}
              <s-table-header format="currency">Spend</s-table-header>
              <s-table-header format="numeric">
                Impr.
                <GlossaryTip term="impressions" />
              </s-table-header>
              <s-table-header format="numeric">Clicks</s-table-header>
              <s-table-header format="numeric">
                CTR
                <GlossaryTip term="ctr" />
              </s-table-header>
              <s-table-header format="currency">
                CPC
                <GlossaryTip term="cpc" />
              </s-table-header>
              <s-table-header format="numeric">Conv.</s-table-header>
              <s-table-header format="currency">
                CPA
                <GlossaryTip term="cpa" />
              </s-table-header>
              <s-table-header format="numeric">
                ROAS
                <GlossaryTip term="roas" />
              </s-table-header>
            </s-table-header-row>
            <s-table-body>
              {rows.map((row) => (
                <s-table-row key={row.objectId}>
                  <s-table-cell>{row.name ?? row.objectId}</s-table-cell>
                  {showParent ? <s-table-cell>{row.parentName ?? NO_VALUE}</s-table-cell> : null}
                  <s-table-cell>{formatMicros(row.spendMicros, currency)}</s-table-cell>
                  <s-table-cell>{formatNumber(row.impressions)}</s-table-cell>
                  <s-table-cell>{formatNumber(row.clicks)}</s-table-cell>
                  <s-table-cell>{formatPercent(row.ctr, 2)}</s-table-cell>
                  <s-table-cell>{formatMicros(row.cpcMicros, currency)}</s-table-cell>
                  <s-table-cell>{formatNumber(row.purchases)}</s-table-cell>
                  <s-table-cell>{formatMicros(row.cpaMicros, currency)}</s-table-cell>
                  <s-table-cell>{row.roas === null ? NO_VALUE : `${row.roas.toFixed(2)}×`}</s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-stack>
    </s-section>
  );
}
