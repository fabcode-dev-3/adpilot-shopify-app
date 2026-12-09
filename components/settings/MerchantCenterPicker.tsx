"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { GoogleSelectableRow } from "./GoogleAccountPicker";
import type { MerchantDetection } from "@/lib/google-merchant/detection";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 6) from ../adpilot-saas/components/pages/Workspace/
// MerchantCenterPicker.tsx. State and handlers are the SaaS's. Changed only where the
// conversion forces it: no `workspaceId` (S3; the route is /api/connections/google/
// merchant and the workspace comes from the session token), Settings is /app/settings,
// and the markup is Polaris (Alert → s-banner, ButtonLink → s-button href).
// ─────────────────────────────────────────────────────────────────────────────

function formatAdsId(customerId: string): string {
  return /^\d{10}$/.test(customerId)
    ? `${customerId.slice(0, 3)}-${customerId.slice(3, 6)}-${customerId.slice(6)}`
    : customerId;
}

/**
 * The Merchant Center picker.
 *
 * RENDERS WHAT `combineMerchantDetection` RETURNED AND DECIDES NOTHING: which
 * rows are selectable, and why the others are not, come from the pure function.
 * No data fetching here — the detection arrives from the server page, and
 * "Check again" re-runs that server component.
 *
 * Three states, worded differently on purpose:
 *   · found        — real linked accounts, choose one
 *   · none_linked  — a SUCCESSFUL read that found none: optional, not an error
 *   · unreadable   — Google could not be read: nothing concluded
 */
export function MerchantCenterPicker({ detection }: { detection: MerchantDetection }) {
  const router = useRouter();
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const settingsHref = `/app/settings`;

  async function select(merchantCenterId: string) {
    setSaving(merchantCenterId);
    setError(null);

    const res = await fetch(`/api/connections/google/merchant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ merchantCenterId }),
    });
    const body = (await res.json().catch(() => null)) as { error?: string } | null;

    setSaving(null);
    if (!res.ok) {
      setError(body?.error ?? "Could not save that Merchant Center account.");
      return;
    }
    router.push(settingsHref);
    router.refresh();
  }

  const selectable = detection.candidates.filter((c) => c.selectable);
  const unselectable = detection.candidates.filter((c) => !c.selectable);
  const recorded = detection.selected;

  return (
    <s-stack gap="base">
      <s-text color="subdued">
        Google Ads account <s-text type="strong">{formatAdsId(detection.customerId)}</s-text>
      </s-text>

      <s-banner
        tone={
          detection.state === "found"
            ? "info"
            : detection.state === "none_linked"
              ? "info"
              : "warning"
        }
        heading={detection.headline}
      >
        <s-paragraph>{detection.detail}</s-paragraph>
        {detection.needsReconnect ? (
          <s-paragraph>
            <s-text type="strong" tone="critical">
              A permission needs to be granted again before this can be read.
            </s-text>
          </s-paragraph>
        ) : null}
        <s-button slot="secondary-actions" onClick={() => router.refresh()}>
          Check again
        </s-button>
        {detection.state !== "found" && detection.state !== "none_linked" ? <AskAssistantButton /> : null}
      </s-banner>

      {recorded && recorded.linkedToAdsAccount === false ? (
        <s-banner tone="warning" heading="The recorded account is not linked here">
          <s-paragraph>
            Merchant Center {recorded.merchantCenterId} is recorded for this business, but Google
            Ads reports it is not linked to this Ads account. Shopping and Performance Max would
            not be able to use it — choose a linked account below.
          </s-paragraph>
          <AskAssistantButton />
        </s-banner>
      ) : null}

      {selectable.length > 0 ? (
        <s-stack gap="small-200">
          {selectable.map((c) => (
            <s-stack key={c.merchantCenterId} gap="small-300">
              <GoogleSelectableRow
                title={c.name ?? `Merchant Center ${c.merchantCenterId}`}
                subtitle={c.name ? c.merchantCenterId : "Name not available"}
                selected={recorded?.merchantCenterId === c.merchantCenterId}
                currentlyUsed={recorded?.merchantCenterId === c.merchantCenterId}
                busy={saving === c.merchantCenterId}
                disabled={saving !== null}
                onSelect={() => void select(c.merchantCenterId)}
              />
              {c.note ? <s-text color="subdued">{c.note}</s-text> : null}
            </s-stack>
          ))}
        </s-stack>
      ) : null}

      {detection.namesNote ? <s-text color="subdued">{detection.namesNote}</s-text> : null}

      {unselectable.length > 0 ? (
        <s-stack gap="small-200">
          <s-text type="strong">Other Merchant Center accounts you can access</s-text>
          {unselectable.map((c) => (
            <s-box
              key={c.merchantCenterId}
              padding="base"
              border="base"
              borderStyle="dashed"
              borderRadius="base"
            >
              <s-stack gap="none">
                <s-text type="strong">
                  {c.name ?? `Merchant Center ${c.merchantCenterId}`}{" "}
                  <s-text color="subdued">{c.merchantCenterId}</s-text>
                </s-text>
                {/* The reason renders VISIBLY, never in a tooltip. */}
                <s-text color="subdued">{c.reason}</s-text>
              </s-stack>
            </s-box>
          ))}
        </s-stack>
      ) : null}

      {error ? (
        <s-banner tone="critical">
          <s-paragraph>{error}</s-paragraph>
          <AskAssistantButton text={error} />
        </s-banner>
      ) : null}

      <s-box>
        <s-button href={settingsHref} variant="secondary">
          Back to settings
        </s-button>
      </s-box>
    </s-stack>
  );
}
