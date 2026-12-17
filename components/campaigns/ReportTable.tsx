import { formatDate, formatMicros, formatNumber, formatRelative, NO_VALUE } from "@/components/ui/format";
import { GlossaryTip } from "@/components/polaris/GlossaryTip";

// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/ReportTable.tsx.
// Same columns, formatters and note. The raw `<table>` + ScrollArea + phone "stack" CSS
// become one `s-table` (a table on wide screens, a labelled list on narrow ones); InfoTip →
// GlossaryTip. A missing figure is still "—", never 0.

export interface ReportDay {
  dateKey: string;
  impressions: number | null;
  clicks: number | null;
  costMicros: number | null;
  conversions: number | null;
  fetchedAt: Date | string;
}

/**
 * Daily figures for one campaign.
 *
 * ── EVERY ABSENT FIGURE IS AN EM DASH ──
 *
 * A stored day can legitimately have a clicks count and no conversions count,
 * because the read that produced it may not have included one. Those render as
 * `—`, never as 0: displaying a zero for "we do not have this" is the exact
 * confusion between a gap and a result that this product's data rules forbid.
 *
 * ── AND SO THERE IS NO TOTALS ROW ──
 *
 * Summing a column across days with gaps in it produces a number that looks
 * authoritative and is not.
 */
export function ReportTable({ days, currency }: { days: ReportDay[]; currency: string | null }) {
  return (
    <s-stack gap="small-300">
      <s-table>
        <s-table-header-row>
          <s-table-header listSlot="primary">Day</s-table-header>
          <s-table-header format="numeric">
            Impressions
            <GlossaryTip term="impressions" />
          </s-table-header>
          <s-table-header format="numeric">
            Clicks
            <GlossaryTip term="clicks" />
          </s-table-header>
          <s-table-header format="currency">Cost</s-table-header>
          <s-table-header format="numeric">
            Conversions
            <GlossaryTip term="conversions" />
          </s-table-header>
          <s-table-header>Read</s-table-header>
        </s-table-header-row>
        <s-table-body>
          {days.map((day) => (
            <s-table-row key={day.dateKey}>
              <s-table-cell>{formatDate(`${day.dateKey}T00:00:00`)}</s-table-cell>
              <s-table-cell>{formatNumber(day.impressions)}</s-table-cell>
              <s-table-cell>{formatNumber(day.clicks)}</s-table-cell>
              <s-table-cell>{formatMicros(day.costMicros, currency)}</s-table-cell>
              <s-table-cell>{formatNumber(day.conversions)}</s-table-cell>
              <s-table-cell>{formatRelative(day.fetchedAt)}</s-table-cell>
            </s-table-row>
          ))}
        </s-table-body>
      </s-table>
      <s-text color="subdued">
        {NO_VALUE} means that figure was not part of the read, not that it was zero. Days absent
        from this table were never read. There is deliberately no totals row: summing across gaps
        would produce a number AutoAds AI cannot stand behind.
      </s-text>
    </s-stack>
  );
}
