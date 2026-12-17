"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 8) from ../adpilot-saas/components/campaigns/meta-stats/MetaCampaignControls.tsx.
// State, handlers, the two-press resume confirm and every sentence are the SaaS's. Changed
// only where the conversion forces it:
//   · S3: no `workspaceId` prop; the route is `/api/meta-campaigns/{id}/status`.
//   · Markup: Button → `s-button` (ghost → tertiary), Alert → `s-banner` (the failure one via
//     `ProblemBanner`, which adds the "What to do" line from the server's message).
// ─────────────────────────────────────────────────────────────────────────────

/**
 * PAUSE / RESUME — manual only. The server reads the live status from Meta
 * first and changes the local record only after Meta confirms; this component
 * shows what the server said and locks while an action is running.
 */
export function MetaCampaignControls({
  campaignId,
  localStatus,
}: {
  campaignId: string;
  localStatus: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<"pause" | "resume" | null>(null);
  const [confirmResume, setConfirmResume] = useState(false);
  const [result, setResult] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const [, startTransition] = useTransition();

  if (localStatus === "removed") return null;

  async function act(action: "pause" | "resume") {
    setBusy(action);
    setResult(null);
    setConfirmResume(false);
    try {
      const res = await fetch(`/api/meta-campaigns/${campaignId}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const payload = (await res.json().catch(() => null)) as { message?: string; error?: string } | null;
      setResult(
        res.ok
          ? { tone: "success", text: payload?.message ?? "Done." }
          : { tone: "danger", text: payload?.error ?? "That did not work. Nothing was changed." },
      );
      startTransition(() => router.refresh());
    } catch {
      setResult({ tone: "danger", text: "AutoAds AI could not be reached. Nothing was sent to Meta." });
    } finally {
      setBusy(null);
    }
  }

  const locked = busy !== null;
  return (
    <s-stack gap="small-300">
      <s-stack direction="inline" gap="small-200" alignItems="center">
        {localStatus !== "paused" ? (
          <s-button variant="secondary" onClick={() => void act("pause")} loading={busy === "pause"} disabled={locked}>
            {busy === "pause" ? "Pausing on Meta…" : "Pause campaign"}
          </s-button>
        ) : null}
        {localStatus !== "enabled" ? (
          confirmResume ? (
            <>
              <s-button variant="primary" onClick={() => void act("resume")} loading={busy === "resume"} disabled={locked}>
                {busy === "resume" ? "Resuming on Meta…" : "Confirm — start spending"}
              </s-button>
              <s-button variant="tertiary" onClick={() => setConfirmResume(false)} disabled={locked}>
                Cancel
              </s-button>
            </>
          ) : (
            <s-button variant="primary" onClick={() => setConfirmResume(true)} disabled={locked}>
              Resume campaign
            </s-button>
          )
        ) : null}
      </s-stack>
      {confirmResume ? (
        <s-text color="subdued">
          Resuming activates the campaign, its ad set and its ad on Meta. It can then spend its daily budget.
        </s-text>
      ) : null}
      {result ? (
        result.tone === "success" ? (
          <s-banner tone="success" heading="Done">
            <s-paragraph>{result.text}</s-paragraph>
          </s-banner>
        ) : (
          <ProblemBanner tone="critical" heading="Not changed" message={result.text} />
        )
      ) : null}
    </s-stack>
  );
}
