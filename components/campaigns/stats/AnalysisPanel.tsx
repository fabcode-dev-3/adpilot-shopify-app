"use client";

import { useState } from "react";
// TYPE-ONLY is not required here — `advice.ts` is pure and imports nothing with
// a runtime cost — but the shapes are all this component needs.
import type {
  FindingSeverity,
  SkippedCheck,
  StatsActionType,
  StatsFinding,
} from "@/lib/google-ads/stats/advice";

// ─────────────────────────────────────────────────────────────────────────────
// ANALYSIS — the deterministic findings, and the checks that could not be run.
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/stats/AnalysisPanel.tsx.
// Same props, maps, wording and rules; Card → `s-section`, the severity-tinted cards →
// `s-box` with a toned `s-badge`, the metric `<dl>` → label/value stacks, the skipped
// disclosure `<button>` → an `s-button` toggling the list.
//
// ── THE SKIPPED LIST IS NOT AN IMPLEMENTATION DETAIL ──
//
// It is rendered with the same weight as the findings, and that is the whole
// point of the panel. An empty findings list on its own reads as "your campaign
// is fine"; an empty findings list beside "3 checks could not be run, here is
// what each needed" reads as what actually happened.
//
// ── EVERY FINDING SHOWS THE FIGURES IT CAME FROM ── inline, never behind a disclosure.
//
// ── NOTHING HERE HAS AN APPLY BUTTON, DELIBERATELY ──
//
// The action is a SENTENCE naming what the merchant would do, not a control that
// does it. Decision D1 forbids this app acting on a campaign automatically.
// ─────────────────────────────────────────────────────────────────────────────

const SEVERITY: Record<FindingSeverity, { label: string; tone: "critical" | "warning" | "success" }> = {
  critical: { label: "Needs attention", tone: "critical" },
  warning: { label: "Worth a look", tone: "warning" },
  opportunity: { label: "Opportunity", tone: "success" },
};

/**
 * The verb, in the merchant's words.
 *
 * A CLOSED SET rendered from a closed set: an action the analysis can produce
 * that this map does not name would render as nothing, so the two are kept in
 * step by the type rather than by memory.
 */
const ACTION_LABEL: Record<StatsActionType, string> = {
  raise_bid: "Raise the bid",
  lower_bid: "Lower the bid",
  add_negative: "Add a negative keyword",
  raise_budget: "Raise the budget",
  pause_entity: "Pause it in Google Ads",
  check_tracking: "Check conversion tracking",
  check_landing_page: "Check the campaign setup",
  watch: "Keep watching",
};

function FindingCard({ finding }: { finding: StatsFinding }) {
  const severity = SEVERITY[finding.severity];
  return (
    <s-box padding="base" border="base" borderRadius="base">
      <s-stack gap="small-200">
        <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="small-200" alignItems="start">
          <s-stack gap="none">
            <s-text type="strong">{finding.title}</s-text>
            <s-text color="subdued">{finding.entityLabel}</s-text>
          </s-stack>
          <s-badge tone={severity.tone}>{severity.label}</s-badge>
        </s-grid>

        <s-paragraph>{finding.reason}</s-paragraph>

        {/* THE FIGURES, INLINE. A suggestion a merchant cannot check is a suggestion
            they can only take on faith. */}
        <s-stack direction="inline" gap="base">
          {finding.metrics.map((metric) => (
            <s-stack key={metric.label} direction="inline" gap="small-100">
              <s-text color="subdued">{metric.label}</s-text>
              <s-text type="strong">{metric.value}</s-text>
              {metric.title ? <s-text color="subdued">({metric.title})</s-text> : null}
            </s-stack>
          ))}
        </s-stack>

        <s-paragraph>
          <s-text type="strong">{ACTION_LABEL[finding.actionType]}:</s-text> {finding.suggestedAction}
        </s-paragraph>
      </s-stack>
    </s-box>
  );
}

export function AnalysisPanel({
  findings,
  skipped,
  refreshing,
}: {
  findings: readonly StatsFinding[];
  skipped: readonly SkippedCheck[];
  refreshing: boolean;
}) {
  const [showSkipped, setShowSkipped] = useState(false);
  const critical = findings.filter((f) => f.severity === "critical").length;

  return (
    <s-section heading="Analysis">
      <s-stack gap="base">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-badge tone={critical > 0 ? "critical" : findings.length > 0 ? "warning" : "neutral"}>
            {findings.length} finding{findings.length === 1 ? "" : "s"}
          </s-badge>
          {skipped.length > 0 ? <s-badge tone="neutral">{skipped.length} not run</s-badge> : null}
        </s-stack>
        <s-text color="subdued">
          Deterministic checks over the figures above. Every finding carries the numbers it came from, and nothing
          here is applied to your account.
        </s-text>

        {refreshing ? (
          <s-banner tone="info">
            <s-paragraph>Re-reading this period from Google…</s-paragraph>
          </s-banner>
        ) : null}

        {findings.length === 0 ? (
          // NOT "everything is fine". What is true is that the checks which
          // COULD run found nothing, and the skipped list says which could not.
          <s-banner tone="success">
            <s-paragraph>
              <s-text type="strong">Nothing flagged in this period.</s-text>{" "}
              {skipped.length > 0
                ? `That is the answer from the checks that could run — ${skipped.length} could not, and they are listed below. Silence from a check that never ran is not a clean bill of health.`
                : "Every check that applies to this campaign ran and found nothing to raise."}
            </s-paragraph>
          </s-banner>
        ) : (
          <s-stack gap="small-300">
            {findings.map((finding) => (
              <FindingCard key={finding.id} finding={finding} />
            ))}
          </s-stack>
        )}

        {skipped.length > 0 ? (
          <s-box padding="small-300" border="base" borderRadius="base">
            <s-stack gap="small-200">
              <s-box>
                <s-button
                  variant="tertiary"
                  icon={showSkipped ? "chevron-up" : "chevron-down"}
                  onClick={() => setShowSkipped((open) => !open)}
                >
                  {skipped.length} check{skipped.length === 1 ? "" : "s"} could not be run
                </s-button>
              </s-box>
              {showSkipped ? (
                <s-stack gap="small-300">
                  {skipped.map((check) => (
                    <s-stack key={check.check} gap="none">
                      <s-text type="strong">{check.check}</s-text>
                      <s-text color="subdued">{check.reason}</s-text>
                    </s-stack>
                  ))}
                </s-stack>
              ) : null}
            </s-stack>
          </s-box>
        ) : null}
      </s-stack>
    </s-section>
  );
}
