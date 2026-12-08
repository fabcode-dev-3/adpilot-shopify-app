"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { FeedLabelHelp } from "./FeedLabelHelp";

// ─────────────────────────────────────────────────────────────────────────────
// Ported from the SaaS `components/campaigns/FeedLabelForm.tsx` (Phase 7). Changed only where
// the conversion forces it: the `workspaceId` prop is gone (S3) and the PATCH goes to
// `/api/pipelines/[pipelineId]`; the markup is Polaris (`s-text-field`, `s-button`). The
// validation, the save, the refresh and every sentence are unchanged.
//
// The product feed label, filled in right where the Next step banner asks for it.
// It saves through the SAME route the Edit settings dialog uses, which validates the
// label again on the server. A suggestion (the target market's country code) is offered
// as a tap, never filled in silently: a feed with a custom label would show no products.
// ─────────────────────────────────────────────────────────────────────────────

export function FeedLabelForm({
  pipelineId,
  suggestion,
  merchantCenterId,
}: {
  pipelineId: string;
  suggestion: string | null;
  /** The Merchant Center account linked to this business, so the steps can name it. */
  merchantCenterId?: string | null;
}) {
  const router = useRouter();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [, startTransition] = useTransition();

  async function save() {
    const label = value.trim();
    if (!/^[A-Za-z0-9_-]{1,20}$/.test(label)) {
      setError("Use up to 20 letters, numbers, - or _ (for example IN).");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/pipelines/${pipelineId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ feedLabel: label }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(body?.error ?? "That could not be saved. Try again.");
        return;
      }
      // The page re-reads, the banner moves on to the next step.
      startTransition(() => router.refresh());
    } catch {
      setError("That could not be saved. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <s-stack gap="small-200">
      {/* Enter saves, as in the SaaS: `s-text-field` has no key handler, so the field sits in
          a form whose submit runs the same `save()` the button does. */}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <s-grid gridTemplateColumns="minmax(0, 1fr) auto" gap="small-200" alignItems="end">
          <s-text-field
            label="Product feed label"
            value={value}
            onInput={(e) => setValue(e.currentTarget.value)}
            maxLength={20}
            placeholder="IN"
            error={error ?? undefined}
          />
          <s-button type="submit" variant="primary" disabled={busy || value.trim() === ""}>
            {busy ? "Saving…" : "Save"}
          </s-button>
        </s-grid>
      </form>
      {suggestion && value.trim() !== suggestion ? (
        <s-box>
          <s-button variant="tertiary" onClick={() => setValue(suggestion)}>
            {`Use “${suggestion}” (your target market's country code)`}
          </s-button>
        </s-box>
      ) : null}
      <FeedLabelHelp merchantCenterId={merchantCenterId} />
    </s-stack>
  );
}
