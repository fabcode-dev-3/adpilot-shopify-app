"use client";

import { useState } from "react";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// An on-demand analysis of an existing campaign. READ-ONLY and TRANSIENT: fetched
// on a click, held in this component's state only, never stored. Recommendations
// are advice — nothing here changes the campaign.
//
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/ExistingCampaignReport.tsx.
// Same state, handler, objective rule and wording. Changed only where the conversion
// forces it: no `workspaceId` prop (S3), the route is `/api/campaigns/discover/report`;
// `<select>` → `s-select`, Button → `s-button`, Alert → `s-banner`, Badge → `s-badge`, the
// "could not be checked" `<details>` → an `s-button` toggling an `s-box` (Polaris has no
// disclosure element).

type Platform = "google" | "meta";
type Objective = "sales" | "leads" | "website_traffic";

interface Finding {
  id: string;
  severity: string;
  title: string;
  reason: string;
  suggestedAction: string;
  evidence: { label: string; value: string }[];
}

interface Report {
  windowLabel: string;
  summary: string;
  summarySource: "ai" | "fixed";
  summaryNote: string | null;
  findings: Finding[];
  skipped: { check: string; reason: string }[];
  caveats: string[];
  indicators: { tone: "working_well" | "needs_attention"; text: string }[];
  assumptions: string[];
}

const OBJECTIVES: { value: Objective; label: string }[] = [
  { value: "sales", label: "Sales" },
  { value: "leads", label: "Leads" },
  { value: "website_traffic", label: "Website traffic" },
];

const SEVERITY_TONE: Record<string, "critical" | "warning" | "success"> = {
  critical: "critical",
  warning: "warning",
  opportunity: "success",
};

export function ExistingCampaignReport({
  platform,
  campaignId,
  days,
}: {
  platform: Platform;
  campaignId: string;
  days: number;
}) {
  const [report, setReport] = useState<Report | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [objective, setObjective] = useState<Objective | "">("");
  const [showSkipped, setShowSkipped] = useState(false);

  const needsObjective = platform === "google";

  async function run() {
    if (loading) return;
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/campaigns/discover/report`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform,
          campaignId,
          ...(needsObjective ? { objective, days } : {}),
        }),
      });
      const body = (await response.json().catch(() => null)) as {
        ok?: boolean;
        report?: Report;
        note?: string;
        error?: string;
      } | null;
      if (!response.ok || !body?.report) {
        setError(body?.error ?? "The report could not be produced.");
        return;
      }
      setReport(body.report);
      setNote(body.note ?? null);
    } catch {
      setError("Could not reach AutoAds AI. Nothing was changed.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <s-stack gap="small-300">
      <s-grid gridTemplateColumns={needsObjective ? "minmax(0, 18rem) auto auto" : "auto auto"} gap="small-200" alignItems="end" justifyContent="start">
        {needsObjective ? (
          <s-select
            label="What this campaign is for"
            labelAccessibilityVisibility="exclusive"
            placeholder="What is this campaign for?"
            value={objective}
            disabled={loading}
            onChange={(e) => setObjective(e.currentTarget.value as Objective | "")}
          >
            {OBJECTIVES.map((o) => (
              <s-option key={o.value} value={o.value}>
                {o.label}
              </s-option>
            ))}
          </s-select>
        ) : null}
        <s-button variant="secondary" loading={loading} disabled={needsObjective && objective === ""} onClick={run}>
          {report ? "Run analysis again" : "Analyze this campaign"}
        </s-button>
        {report ? (
          <s-button variant="tertiary" onClick={() => setReport(null)}>
            Clear
          </s-button>
        ) : (
          <s-text />
        )}
      </s-grid>

      {error ? (
        <s-banner tone="critical" heading="No report was produced">
          <s-paragraph>{error} No conclusion was drawn from missing data.</s-paragraph>
          <AskAssistantButton />
        </s-banner>
      ) : null}

      {report ? (
        <s-box padding="base" border="base" borderRadius="base">
          <s-stack gap="base">
            <s-stack gap="small-100">
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-heading>Summary</s-heading>
                <s-badge tone="neutral">
                  {report.summarySource === "ai" ? "Written by AI, checked against the figures" : "Fixed summary of the figures"}
                </s-badge>
              </s-stack>
              <s-paragraph>{report.summary}</s-paragraph>
              {report.summaryNote ? <s-text color="subdued">{report.summaryNote}</s-text> : null}
              <s-text color="subdued">{report.windowLabel}</s-text>
            </s-stack>

            {report.caveats.map((c) => (
              <s-banner key={c} tone="warning" heading="Read this first">
                <s-paragraph>{c}</s-paragraph>
                <AskAssistantButton />
              </s-banner>
            ))}

            {report.indicators.length > 0 ? (
              <s-stack gap="small-100">
                {report.indicators.map((i) => (
                  <s-stack key={i.text} direction="inline" gap="small-200" alignItems="start">
                    <s-badge tone={i.tone === "working_well" ? "success" : "warning"}>
                      {i.tone === "working_well" ? "Working well" : "Needs attention"}
                    </s-badge>
                    <s-text>{i.text}</s-text>
                  </s-stack>
                ))}
              </s-stack>
            ) : null}

            <s-stack gap="small-200">
              <s-heading>Recommendations ({report.findings.length})</s-heading>
              {report.findings.length === 0 ? (
                <s-text color="subdued">
                  Nothing met a rule&apos;s threshold. That is not the same as everything being fine — see what could not
                  be checked below.
                </s-text>
              ) : (
                report.findings.map((f) => (
                  <s-box key={f.id} padding="small-300" border="base" borderRadius="base">
                    <s-stack gap="small-100">
                      <s-stack direction="inline" gap="small-200" alignItems="center">
                        <s-badge tone={SEVERITY_TONE[f.severity] ?? "neutral"}>{f.severity}</s-badge>
                        <s-text type="strong">{f.title}</s-text>
                      </s-stack>
                      <s-paragraph>{f.reason}</s-paragraph>
                      <s-text color="subdued">{f.suggestedAction}</s-text>
                      <s-grid gridTemplateColumns="repeat(auto-fit, minmax(120px, 1fr))" gap="small-200">
                        {f.evidence.map((e) => (
                          <s-stack key={e.label} gap="none">
                            <s-text color="subdued">{e.label}</s-text>
                            <s-text>{e.value}</s-text>
                          </s-stack>
                        ))}
                      </s-grid>
                    </s-stack>
                  </s-box>
                ))
              )}
            </s-stack>

            {report.skipped.length > 0 ? (
              <s-stack gap="small-200">
                <s-box>
                  <s-button
                    variant="tertiary"
                    icon={showSkipped ? "chevron-up" : "chevron-down"}
                    onClick={() => setShowSkipped((open) => !open)}
                  >
                    Could not be checked ({report.skipped.length})
                  </s-button>
                </s-box>
                {showSkipped ? (
                  <s-unordered-list>
                    {report.skipped.map((s) => (
                      <s-list-item key={s.check}>
                        <s-text type="strong">{s.check}:</s-text> {s.reason}
                      </s-list-item>
                    ))}
                  </s-unordered-list>
                ) : null}
              </s-stack>
            ) : null}

            <s-unordered-list>
              {report.assumptions.map((a) => (
                <s-list-item key={a}>
                  <s-text color="subdued">{a}</s-text>
                </s-list-item>
              ))}
            </s-unordered-list>
            {note ? <s-text color="subdued">{note}</s-text> : null}
          </s-stack>
        </s-box>
      ) : null}
    </s-stack>
  );
}
