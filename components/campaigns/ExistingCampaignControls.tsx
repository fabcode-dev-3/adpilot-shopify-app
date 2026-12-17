"use client";

import { useState } from "react";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// Pause / resume / daily budget for a campaign that already exists on the ad
// account. Every action takes TWO presses (the second names exactly what will
// happen), is sent only from a click, and the row is updated ONLY from the
// server's reply — which exists only once the platform confirmed the change.
//
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/ExistingCampaignControls.tsx.
// Same state, handlers and wording. Changed only where the conversion forces it: no
// `workspaceId` prop (S3), the route is `/api/campaigns/discover/control`; Button →
// `s-button`, the raw budget `<input>` → `s-text-field`, Alert → `s-banner`.

type Platform = "google" | "meta";
type Pending = "pause" | "resume" | "budget" | null;

export interface AppliedPatch {
  status?: "PAUSED" | "ENABLED" | "ACTIVE";
  dailyBudgetMicros?: number;
  dailyBudgetMinorUnits?: number;
}

interface Reply {
  ok?: boolean;
  error?: string;
  message?: string;
  status?: "paused" | "enabled";
  dailyBudgetMicros?: number;
  dailyBudgetMinorUnits?: number;
}

export function ExistingCampaignControls({
  platform,
  campaignId,
  status,
  canChangeBudget,
  onApplied,
}: {
  platform: Platform;
  campaignId: string;
  status: string;
  canChangeBudget: boolean;
  onApplied: (patch: AppliedPatch) => void;
}) {
  const [confirming, setConfirming] = useState<Pending>(null);
  const [running, setRunning] = useState(false);
  const [budget, setBudget] = useState("");
  const [notice, setNotice] = useState<{ tone: "success" | "critical"; text: string } | null>(null);

  const live = status === "ENABLED" || status === "ACTIVE";
  const paused = status === "PAUSED";

  async function send(action: "pause" | "resume" | "budget") {
    if (running) return;
    setRunning(true);
    setNotice(null);
    try {
      const response = await fetch(`/api/campaigns/discover/control`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform,
          campaignId,
          action,
          confirm: true,
          ...(action === "budget" ? { dailyBudget: budget.trim() } : {}),
        }),
      });
      const body = (await response.json().catch(() => null)) as Reply | null;
      if (!response.ok || !body?.ok) {
        setNotice({ tone: "critical", text: body?.error ?? "The change was not applied. Nothing was changed." });
        return;
      }
      setNotice({ tone: "success", text: body.message ?? "Done." });
      if (action === "budget") {
        setBudget("");
        onApplied(
          platform === "google"
            ? { dailyBudgetMicros: body.dailyBudgetMicros }
            : { dailyBudgetMinorUnits: body.dailyBudgetMinorUnits },
        );
      } else {
        onApplied({ status: body.status === "paused" ? "PAUSED" : platform === "google" ? "ENABLED" : "ACTIVE" });
      }
    } catch {
      setNotice({ tone: "critical", text: "Could not reach AutoAds AI. It is not known whether the change was applied — refresh the list." });
    } finally {
      setRunning(false);
      setConfirming(null);
    }
  }

  const platformName = platform === "google" ? "Google Ads" : "Meta";

  return (
    <s-stack gap="small-300">
      <s-stack direction="inline" gap="small-200" alignItems="end">
        {live || paused ? (
          confirming === (live ? "pause" : "resume") ? (
            <>
              <s-button
                variant="primary"
                tone={live ? "critical" : undefined}
                loading={running}
                onClick={() => void send(live ? "pause" : "resume")}
              >
                {live ? `Confirm — pause on ${platformName}` : `Confirm — start spending on ${platformName}`}
              </s-button>
              <s-button variant="tertiary" disabled={running} onClick={() => setConfirming(null)}>
                Cancel
              </s-button>
            </>
          ) : (
            <s-button
              variant="secondary"
              disabled={running || confirming !== null}
              onClick={() => setConfirming(live ? "pause" : "resume")}
            >
              {live ? "Pause" : "Resume"}
            </s-button>
          )
        ) : null}

        {canChangeBudget ? (
          confirming === "budget" ? (
            <>
              <s-button variant="primary" loading={running} onClick={() => void send("budget")}>
                Confirm — set daily budget to {budget.trim()}
              </s-button>
              <s-button variant="tertiary" disabled={running} onClick={() => setConfirming(null)}>
                Cancel
              </s-button>
            </>
          ) : (
            <>
              <s-text-field
                label="New daily budget"
                labelAccessibilityVisibility="exclusive"
                placeholder="New daily budget"
                value={budget}
                disabled={running || confirming !== null}
                onInput={(e) => setBudget(e.currentTarget.value)}
              />
              <s-button
                variant="secondary"
                disabled={running || confirming !== null || !/^\d+(\.\d+)?$/.test(budget.trim())}
                onClick={() => setConfirming("budget")}
              >
                Change budget
              </s-button>
            </>
          )
        ) : null}
      </s-stack>
      {notice ? (
        <s-banner tone={notice.tone} heading={notice.tone === "success" ? "Applied" : "Not applied"}>
          <s-paragraph>{notice.text}</s-paragraph>
          {notice.tone === "critical" ? <AskAssistantButton /> : null}
        </s-banner>
      ) : null}
    </s-stack>
  );
}
