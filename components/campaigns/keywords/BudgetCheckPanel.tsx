"use client";

import { useState, type ReactNode } from "react";
import { formatMicros } from "@/lib/domain/money";
import {
  MIN_KEYWORDS_TO_JUDGE,
  budgetCheckBlockers,
  evaluateBudgetCheck,
  type BudgetSettings,
} from "@/lib/keywords/budget-check";
import type { KeywordRow } from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/keywords/
// BudgetCheckPanel.tsx. Same verdict function, same Apply rules, same copy. Changed only
// where the conversion forces it: no `workspaceId` prop (S3) — the PATCH goes to
// `/api/pipelines/${pipelineId}` and the workspace comes from the session; the verdict is
// an `s-banner` (warning / success) and the two "cannot judge" notices are an info
// `s-banner` instead of hand-styled boxes with lucide icons.
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// THE BUDGET VERDICT, on the Keywords page.
//
// It calls the SAME pure function the analyze route calls — `evaluateBudgetCheck`
// over the same settings and the same rows — so there is no second
// implementation to drift from, no string to sniff for severity, and no stale
// render: unticking a keyword in the table re-averages this immediately, because
// the average is taken over exactly the keywords that would launch.
//
// ── IT RENDERS NOTHING WHEN THE FUNCTION DECLINES TO JUDGE ──
//
// Before analysis there are no classified keywords with real bids, and silence is
// the honest output. But silence beside a FULL keyword table reads as approval,
// which is the one failure this panel exists to prevent — so the two reasons it
// cannot judge are told apart and stated:
//
//   • a missing INPUT (most often a Target Cost per Lead, which is never derived
//     from anything), and
//   • too few measured bids to average.
//
// ── WHICH BUTTONS APPEAR IS THE VERDICT'S DECISION, NOT THIS FILE'S ──
//
// `recommendsHigherBudget`, `recommendsLowerBudget` and `recommendsLowerBidCap`
// are computed inside the check, beside the sentence that explains them. An
// Apply the sentence never asked for — or a sentence with no Apply — is exactly
// the drift that keeping one function prevents. Nothing is recomputed here: the
// buttons write the figures the verdict already printed.
// ─────────────────────────────────────────────────────────────────────────────

export function BudgetCheckPanel({
  pipelineId,
  rows,
  settings,
  locked,
  onApplied,
}: {
  pipelineId: string;
  rows: KeywordRow[];
  settings: BudgetSettings;
  locked: boolean;
  onApplied: () => void | Promise<void>;
}) {
  const [applying, setApplying] = useState<"budget" | "bidCap" | null>(null);
  const [error, setError] = useState<string | null>(null);

  // EXACTLY the keywords that would launch. The verdict must describe the set
  // the merchant is about to spend on, not the whole table.
  const included = rows.filter((row) => row.enabled);
  const budgetRows = included.map((row) => ({
    topOfPageBidHighMicros: row.topOfPageBidHighMicros,
    avgMonthlySearches: row.avgMonthlySearches,
    funnelStage: row.funnelStage,
  }));

  const check = evaluateBudgetCheck(settings, budgetRows);
  const blockers = budgetCheckBlockers(settings, budgetRows);

  async function apply(field: "budget" | "bidCap", micros: number) {
    setApplying(field);
    setError(null);
    try {
      const res = await fetch(`/api/pipelines/${pipelineId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          field === "budget" ? { budgetDailyMicros: micros } : { bidCapMicros: micros },
        ),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(body?.error ?? "That could not be applied.");
        return;
      }
      // Re-read from what was SAVED rather than patching this panel
      // optimistically — the verdict must re-evaluate from stored state.
      await onApplied();
    } finally {
      setApplying(null);
    }
  }

  if (!check) {
    if (included.length === 0) return null;

    if (blockers.length > 0) {
      return (
        <Notice heading="Budget recommendation needs one more thing">
          {blockers.map((blocker) => (
            <s-paragraph key={blocker}>{blocker}</s-paragraph>
          ))}
        </Notice>
      );
    }

    const withBids = included.filter(
      (row) => typeof row.topOfPageBidHighMicros === "number" && row.topOfPageBidHighMicros > 0,
    ).length;
    // Enough bids but still no verdict means the SETTINGS are incomplete, not
    // the data — and the blockers above already said which.
    if (withBids >= MIN_KEYWORDS_TO_JUDGE) return null;

    return (
      <Notice>
        <s-paragraph>
          {`Budget estimate unavailable — only ${withBids} of your ${included.length} selected keyword${included.length === 1 ? "" : "s"} carry a bid estimate from Keyword Planner, and at least ${MIN_KEYWORDS_TO_JUDGE} are needed to average one meaningfully.`}
        </s-paragraph>
      </Notice>
    );
  }

  const warning = check.severity === "warning";
  const showApplyBudget = check.recommendsHigherBudget || check.recommendsLowerBudget;
  const bidCapCeiling = check.maxAffordableCpcMicros;
  const showApplyBidCap = check.recommendsLowerBidCap && bidCapCeiling !== null;

  return (
    <s-banner tone={warning ? "warning" : "success"}>
      <s-stack gap="small-200">
        <s-paragraph>{check.message}</s-paragraph>
        {error ? (
          <s-text tone="critical">{error}</s-text>
        ) : null}
        {showApplyBudget || showApplyBidCap ? (
          <s-stack direction="inline" gap="small-200">
            {showApplyBidCap ? (
              <s-button
                disabled={locked || applying !== null}
                loading={applying === "bidCap"}
                onClick={() => void apply("bidCap", bidCapCeiling)}
              >
                {`Apply Bid Cap ${formatMicros(bidCapCeiling, settings.currencyCode)}`}
              </s-button>
            ) : null}
            {showApplyBudget ? (
              <s-button
                disabled={locked || applying !== null}
                loading={applying === "budget"}
                onClick={() => void apply("budget", check.recommendedBudgetMicros)}
              >
                {`Apply Daily Budget ${formatMicros(check.recommendedBudgetMicros, settings.currencyCode)}`}
              </s-button>
            ) : null}
          </s-stack>
        ) : null}
      </s-stack>
    </s-banner>
  );
}

function Notice({ heading, children }: { heading?: string; children: ReactNode }) {
  return (
    <s-banner tone="info" heading={heading}>
      <s-stack gap="small-300">{children}</s-stack>
    </s-banner>
  );
}
