"use client";

import { formatMicros, formatNumber, formatPercent, NO_VALUE } from "@/components/ui/format";
import { MIN_ENTITY_CLICKS, type AdviceKeyword } from "@/lib/google-ads/stats/advice";

// ─────────────────────────────────────────────────────────────────────────────
// WHERE THE MONEY WENT — the spend-ranked keyword grain.
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/stats/KeywordBreakdown.tsx.
// Same props, verdict rule and wording; Card → `s-section`, Alert → `s-banner`, the
// ScrollArea + stack-table → `s-table` (it collapses to a list on narrow screens itself).
// A verdict's reason, which was a hover title, is printed under the badge.
//
// ── ONE GRAIN, AND THE PAGE SAYS SO ──
//
// This project persists DERIVED aggregates only (§3.5.2, D8): the spend-ranked, capped
// per-keyword list the sync already collects is what this table shows. WHAT IS NOT HERE
// IS STATED RATHER THAN LEFT AS AN EMPTY TABLE.
//
// ── AN UNJUDGEABLE ROW IS SHOWN — NEVER HIDDEN ──
//
// A keyword under the click floor still spent real money; it is rendered with "Not enough
// data" in place of a verdict rather than removed.
//
// ── A NULL IS AN EM DASH, NEVER A ZERO ──
// ─────────────────────────────────────────────────────────────────────────────

type VerdictTone = "critical" | "warning" | "success" | "neutral";

function verdictFor(
  keyword: AdviceKeyword,
  campaignCpcMicros: number | null,
): { label: string; tone: VerdictTone; title?: string } {
  const clicks = typeof keyword.clicks === "number" ? keyword.clicks : null;
  const conversions = typeof keyword.conversions === "number" ? keyword.conversions : null;
  const cost = typeof keyword.costMicros === "number" ? keyword.costMicros : null;

  if (clicks === null || clicks < MIN_ENTITY_CLICKS) {
    return {
      label: "Not enough data",
      tone: "neutral",
      title:
        `${clicks === null ? "No clicks recorded" : `${clicks} click${clicks === 1 ? "" : "s"}`} — ` +
        `a rate needs at least ${MIN_ENTITY_CLICKS} before it can be compared with the campaign.`,
    };
  }
  if (conversions !== null && conversions > 0) {
    return { label: "Converting", tone: "success" };
  }
  if (campaignCpcMicros !== null && cost !== null && clicks > 0) {
    const cpc = cost / clicks;
    if (cpc > campaignCpcMicros * 1.25) {
      return {
        label: "Expensive",
        tone: "warning",
        title: "Cost per click is more than 25% above this campaign's average.",
      };
    }
  }
  if (conversions !== null && conversions === 0) {
    return {
      label: "No conversions",
      tone: "warning",
      title: "Google recorded clicks on this keyword and no conversions from them.",
    };
  }
  return { label: "Judged", tone: "neutral" };
}

export function KeywordBreakdown({
  keywords,
  currency,
  campaignSpendMicros,
  campaignCpcMicros,
  conversionLabel,
  windowDays,
}: {
  keywords: readonly AdviceKeyword[];
  currency: string | null;
  campaignSpendMicros: number | null;
  campaignCpcMicros: number | null;
  conversionLabel: string;
  windowDays: number;
}) {
  const rows = [...keywords].sort((a, b) => (b.costMicros ?? 0) - (a.costMicros ?? 0));

  return (
    <s-section heading="Where the money went">
      <s-stack gap="base">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-badge tone="neutral">{rows.length} keywords</s-badge>
        </s-stack>
        <s-text color="subdued">
          Your keywords over the last {windowDays} days, ranked by spend. This is the only grain AutoAds AI stores — see
          the note below for what it deliberately does not keep.
        </s-text>

        {rows.length === 0 ? (
          <s-banner tone="info" heading="No per-keyword figures for this period">
            <s-paragraph>
              AutoAds AI stores a spend-ranked, capped keyword list each time you refresh. There is none for this window
              yet — press Refresh above to read it from Google. An empty list is not a statement that your keywords had
              no spend.
            </s-paragraph>
          </s-banner>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Keyword</s-table-header>
              <s-table-header format="currency">Spend</s-table-header>
              <s-table-header format="numeric">Share</s-table-header>
              <s-table-header format="numeric">Clicks</s-table-header>
              <s-table-header format="numeric">Impr.</s-table-header>
              <s-table-header format="numeric">{conversionLabel}</s-table-header>
              <s-table-header listSlot="secondary">Verdict</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {rows.map((keyword) => {
                const verdict = verdictFor(keyword, campaignCpcMicros);
                const cost = typeof keyword.costMicros === "number" ? keyword.costMicros : null;
                const share =
                  campaignSpendMicros && campaignSpendMicros > 0 && cost !== null ? cost / campaignSpendMicros : null;
                return (
                  <s-table-row key={`${keyword.text}:${keyword.matchType}`}>
                    <s-table-cell>
                      <s-stack gap="none">
                        <s-text type="strong">{keyword.text}</s-text>
                        <s-text color="subdued">{keyword.matchType?.toLowerCase()}</s-text>
                      </s-stack>
                    </s-table-cell>
                    <s-table-cell>{formatMicros(cost, currency)}</s-table-cell>
                    <s-table-cell>
                      {/* The campaign's own spend for this period was not recorded, so a
                          share cannot be computed — a dash, never 0%. */}
                      {share === null ? NO_VALUE : formatPercent(share, 0)}
                    </s-table-cell>
                    <s-table-cell>{formatNumber(keyword.clicks ?? null)}</s-table-cell>
                    <s-table-cell>{formatNumber(keyword.impressions ?? null)}</s-table-cell>
                    <s-table-cell>{formatNumber(keyword.conversions ?? null)}</s-table-cell>
                    <s-table-cell>
                      <s-stack gap="none">
                        <s-badge tone={verdict.tone}>{verdict.label}</s-badge>
                        {verdict.title ? <s-text color="subdued">{verdict.title}</s-text> : null}
                      </s-stack>
                    </s-table-cell>
                  </s-table-row>
                );
              })}
            </s-table-body>
          </s-table>
        )}

        {/* WHAT THIS TABLE IS NOT — an absent grain that is named beats an empty panel
            that reads as "you have none". */}
        <s-text color="subdued">
          AutoAds AI does not store search terms, per-ad metrics, city or region rows, or product-level figures, so there
          is no breakdown of those here. That is a deliberate data-retention choice, not a gap in your account — Google
          Ads reports all of them and remains the place to read them.
        </s-text>
      </s-stack>
    </s-section>
  );
}
