import { formatMicros, formatNumber, NO_VALUE } from "@/components/ui/format";
import { StatTile } from "@/components/polaris/StatTile";

// ─────────────────────────────────────────────────────────────────────────────
// THE DAILY SERIES. Rebuilt in Polaris (Phase 7) from
// ../adpilot-saas/components/campaigns/stats/PerformanceCharts.tsx.
//
// CHANGED BECAUSE POLARIS CANNOT DRAW A CHART (CLAUDE.md §9, user decision 2026-12-04):
// the SVG bar and line charts become a metrics-card row plus ONE daily `s-table` carrying
// the same three series — daily spend, cost per conversion against the merchant's own
// target, and daily clicks. Same export, same props, same series arithmetic, same notes.
//
// ── A GAP IS SHOWN AS A GAP ──
//
// The SaaS broke its line at every day nothing was read. Here a day with no read shows
// "—" in its row, never 0: a zero would read as "the campaign stopped", which is a
// statement about the campaign rather than about our reading of it. The cards never total
// across gaps either — they say how many days were read and the largest figure read.
//
// ── COST PER CONVERSION IS NULL ON A DAY WITH NO CONVERSIONS ──
//
// Not zero and not the spend. A day that spent and sold nothing has no cost per sale.
//
// ── EVERY VALUE IS THE ACCOUNT'S OWN CURRENCY ── never a hardcoded symbol.
// ─────────────────────────────────────────────────────────────────────────────

export interface SeriesDay {
  dateKey: string;
  impressions?: number | null;
  clicks?: number | null;
  costMicros?: number | null;
  conversions?: number | null;
  conversionValueMicros?: number | null;
}

function dayLabel(dateKey: string): string {
  // Parsed as parts rather than through `new Date(dateKey)`: the string is an
  // ACCOUNT-LOCAL calendar day, and letting the browser apply its own zone to it
  // shifts every label by a day for half the world.
  const [, month, day] = dateKey.split("-");
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const index = Number(month) - 1;
  return `${Number(day)} ${MONTHS[index] ?? month}`;
}

const num = (value: number | null | undefined): number | null => (typeof value === "number" ? value : null);

function maxOf(values: (number | null)[]): number | null {
  const read = values.filter((v): v is number => v !== null);
  return read.length > 0 ? Math.max(...read) : null;
}

export function PerformanceCharts({
  series,
  currency,
  targetCostMicros,
  conversionLabel,
}: {
  series: SeriesDay[];
  currency: string | null;
  targetCostMicros: number | null;
  conversionLabel: string;
}) {
  if (series.length === 0) {
    return (
      <s-box padding="base" border="base" borderRadius="base">
        <s-text color="subdued">No days in this window yet.</s-text>
      </s-box>
    );
  }

  const rows = series.map((day) => {
    const cost = num(day.costMicros);
    const conversions = num(day.conversions);
    return {
      dateKey: day.dateKey,
      label: dayLabel(day.dateKey),
      spend: cost,
      cpa: cost !== null && conversions !== null && conversions > 0 ? cost / conversions : null,
      clicks: num(day.clicks),
    };
  });

  const daysWithSpend = rows.filter((row) => row.spend !== null).length;
  const peakSpend = maxOf(rows.map((row) => row.spend));
  const peakClicks = maxOf(rows.map((row) => row.clicks));
  const cpaLabel = `Daily ${conversionLabel.toLowerCase()}`;

  return (
    <s-stack gap="base">
      <s-grid gridTemplateColumns="repeat(auto-fit, minmax(180px, 1fr))" gap="base">
        <StatTile
          label="Days with spend read"
          value={`${daysWithSpend} of ${rows.length}`}
          detail="A day with no figure was not read — it is not a day with no spend."
        />
        <StatTile
          label="Highest daily spend"
          value={peakSpend === null || peakSpend <= 0 ? null : formatMicros(peakSpend, currency)}
          unsetReason="No spend recorded in this period."
        />
        <StatTile
          label="Your target"
          value={targetCostMicros ? formatMicros(targetCostMicros, currency) : null}
          unsetReason="No cost target is set, so none is shown."
          detail={targetCostMicros ? `Compare with the ${cpaLabel.toLowerCase()} column.` : undefined}
        />
        <StatTile
          label="Highest daily clicks"
          value={peakClicks === null ? null : formatNumber(peakClicks) || NO_VALUE}
          unsetReason="Nothing recorded for this metric in this period."
        />
      </s-grid>

      <s-section padding="none" accessibilityLabel="Daily figures">
        <s-table>
          <s-table-header-row>
            <s-table-header listSlot="primary">Day</s-table-header>
            <s-table-header format="currency">Daily spend</s-table-header>
            <s-table-header format="currency">{cpaLabel}</s-table-header>
            <s-table-header format="numeric">Daily clicks</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {rows.map((row) => (
              <s-table-row key={row.dateKey}>
                <s-table-cell>{row.label}</s-table-cell>
                <s-table-cell>{row.spend === null ? NO_VALUE : formatMicros(row.spend, currency)}</s-table-cell>
                <s-table-cell>{row.cpa === null ? NO_VALUE : formatMicros(row.cpa, currency)}</s-table-cell>
                <s-table-cell>{row.clicks === null ? NO_VALUE : formatNumber(row.clicks) || NO_VALUE}</s-table-cell>
              </s-table-row>
            ))}
          </s-table-body>
        </s-table>
      </s-section>
      <s-text color="subdued">
        {NO_VALUE} means that day was not read. Days with no conversions carry no cost per conversion, so that column
        shows {NO_VALUE} there.
      </s-text>
    </s-stack>
  );
}
