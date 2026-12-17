"use client";

import { useState } from "react";
import { formatMicros } from "@/components/ui/format";
import { LocalTime } from "@/components/polaris/LocalTime";
import { MetaRecommendationActions } from "./MetaRecommendationActions";
import { formatUtc } from "./format";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 8) from ../adpilot-saas/components/campaigns/meta-stats/MetaAnalysisSection.tsx.
// Same exports (`MetaAnalysisSection`, `AnalysisView`, `RecommendationView`), same props,
// same labels and sentences. Changed only where the conversion forces it:
//   · S3: no `workspaceId` prop (nor on `MetaRecommendationActions`).
//   · Markup: Card → `s-section` (the header's description → subdued `s-text`, its badge
//     action → an `s-badge` beside it), Alert → `s-banner`, Badge → `s-badge`, lists →
//     `s-unordered-list`, the failed-decision red text → `s-text tone="critical"`.
//   · "Past decisions" was a native `<details>`. Polaris has no disclosure element, so (as in
//     FeedLabelHelp, PLAN.md §5) it is an `s-button` toggling the list — closed by default,
//     as before — which needs one piece of state, hence "use client". The component still
//     only renders the SAVED rows it is given.
//
// Renders the SAVED analysis and recommendations — nothing is computed here and
// nothing calls Meta or the model.
// ─────────────────────────────────────────────────────────────────────────────

export interface AnalysisView {
  generatedAt: string;
  windowSince: string | null;
  windowUntil: string | null;
  caveats: string[];
  indicators: { tone: "working_well" | "needs_attention"; text: string }[];
  skipped: { rule: string; dataSufficiency: string; reason: string }[];
  summary: string | null;
  summarySource: "ai" | "fallback" | null;
  summaryNote: string | null;
}

export interface RecommendationView {
  id: string;
  title: string;
  rationale: string;
  type: string;
  confidence: string;
  confidenceReason: string;
  status: string;
  proposedChange: { fromMicros: number; toMicros: number } | null;
  currencyCode: string | null;
  decidedAt: string | null;
  /** A real Meta action exists (a budget change). Everything else is advisory. */
  actionable: boolean;
  /** The action's own sentence — what it did, or why it did not. */
  applyMessage: string | null;
}

const RULE_LABEL: Readonly<Record<string, string>> = {
  scale_up: "Budget increase",
  high_cpa: "Budget decrease",
  creative_fatigue: "Creative fatigue",
  low_ctr: "Low click-through",
  high_cpc: "Cost per click",
  spend_no_conversions: "Spend with no purchases",
  placement_waste: "Placement waste",
};

const STATUS_LABEL: Readonly<Record<string, string>> = {
  applied: "Applied on Meta",
  failed: "Failed — not applied",
  applying: "Applying…",
  approved: "Approved (advisory — nothing changed on Meta)",
  dismissed: "Dismissed",
  superseded: "Replaced by a newer analysis",
};

export function MetaAnalysisSection({
  campaignId,
  analysis,
  recommendations,
}: {
  campaignId: string;
  analysis: AnalysisView | null;
  recommendations: RecommendationView[];
}) {
  const [pastOpen, setPastOpen] = useState(false);

  if (!analysis) {
    return (
      <s-section heading="Analysis">
        <s-stack gap="small-200">
          <s-text color="subdued">Runs after each refresh, from the saved figures.</s-text>
          <s-paragraph color="subdued">No analysis yet. Refresh from Meta to run one.</s-paragraph>
        </s-stack>
      </s-section>
    );
  }

  const working = analysis.indicators.filter((i) => i.tone === "working_well");
  const attention = analysis.indicators.filter((i) => i.tone === "needs_attention");
  const pending = recommendations.filter((r) => r.status === "pending" || r.status === "applying");
  const past = recommendations.filter((r) => r.status !== "pending" && r.status !== "applying").slice(0, 10);

  return (
    <s-stack gap="base">
      <s-section heading="Analysis — last 7 days">
        <s-stack gap="base">
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-text color="subdued">
              {`${analysis.windowSince ?? "—"} to ${analysis.windowUntil ?? "—"} · generated ${formatUtc(analysis.generatedAt)}`}
            </s-text>
            <s-badge tone="neutral">{analysis.summarySource === "ai" ? "Written summary" : "Fixed summary"}</s-badge>
          </s-stack>
          {analysis.caveats.map((caveat) => (
            <s-banner key={caveat} tone="warning" heading="Read with care">
              <s-paragraph>{caveat}</s-paragraph>
              <AskAssistantButton />
            </s-banner>
          ))}
          {analysis.summary ? <s-paragraph>{analysis.summary}</s-paragraph> : null}
          {analysis.summaryNote ? <s-paragraph color="subdued">{analysis.summaryNote}</s-paragraph> : null}
          <s-paragraph color="subdued">
            The summary only describes the figures above; it is not advice. Recommendations below come from fixed
            rules, never from the summary.
          </s-paragraph>
          <s-grid gridTemplateColumns="repeat(auto-fit, minmax(240px, 1fr))" gap="base">
            <s-stack gap="small-200">
              <s-heading>Working well</s-heading>
              {working.length ? (
                <s-unordered-list>
                  {working.map((i) => (
                    <s-list-item key={i.text}>{i.text}</s-list-item>
                  ))}
                </s-unordered-list>
              ) : (
                <s-paragraph color="subdued">Nothing met a “working well” threshold.</s-paragraph>
              )}
            </s-stack>
            <s-stack gap="small-200">
              <s-heading>Needs attention</s-heading>
              {attention.length ? (
                <s-unordered-list>
                  {attention.map((i) => (
                    <s-list-item key={i.text}>{i.text}</s-list-item>
                  ))}
                </s-unordered-list>
              ) : (
                <s-paragraph color="subdued">Nothing crossed a “needs attention” threshold.</s-paragraph>
              )}
            </s-stack>
          </s-grid>
        </s-stack>
      </s-section>

      <s-section heading="Recommendations">
        <s-stack gap="base">
          <s-text color="subdued">
            Proposals from fixed rules. A budget recommendation can be applied to Meta; every other kind is advisory —
            approving it records your decision and changes nothing on Meta.
          </s-text>
          {pending.length === 0 ? (
            <s-paragraph color="subdued">No recommendations from the latest analysis.</s-paragraph>
          ) : (
            pending.map((rec) => (
              <s-box key={rec.id} padding="base" border="base" borderRadius="base">
                <s-stack gap="small-200">
                  <s-stack direction="inline" gap="small-200" alignItems="center">
                    <s-text type="strong">{rec.title}</s-text>
                    <s-badge tone="neutral">{rec.confidence} confidence</s-badge>
                    <s-badge tone="neutral">{rec.actionable ? "Can be applied" : "Advisory"}</s-badge>
                    {rec.status === "applying" ? <s-badge tone="warning">Applying…</s-badge> : null}
                  </s-stack>
                  <s-paragraph>{rec.rationale}</s-paragraph>
                  {rec.proposedChange ? (
                    <s-paragraph>
                      Proposed daily budget: {formatMicros(rec.proposedChange.fromMicros, rec.currencyCode)} →{" "}
                      {formatMicros(rec.proposedChange.toMicros, rec.currencyCode)}. Applying reads the live budget on
                      Meta first and will not overwrite a change made in Ads Manager.
                    </s-paragraph>
                  ) : null}
                  <s-paragraph color="subdued">{rec.confidenceReason}</s-paragraph>
                  {rec.applyMessage ? (
                    <s-paragraph color="subdued">Last attempt: {rec.applyMessage}</s-paragraph>
                  ) : null}
                  {rec.status === "pending" ? (
                    <MetaRecommendationActions
                      campaignId={campaignId}
                      recommendationId={rec.id}
                      actionable={rec.actionable}
                    />
                  ) : null}
                </s-stack>
              </s-box>
            ))
          )}
          {past.length > 0 ? (
            <s-stack gap="small-200">
              <s-box>
                <s-button
                  variant="tertiary"
                  icon={pastOpen ? "chevron-up" : "chevron-down"}
                  onClick={() => setPastOpen((value) => !value)}
                >
                  Past decisions ({past.length})
                </s-button>
              </s-box>
              {pastOpen ? (
                <s-unordered-list>
                  {past.map((rec) => (
                    <s-list-item key={rec.id}>
                      <s-stack gap="small-100">
                        <s-text tone={rec.status === "failed" ? "critical" : undefined}>
                          {rec.title} — {STATUS_LABEL[rec.status] ?? rec.status}
                          {rec.decidedAt ? (
                            <>
                              {" · "}
                              <LocalTime iso={rec.decidedAt} />
                            </>
                          ) : null}
                        </s-text>
                        {rec.applyMessage ? <s-text color="subdued">{rec.applyMessage}</s-text> : null}
                      </s-stack>
                    </s-list-item>
                  ))}
                </s-unordered-list>
              ) : null}
            </s-stack>
          ) : null}
        </s-stack>
      </s-section>

      {analysis.skipped.length > 0 ? (
        <s-section heading="Checks that could not be judged">
          <s-stack gap="small-200">
            <s-text color="subdued">
              Not enough data, or a figure AutoAds AI does not read. A skipped check is not a pass.
            </s-text>
            <s-unordered-list>
              {analysis.skipped.map((s) => (
                <s-list-item key={s.rule}>
                  <s-text type="strong">{RULE_LABEL[s.rule] ?? s.rule}</s-text> — {s.reason}.
                </s-list-item>
              ))}
            </s-unordered-list>
          </s-stack>
        </s-section>
      ) : null}
    </s-stack>
  );
}
