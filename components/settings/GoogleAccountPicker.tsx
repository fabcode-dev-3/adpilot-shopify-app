"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import type { AccountPickerData } from "@/lib/google-ads/account-list";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 6) from ../adpilot-saas/components/pages/Workspace/
// GoogleAccountPicker.tsx. State and handlers are the SaaS's. Changed only where the
// conversion forces it: no `workspaceId` (S3; the route is /api/connections/google/
// accounts and the workspace comes from the session token), Settings is /app/settings,
// and the markup is Polaris (Alert → s-banner, Card → s-box, Field → s-text-field).
// The SaaS `SelectableRow` is rebuilt below as `GoogleSelectableRow`.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The Google Ads account picker.
 *
 * NO DATA FETCHING HERE. The list arrives as a prop from the page, which is a
 * server component that calls `loadAccountPickerData` directly. The first
 * version fetched in a `useEffect` and lint refused it — and the rule was
 * right: a client fetch waterfall for data the server already has is worse in
 * every way, and it is what both reference projects rule out.
 *
 * The credential is therefore never involved on the client at all. This
 * component sees a list of ids.
 *
 * A FAILED READ IS NOT A FINDING: when `readable` is false the panel says so
 * and offers MANUAL ENTRY, rather than rendering an empty list — "we could not
 * ask" and "you have no accounts" are different facts with different fixes.
 */
export function GoogleAccountPicker({ data }: { data: AccountPickerData }) {
  const router = useRouter();
  const [manualId, setManualId] = useState("");
  const [saving, setSaving] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  async function select(customerId: string) {
    setSaving(customerId);
    setSaveError(null);

    const res = await fetch(`/api/connections/google/accounts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ customerId }),
    });
    const body = (await res.json().catch(() => null)) as { error?: string } | null;

    setSaving(null);
    if (!res.ok) {
      setSaveError(body?.error ?? "Could not save that account.");
      return;
    }
    router.push(`/app/settings`);
    router.refresh();
  }

  return (
    <s-stack gap="base">
      {data.readable ? (
        data.customers.length > 0 ? (
          <s-stack gap="small-200">
            {data.customers.map((customer) => (
              <GoogleSelectableRow
                key={customer.customerId}
                title={customer.display}
                subtitle={customer.customerId}
                selected={customer.customerId === data.selected}
                currentlyUsed={customer.customerId === data.selected}
                busy={saving === customer.customerId}
                disabled={saving !== null}
                onSelect={() => void select(customer.customerId)}
              />
            ))}
          </s-stack>
        ) : (
          // Read successfully and genuinely empty — a real finding, worded as
          // one and distinct from the unreadable case below.
          <s-banner tone="warning" heading="No Google Ads accounts on that Google account">
            <s-paragraph>
              The Google account you connected does not have access to any Google Ads
              accounts. Reconnect with a different Google account, or enter a customer ID
              below if you know it.
            </s-paragraph>
            <AskAssistantButton />
          </s-banner>
        )
      ) : (
        <s-banner tone="warning" heading="Your account list could not be read">
          <s-paragraph>{data.reason}</s-paragraph>
          {data.needsReconnect ? (
            <s-paragraph>
              <s-text type="strong" tone="critical">
                This connection needs to be re-authorized before it can be used.
              </s-text>
            </s-paragraph>
          ) : null}
          {/* `router.refresh()` re-runs the SERVER component, which re-reads
              the list. No client fetch, no effect. */}
          <s-button slot="secondary-actions" onClick={() => router.refresh()}>
            Try again
          </s-button>
          <AskAssistantButton />
        </s-banner>
      )}

      <s-section heading="Or enter a customer ID">
        <s-stack gap="base">
          <s-paragraph>
            <s-text color="subdued">
              Useful when the list could not be read, or when you manage the account through a different Google login.
            </s-text>
          </s-paragraph>
          <s-grid gridTemplateColumns="minmax(0, 24rem)">
            <s-text-field
              label="Google Ads customer ID"
              details="Ten digits, shown at the top right of Google Ads — e.g. 123-456-7890."
              error={saveError ?? undefined}
              value={manualId}
              onInput={(e) => setManualId(e.currentTarget.value)}
              placeholder="123-456-7890"
            />
          </s-grid>
          <s-box>
            <s-button
              variant="primary"
              onClick={() => void select(manualId)}
              disabled={manualId.trim().length === 0 || saving !== null}
              loading={saving === manualId}
            >
              Use this ID
            </s-button>
          </s-box>
        </s-stack>
      </s-section>
    </s-stack>
  );
}

/**
 * One choosable account. Rebuilt from the SaaS `SelectableRow` (shared by both Google
 * pickers so the two selection UIs are identical — they are the same decision, made
 * twice). The SaaS made the whole row a `<button>`; Polaris draws it as a bordered
 * s-box whose action is an s-button, so no control is nested inside another.
 * Selection is the only highlighted state: a chosen row shows a success badge.
 */
export function GoogleSelectableRow({
  title,
  subtitle,
  selected,
  currentlyUsed = false,
  busy = false,
  actionLabel = "Use this",
  onSelect,
  disabled = false,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  selected: boolean;
  currentlyUsed?: boolean;
  busy?: boolean;
  actionLabel?: string;
  onSelect: () => void;
  disabled?: boolean;
}) {
  return (
    <s-box padding="base" border="base" borderRadius="base" background={selected ? "subdued" : "base"}>
      <s-grid gridTemplateColumns="1fr auto" gap="base" alignItems="center">
        <s-stack gap="none">
          <s-text type="strong">{title}</s-text>
          {subtitle ? <s-text color="subdued">{subtitle}</s-text> : null}
        </s-stack>
        {selected ? (
          <s-badge tone="success" icon="check">
            {currentlyUsed ? "currently used" : "selected"}
          </s-badge>
        ) : (
          <s-button variant="secondary" onClick={onSelect} disabled={disabled} loading={busy}>
            {busy ? "Saving…" : actionLabel}
          </s-button>
        )}
      </s-grid>
    </s-box>
  );
}
