import {
  CAMPAIGN_STATUS_LABELS,
  CAMPAIGN_TYPE_LABELS,
  formatMicros,
  formatMinorUnits,
  formatRelative,
} from "@/components/ui/format";
import { liveHref } from "@/lib/ui/live-routes";

import { partitionLaunched, statsHref, type LaunchedRow } from "./launched-rows";

export type { LaunchedRow };

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/LaunchedTable.tsx.
// Same rows, columns, links and wording. Changed only where the conversion forces it:
//   · S3: no `workspaceId` prop; links are `/app/...`. Meta build and Meta stats links go
//     through `liveHref()` (Phase 8) and render as text until those pages exist.
//   · The desktop `<table>` + mobile card list become ONE `s-table`, whose `auto` variant is
//     a table on wide screens and a list on narrow ones — the same rows rendered once, with
//     the stats link in both layouts.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Launched campaigns.
 *
 * ── REMOVED CAMPAIGNS ARE NOT IN THIS TABLE ──
 *
 * `partitionLaunched` takes them out, and the page gives them their own
 * section. The filter lives here rather than only at the call site so a second
 * caller cannot reintroduce the bug by passing every row in.
 *
 * ── "AS LAST CONFIRMED" IS PART OF THE STATUS, NOT A FOOTNOTE ──
 *
 * The status column carries its confirmation time. Stored status is explicitly
 * NOT the platform's live truth, so a badge alone would be a claim this app
 * cannot support; `unknown` is a first-class value for the same reason and is
 * rendered as such rather than being smoothed into "paused".
 */
export function LaunchedTable({
  rows: given,
}: {
  /** Both platforms in one array — each row carries its own `platform`. */
  rows: LaunchedRow[];
}) {
  // ONLY THE ACTIVE ONES. A campaign Google has confirmed is REMOVED is not a
  // campaign to manage; the page renders those in their own section.
  const { active: rows } = partitionLaunched(given);

  return (
    <s-section padding="none" accessibilityLabel="Launched campaigns">
      <s-table>
        <s-table-header-row>
          <s-table-header listSlot="primary">Campaign</s-table-header>
          <s-table-header>Type</s-table-header>
          <s-table-header format="currency">Daily budget</s-table-header>
          <s-table-header listSlot="secondary">Status as last confirmed</s-table-header>
          <s-table-header>Launched</s-table-header>
          <s-table-header>Stats</s-table-header>
        </s-table-header-row>
        <s-table-body>
          {rows.map((row) => {
            const build = buildHref(row);
            // BOTH PLATFORMS. Meta's page reads its own saved insights, refreshed on a press.
            const stats = liveHref(statsHref(row));
            return (
              <s-table-row key={`${row.platform}-${row.id}`}>
                <s-table-cell>
                  <s-stack direction="inline" gap="small-200" alignItems="center">
                    <s-icon type={row.platform === "google" ? "search" : "social-ad"} />
                    {build ? <s-link href={build}>{row.name}</s-link> : <s-text type="strong">{row.name}</s-text>}
                  </s-stack>
                </s-table-cell>
                <s-table-cell>{CAMPAIGN_TYPE_LABELS[row.type] ?? row.type}</s-table-cell>
                <s-table-cell>{budgetText(row.budgetLabel)}</s-table-cell>
                <s-table-cell>
                  <StatusCell row={row} />
                </s-table-cell>
                <s-table-cell>{formatRelative(row.launchedAt)}</s-table-cell>
                <s-table-cell>
                  {stats ? <s-link href={stats}>View stats</s-link> : <s-text color="subdued">View stats</s-text>}
                </s-table-cell>
              </s-table-row>
            );
          })}
        </s-table-body>
      </s-table>
    </s-section>
  );
}

function buildHref(row: LaunchedRow): string | null {
  return row.platform === "google"
    ? `/app/pipelines/${row.pipelineId}`
    : liveHref(`/app/meta-pipelines/${row.pipelineId}`);
}

function budgetText(budget: LaunchedRow["budgetLabel"]) {
  if ("micros" in budget) return `${formatMicros(budget.micros, budget.currency)}/day`;
  return `${formatMinorUnits(budget.minorUnits, budget.currency)}/day`;
}

function StatusCell({ row }: { row: LaunchedRow }) {
  const tone =
    row.status === "enabled"
      ? "success"
      : row.status === "paused"
        ? "warning"
        : row.status === "removed"
          ? "neutral"
          : "info";

  return (
    <s-stack gap="none">
      <s-badge tone={tone}>{CAMPAIGN_STATUS_LABELS[row.status] ?? row.status}</s-badge>
      <s-text color="subdued">
        {row.statusConfirmedAt ? `confirmed ${formatRelative(row.statusConfirmedAt)}` : "not confirmed since launch"}
      </s-text>
    </s-stack>
  );
}
