import {
  CAMPAIGN_TYPE_LABELS,
  formatMicros,
  formatMinorUnits,
  formatRelative,
} from "@/components/ui/format";
import { liveHref } from "@/lib/ui/live-routes";
import { BuildRowActions } from "./BuildRowActions";
import type { LaunchedRow } from "./launched-rows";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/RemovedCampaignList.tsx.
// Same rows, actions and wording. Changed only where the conversion forces it:
//   · S3: no `workspaceId` prop; links are `/app/pipelines/{id}`, and the Meta build page
//     `/app/meta-pipelines/{id}` goes through `liveHref()` (Phase 8) — until it exists the
//     Meta row's name and Relaunch render as text.
//   · Markup: Card → `s-box`, glyphs → `s-icon`, ButtonLink → `s-button href`.
//
// CAMPAIGNS GOOGLE HAS CONFIRMED ARE GONE.
//
// ── CLEAR, NOT ALARMING ── A removed campaign is usually the merchant deleting it in
// Google Ads, and nothing is spending. So the row is calm — a neutral `Removed` badge —
// and the only thing it adds is the one action that is now useful.
//
// ── WHAT THE ROW DELIBERATELY DOES NOT SHOW ── No pipeline id, campaign document id,
// Google campaign id or customer id. The deleted campaign's Google id is shown one screen
// in, on the campaign's own overview.
//
// ── EDIT AND DELETE ── They are the SAME `BuildRowActions` the in-progress list uses,
// offered here because a relaunch builds the new campaign from the pipeline AS IT STANDS,
// so this is the one screen where editing does something. The route is the real gate.
//
// ── THE RELAUNCH LIVES ON THE CAMPAIGN, NOT HERE ── `Relaunch` is a LINK to the
// campaign's overview, which carries the deleted-campaign banner, the review modal and
// the approval summary. Mounting the irreversible control on a list would be a second
// entry point into a flow whose whole design is that there is one.
// ─────────────────────────────────────────────────────────────────────────────

export function RemovedCampaignList({ rows }: { rows: LaunchedRow[] }) {
  return (
    <s-stack gap="small-300">
      {rows.map((row) => {
        const href =
          row.platform === "google"
            ? `/app/pipelines/${row.pipelineId}`
            : liveHref(`/app/meta-pipelines/${row.pipelineId}`);

        return (
          <s-box key={`${row.platform}-${row.id}`} padding="base" border="base" borderRadius="base">
            <s-grid gridTemplateColumns="auto minmax(0, 1fr) auto auto" gap="base" alignItems="center">
              <s-icon type={row.platform === "google" ? "search" : "social-ad"} />
              <s-stack gap="none">
                {href ? <s-link href={href}>{row.name}</s-link> : <s-text type="strong">{row.name}</s-text>}
                <s-text color="subdued">
                  {[
                    CAMPAIGN_TYPE_LABELS[row.type] ?? row.type,
                    budgetText(row.budgetLabel),
                    ...(row.statusConfirmedAt ? [`confirmed ${formatRelative(row.statusConfirmedAt)}`] : []),
                  ].join(" · ")}
                </s-text>
              </s-stack>
              <s-badge tone="neutral">Removed</s-badge>

              {/* A SIBLING OF THE LINK, never inside it. */}
              <s-stack direction="inline" gap="small-200" alignItems="center">
                {row.platform === "google" ? (
                  <>
                    {/* Absent when the build itself has gone — nothing is invented to fill the gap. */}
                    {row.editable ? (
                      <BuildRowActions
                        currency={"micros" in row.budgetLabel ? row.budgetLabel.currency : null}
                        removed
                        build={{
                          id: row.pipelineId,
                          // THE BUILD'S name, not the campaign's — see the type.
                          name: row.editable.name,
                          objective: row.editable.objective,
                          budgetDailyMicros: row.editable.budgetDailyMicros,
                          landingPageUrl: row.editable.landingPageUrl,
                          locationCode: row.editable.locationCode,
                        }}
                      />
                    ) : null}
                    <s-button href={`/app/pipelines/${row.pipelineId}`} variant="secondary">
                      Relaunch
                    </s-button>
                  </>
                ) : href ? (
                  // The Meta campaign's own page carries the relaunch control, so the
                  // button is a LINK there — it asks Meta before anything changes.
                  <s-button href={href} variant="secondary">
                    Relaunch
                  </s-button>
                ) : (
                  <s-text color="subdued">Relaunch</s-text>
                )}
              </s-stack>
            </s-grid>
          </s-box>
        );
      })}
    </s-stack>
  );
}

function budgetText(budget: LaunchedRow["budgetLabel"]) {
  if ("micros" in budget) return `${formatMicros(budget.micros, budget.currency)}/day`;
  return `${formatMinorUnits(budget.minorUnits, budget.currency)}/day`;
}
