"use client";

import { useState } from "react";
import { formatMicros } from "@/components/ui/format";
import { minorUnitExponent } from "@/lib/meta-ads/budget";
import { DeferUntilVisible } from "@/components/campaigns/DeferUntilVisible";
import { ExistingCampaignControls, type AppliedPatch } from "@/components/campaigns/ExistingCampaignControls";
import { ExistingCampaignStructure } from "@/components/campaigns/ExistingCampaignStructure";
import { ExistingCampaignTargeting } from "@/components/campaigns/ExistingCampaignTargeting";
import { ExistingCampaignAdCopy } from "@/components/campaigns/ExistingCampaignAdCopy";
import { ExistingCampaignKeywords } from "@/components/campaigns/ExistingCampaignKeywords";
import { ExistingCampaignNegatives } from "@/components/campaigns/ExistingCampaignNegatives";
import { ExistingCampaignReport } from "@/components/campaigns/ExistingCampaignReport";
import { ExistingCampaignDetail } from "@/components/campaigns/ExistingCampaignDetail";

// One existing campaign, on its own page: status, budget and every edit tool in
// one place. The header was read live by the server when the page opened; it is
// updated here ONLY from a server reply (which exists only once the platform
// confirmed the change). Each tool below still loads on its own click.
//
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/ExistingCampaignWorkspace.tsx.
// Same state and wiring. Changed only where the conversion forces it:
//   · S3: no `workspaceId` prop, and none is passed to the tools.
//   · Phase 9: the SaaS header button "Ask the Assistant" is now the "AI Assistant" button in the
//     page title bar (`AssistantPageButton`, user request 2026-12-09), which opens
//     `/app/assistant?from=<this page>`; the assistant resolves the existing campaign from that
//     path (`contextHintFromLocation`), re-validated on the server.
//   · Markup: the header strip → `s-box` with `s-badge` + `s-text`; the window buttons →
//     `s-button`s; DeferUntilVisible moved beside this file (it had no other user).

type Platform = "google" | "meta";
const WINDOWS = [7, 14, 30] as const;

export function ExistingCampaignWorkspace({
  platform,
  campaignId,
  initialStatus,
  typeLabel,
  initialBudgetMicros,
  budgetShared,
  currencyCode,
}: {
  platform: Platform;
  campaignId: string;
  initialStatus: string;
  typeLabel: string | null;
  initialBudgetMicros: number | null;
  budgetShared: boolean;
  currencyCode: string | null;
}) {
  const [status, setStatus] = useState(initialStatus);
  const [budgetMicros, setBudgetMicros] = useState(initialBudgetMicros);
  const [days, setDays] = useState<(typeof WINDOWS)[number]>(7);

  function applied(patch: AppliedPatch) {
    if (patch.status) setStatus(patch.status);
    if (patch.dailyBudgetMicros !== undefined) setBudgetMicros(patch.dailyBudgetMicros);
    if (patch.dailyBudgetMinorUnits !== undefined && currencyCode) {
      // Meta replies in minor units; the header holds micros. The exponent comes
      // from the currency, never a flat x100 (D48) — an unknown one shows no figure.
      try {
        setBudgetMicros(Math.round((patch.dailyBudgetMinorUnits / 10 ** minorUnitExponent(currencyCode)) * 1_000_000));
      } catch {
        setBudgetMicros(null);
      }
    }
  }

  const live = status === "ENABLED" || status === "ACTIVE";
  const label = status.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());

  return (
    <s-stack gap="base">
      <s-box padding="base" border="base" borderRadius="base">
        <s-stack direction="inline" gap="small-300" alignItems="center">
          <s-badge tone={live ? "success" : "neutral"}>{label}</s-badge>
          {typeLabel ? (
            <s-text color="subdued">
              {typeLabel.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase())}
            </s-text>
          ) : null}
          <s-text color="subdued">
            {budgetMicros !== null
              ? `${formatMicros(budgetMicros, currencyCode)}/day${budgetShared ? " (shared budget)" : ""}`
              : "Budget not shown — set on ad sets, or its currency is not recognised"}
          </s-text>
        </s-stack>
      </s-box>

      <ExistingCampaignControls
        platform={platform}
        campaignId={campaignId}
        status={status}
        canChangeBudget={budgetMicros !== null && !budgetShared}
        onApplied={applied}
      />

      <ExistingCampaignStructure campaignId={campaignId} platform={platform} />

      {/* The tools below the first screen read the platform LIVE when they mount, so
          each waits until it is about to be seen. The ad groups / ad sets above stay
          immediate: they are what most people came for. */}
      {platform === "meta" ? (
        <DeferUntilVisible label="Ad set targeting">
          <ExistingCampaignTargeting campaignId={campaignId} />
        </DeferUntilVisible>
      ) : null}
      {platform === "google" ? (
        <>
          <DeferUntilVisible label="Ad copy">
            <ExistingCampaignAdCopy campaignId={campaignId} />
          </DeferUntilVisible>
          <DeferUntilVisible label="Keywords">
            <ExistingCampaignKeywords campaignId={campaignId} />
          </DeferUntilVisible>
          <DeferUntilVisible label="Negative keywords">
            <ExistingCampaignNegatives campaignId={campaignId} />
          </DeferUntilVisible>
        </>
      ) : null}

      <s-stack direction="inline" gap="small-200" alignItems="center">
        <s-text color="subdued">Report window</s-text>
        {WINDOWS.map((d) => (
          <s-button key={d} variant={days === d ? "primary" : "tertiary"} onClick={() => setDays(d)}>
            {d}d
          </s-button>
        ))}
      </s-stack>
      <ExistingCampaignReport key={`rep:${days}`} platform={platform} campaignId={campaignId} days={days} />
      <ExistingCampaignDetail key={`det:${days}`} platform={platform} campaignId={campaignId} days={days} />
    </s-stack>
  );
}
