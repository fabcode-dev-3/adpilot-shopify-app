"use client";

import { useState } from "react";
import type { KeywordRow } from "./types";
import {
  NOT_MEASURED,
  adGroupLabel,
  formatBidRange,
  formatCompetition,
  formatScore,
  formatTrend,
  formatVolume,
  funnelLabel,
  KEYWORD_PAGE_SIZE,
  pageOf,
  matchTypeLabel,
  polarisBadgeTone,
  priorityLabel,
  priorityTone,
  verdictLabel,
  verdictTone,
} from "./helpers";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/keywords/
// KeywordsTable.tsx. Same props, same columns in the same order, same paging. Changed
// only where the conversion forces it: the raw <table> in a ScrollArea is an `s-table`
// (which scrolls itself), checkboxes are `s-checkbox` (their `aria-label` is
// `accessibilityLabel`), badges are `s-badge` (tone mapped by `polarisBadgeTone`), and
// the pager's <nav aria-label> is an `s-box accessibilityRole="navigation"`.
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// THE KEYWORD PLANNER RESULTS TABLE.
//
// The column set is the reference's, in the reference's order: Ad Group,
// Keyword, Status, Reason, Priority, Priority Score, Funnel, Match, Volume,
// Competition, Bid Range, 3-month and YoY trend. It is not a shortened "SaaS
// version" — a merchant deciding which two hundred of five hundred keywords to
// spend on needs every column that decision was made from, and a table that
// hides the reason a keyword was excluded makes the exclusion unarguable.
//
// THE CHECKBOX IS `enabled`, WHICH IS WHAT THE LAUNCH READS. Not a display
// state, not a local selection — ticking writes, and `launchableScope` reads the
// same field. See lib/keywords/selection.ts for why the tick moves three fields.
// ─────────────────────────────────────────────────────────────────────────────

export function KeywordsTable({
  rows,
  currencyCode,
  busyIds,
  disabled,
  allChecked,
  onToggle,
  onToggleAll,
  onDelete,
}: {
  rows: KeywordRow[];
  currencyCode: string | null;
  busyIds: ReadonlySet<string>;
  disabled: boolean;
  allChecked: boolean;
  onToggle: (row: KeywordRow, enabled: boolean) => void;
  onToggleAll: (enabled: boolean) => void;
  onDelete: (row: KeywordRow) => void;
}) {
  const bidHeader = currencyCode ? `Bid range (${currencyCode})` : "Bid range";

  // 1,000 rows a page. The requested page is clamped, so removing rows can never
  // leave the merchant on a page past the end. The header tick and every action
  // still act on ALL rows (what launches), not only the page in view.
  const [requestedPage, setRequestedPage] = useState(1);
  const view = pageOf(rows.length, requestedPage);
  const visibleRows = rows.slice(view.start, view.end);
  const pager = view.paged ? <Pager view={view} onPage={setRequestedPage} /> : null;

  return (
    <s-stack gap="small-200">
      {pager}
      {/* Thirteen columns do not fit a phone and must not be dropped to make them:
          `s-table` scrolls (or stacks) itself, the page does not. */}
      <s-table>
        <s-table-header-row>
          <s-table-header>
            <s-checkbox
              accessibilityLabel={
                view.paged
                  ? `Select every keyword (all ${view.total.toLocaleString()}, not only this page)`
                  : "Select every keyword"
              }
              checked={allChecked}
              disabled={disabled || rows.length === 0}
              onChange={(event) => onToggleAll(event.currentTarget.checked)}
            />
          </s-table-header>
          <s-table-header listSlot="secondary">Ad group</s-table-header>
          <s-table-header listSlot="primary">Keyword</s-table-header>
          <s-table-header listSlot="inline">Status</s-table-header>
          <s-table-header>Reason</s-table-header>
          <s-table-header>Priority</s-table-header>
          <s-table-header format="numeric">Score</s-table-header>
          <s-table-header>Funnel</s-table-header>
          <s-table-header>Match</s-table-header>
          <s-table-header format="numeric">Volume</s-table-header>
          <s-table-header>Competition</s-table-header>
          <s-table-header format="numeric">{bidHeader}</s-table-header>
          <s-table-header format="numeric">3 mo</s-table-header>
          <s-table-header format="numeric">YoY</s-table-header>
          <s-table-header>Actions</s-table-header>
        </s-table-header-row>
        <s-table-body>
          {visibleRows.map((row) => {
            const busy = busyIds.has(row._id);
            return (
              <s-table-row key={row._id}>
                <s-table-cell>
                  <s-checkbox
                    accessibilityLabel={`Include ${row.text}`}
                    checked={row.enabled}
                    disabled={disabled || busy}
                    onChange={(event) => onToggle(row, event.currentTarget.checked)}
                  />
                </s-table-cell>
                <s-table-cell>
                  <s-text color="subdued">{adGroupLabel(row.adGroupName)}</s-text>
                </s-table-cell>
                <s-table-cell>
                  <s-text type="strong">{row.text}</s-text>
                </s-table-cell>
                <s-table-cell>
                  <s-badge tone={polarisBadgeTone(verdictTone(row.verdict))}>
                    {verdictLabel(row.verdict)}
                  </s-badge>
                </s-table-cell>
                {/* The classifier's own sentence. Truncating it would leave the
                    merchant with a verdict and no argument. */}
                <s-table-cell>
                  <s-text color="subdued">{row.excludeReason ?? NOT_MEASURED}</s-text>
                </s-table-cell>
                <s-table-cell>
                  {row.priorityLabel ? (
                    <s-badge tone={polarisBadgeTone(priorityTone(row.priorityLabel))}>
                      {priorityLabel(row.priorityLabel)}
                    </s-badge>
                  ) : (
                    <s-text color="subdued">{NOT_MEASURED}</s-text>
                  )}
                </s-table-cell>
                <s-table-cell>{formatScore(row.priorityScore)}</s-table-cell>
                <s-table-cell>{funnelLabel(row.funnelStage)}</s-table-cell>
                <s-table-cell>{matchTypeLabel(row.matchType)}</s-table-cell>
                <s-table-cell>{formatVolume(row.avgMonthlySearches)}</s-table-cell>
                <s-table-cell>{formatCompetition(row.competition)}</s-table-cell>
                <s-table-cell>
                  {formatBidRange(row.topOfPageBidLowMicros, row.topOfPageBidHighMicros)}
                </s-table-cell>
                <s-table-cell>{formatTrend(row.trend3m)}</s-table-cell>
                <s-table-cell>{formatTrend(row.trendYoy)}</s-table-cell>
                <s-table-cell>
                  <s-button
                    variant="tertiary"
                    disabled={disabled || busy}
                    onClick={() => onDelete(row)}
                    accessibilityLabel={`Remove ${row.text}`}
                  >
                    Remove
                  </s-button>
                </s-table-cell>
              </s-table-row>
            );
          })}
        </s-table-body>
      </s-table>
      {pager}
    </s-stack>
  );
}

function Pager({ view, onPage }: { view: ReturnType<typeof pageOf>; onPage: (page: number) => void }) {
  const nf = (n: number) => n.toLocaleString("en-US");
  return (
    <s-box accessibilityRole="navigation" accessibilityLabel="Keyword pages">
      <s-stack direction="inline" gap="small-200" alignItems="center" justifyContent="space-between">
        <s-text color="subdued">
          {`Showing ${nf(view.start + 1)}–${nf(view.end)} of ${nf(view.total)} keywords · ${nf(KEYWORD_PAGE_SIZE)} per page`}
        </s-text>
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-button disabled={view.page <= 1} onClick={() => onPage(view.page - 1)}>
            Previous
          </s-button>
          <s-text>{`Page ${nf(view.page)} of ${nf(view.pageCount)}`}</s-text>
          <s-button disabled={view.page >= view.pageCount} onClick={() => onPage(view.page + 1)}>
            Next
          </s-button>
        </s-stack>
      </s-stack>
    </s-box>
  );
}
