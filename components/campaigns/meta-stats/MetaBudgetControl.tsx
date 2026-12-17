"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 8) from ../adpilot-saas/components/campaigns/meta-stats/MetaBudgetControl.tsx.
// State, handler and every sentence are the SaaS's — including ONE press to update (the
// SaaS had no confirm step here; the server's live read, drift check and ×1.5 cap are the
// guard). Changed only where the conversion forces it:
//   · S3: no `workspaceId` prop; the route is `/api/meta-campaigns/{id}/budget`.
//   · Markup: the label + raw `<input inputMode="decimal">` → one `s-text-field`
//     (`label` = the same words, controlled `value`; `s-text-field` has no `inputMode`, so
//     the phone keypad hint is lost — the amount is still parsed by the server), Button →
//     `s-button`, Alert → `s-banner` (the failure one via `ProblemBanner`).
// ─────────────────────────────────────────────────────────────────────────────

/**
 * CHANGE THE DAILY BUDGET — manual only. The server reads the live budget from
 * Meta, refuses on drift or a change beyond ×1.5, writes Meta first and only
 * then updates AutoAds AI's record. This component shows what the server said.
 */
export function MetaBudgetControl({
  campaignId,
  currentAmount,
  currencyCode,
}: {
  campaignId: string;
  currentAmount: string | null;
  currencyCode: string;
}) {
  const router = useRouter();
  const [amount, setAmount] = useState(currentAmount ?? "");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const [, startTransition] = useTransition();

  async function submit() {
    setBusy(true);
    setResult(null);
    try {
      const res = await fetch(`/api/meta-campaigns/${campaignId}/budget`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dailyBudget: amount }),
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
      setBusy(false);
    }
  }

  return (
    <s-stack gap="small-300">
      <s-grid gridTemplateColumns="minmax(0, 12rem) auto" gap="small-200" alignItems="end">
        <s-text-field
          label={`Daily budget (${currencyCode})`}
          value={amount}
          onInput={(event) => setAmount(event.currentTarget.value)}
          disabled={busy}
        />
        <s-button
          variant="secondary"
          onClick={() => void submit()}
          loading={busy}
          disabled={busy || amount.trim() === "" || amount.trim() === currentAmount}
        >
          {busy ? "Updating on Meta…" : "Update budget"}
        </s-button>
      </s-grid>
      <s-text color="subdued">
        One change can move the budget by at most ×1.5 either way. AutoAds AI reads the budget on Meta first and will not
        overwrite a change made in Ads Manager.
      </s-text>
      {result ? (
        result.tone === "success" ? (
          <s-banner tone="success" heading="Budget updated">
            <s-paragraph>{result.text}</s-paragraph>
          </s-banner>
        ) : (
          <ProblemBanner tone="critical" heading="Not changed" message={result.text} />
        )
      ) : null}
    </s-stack>
  );
}
