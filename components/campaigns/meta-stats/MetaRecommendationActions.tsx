"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 8) from ../adpilot-saas/components/campaigns/meta-stats/MetaRecommendationActions.tsx.
// State, handler, the two-press Apply confirm and every sentence are the SaaS's. Changed
// only where the conversion forces it:
//   · S3: no `workspaceId` prop; the route is `/api/meta-campaigns/{id}/recommendations/{recId}`.
//   · Markup: Button (size sm) → `s-button`, the message `<p>` → `s-text`.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * ONE recommendation's controls.
 *   actionable (a budget change): Apply → runs the real Meta budget change,
 *     and only then is it marked applied; Dismiss.
 *   advisory (everything else): Approve records agreement, applies NOTHING;
 *     Dismiss.
 * The server decides atomically; a second press gets a 409 and its message.
 */
export function MetaRecommendationActions({
  campaignId,
  recommendationId,
  actionable,
}: {
  campaignId: string;
  recommendationId: string;
  actionable: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<"apply" | "approve" | "dismiss" | null>(null);
  const [confirmApply, setConfirmApply] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  async function decide(action: "apply" | "approve" | "dismiss") {
    setBusy(action);
    setMessage(null);
    setConfirmApply(false);
    try {
      const res = await fetch(`/api/meta-campaigns/${campaignId}/recommendations/${recommendationId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const payload = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
      setMessage(payload?.message ?? payload?.error ?? (res.ok ? "Recorded." : "That did not work."));
      startTransition(() => router.refresh());
    } catch {
      setMessage("AutoAds AI could not be reached. Nothing was recorded.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <s-stack gap="small-200">
      <s-stack direction="inline" gap="small-200">
        {actionable ? (
          confirmApply ? (
            <s-button variant="primary" onClick={() => void decide("apply")} loading={busy === "apply"} disabled={busy !== null}>
              {busy === "apply" ? "Applying on Meta…" : "Confirm — change the budget on Meta"}
            </s-button>
          ) : (
            <s-button variant="primary" onClick={() => setConfirmApply(true)} disabled={busy !== null}>
              Apply to Meta
            </s-button>
          )
        ) : (
          <s-button variant="primary" onClick={() => void decide("approve")} loading={busy === "approve"} disabled={busy !== null}>
            Approve
          </s-button>
        )}
        <s-button variant="secondary" onClick={() => void decide("dismiss")} loading={busy === "dismiss"} disabled={busy !== null}>
          Dismiss
        </s-button>
      </s-stack>
      {message ? <s-text color="subdued">{message}</s-text> : null}
    </s-stack>
  );
}
