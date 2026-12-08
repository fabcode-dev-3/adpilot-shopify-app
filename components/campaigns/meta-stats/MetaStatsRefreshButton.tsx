"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 8) from ../adpilot-saas/components/campaigns/meta-stats/MetaStatsRefreshButton.tsx.
// State, handler and every sentence are the SaaS's. Changed only where the conversion forces it:
//   · S3: no `workspaceId` prop; the route is `/api/meta-campaigns/{id}/stats`.
//   · Markup: the SaaS rendered it in the PageHeader's `actions`. It must now be rendered as a
//     DIRECT CHILD of `s-page`: the button carries `slot="primary-action"` (the page's
//     primary action), and the failure `s-banner` (SaaS Alert) is an unslotted sibling, so it
//     shows in the page body where the component is placed.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * REFRESH — the one control on the stats page that calls Meta. Everything else
 * on the page is rendered on the server from saved rows.
 */
export function MetaStatsRefreshButton({
  campaignId,
  days,
}: {
  campaignId: string;
  days: number;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  async function refresh() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/meta-campaigns/${campaignId}/stats?days=${days}`, {
        method: "POST",
      });
      const payload = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) setError(payload?.error ?? "The refresh did not complete. Nothing was changed.");
      startTransition(() => router.refresh());
    } catch {
      setError("Meta could not be reached. Nothing was changed; the figures shown are from the last refresh.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <s-button slot="primary-action" variant="primary" onClick={() => void refresh()} loading={busy} disabled={busy}>
        {busy ? "Refreshing from Meta…" : "Refresh from Meta"}
      </s-button>
      {error ? <ProblemBanner tone="critical" heading="Refresh failed" message={error} /> : null}
    </>
  );
}
