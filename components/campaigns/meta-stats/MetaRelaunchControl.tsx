"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import { ConfirmModal } from "@/components/polaris/ConfirmModal";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 8) from ../adpilot-saas/components/campaigns/meta-stats/MetaRelaunchControl.tsx.
// State, handler and every sentence are the SaaS's. Changed only where the conversion forces it:
//   · S3: no `workspaceId` prop; the route is `/api/meta-campaigns/{id}/relaunch`, and the
//     server's `nextHref` is already `/app/meta-pipelines/{id}/preview`.
//   · Markup: Alert → `s-banner` (warning; the failure one via `ProblemBanner`), Button →
//     `s-button`, the SaaS `Modal` → `ConfirmModal` (its title is the heading, its
//     description the first paragraph; "Check with Meta and continue" is the primary action,
//     shown loading while Meta is asked; Cancel is disabled while busy).
//   · The SaaS ignored a close while busy. An admin-hosted `s-modal` can still be dismissed
//     (Esc) and React state must follow its `hide` event (`useAdminModal`), so a close is
//     always recorded; it does NOT cancel the request — its answer still navigates or shows
//     the "Not relaunched" banner exactly as before. On success the modal is closed before
//     `router.push`: the admin hosts it outside the app's page, so it would not unmount
//     with the page the way the SaaS dialog did.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A META CAMPAIGN THAT WAS DELETED ON META — and the one way forward.
 *
 * Pressing the button asks the server to confirm with Meta that the campaign is
 * really deleted, which it does before changing anything. Nothing is created on
 * Meta here: on success the merchant is taken to Preview & launch, the ordinary
 * launch flow, to review and press Launch. This component decides nothing about
 * whether a relaunch is allowed; it shows the server's answer.
 */
export function MetaRelaunchControl({ campaignId }: { campaignId: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function prepare() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/meta-campaigns/${campaignId}/relaunch`, {
        method: "POST",
      });
      const body = (await res.json().catch(() => null)) as
        | { error?: string; nextHref?: string; message?: string }
        | null;
      if (!res.ok || !body?.nextHref) {
        setError(body?.error ?? "Meta could not be asked, so nothing was changed.");
        setBusy(false);
        setOpen(false);
        return;
      }
      // A full navigation: the build page's state changed on the server.
      setOpen(false);
      router.push(body.nextHref);
      router.refresh();
    } catch {
      setError("AutoAds AI could not be reached, so nothing was changed.");
      setBusy(false);
      setOpen(false);
    }
  }

  return (
    <s-stack gap="small-300">
      <s-banner tone="warning" heading="This campaign no longer exists on Meta">
        <s-stack gap="small-300">
          <s-paragraph>
            It was deleted in Meta Ads Manager (or archived). It is not running and cannot be paused, resumed or
            changed from here. You can launch this build again as a new campaign.
          </s-paragraph>
          <s-box>
            <s-button onClick={() => setOpen(true)} disabled={busy}>
              Relaunch campaign
            </s-button>
          </s-box>
        </s-stack>
        <AskAssistantButton />
      </s-banner>

      {error ? <ProblemBanner tone="critical" heading="Not relaunched" message={error} /> : null}

      <ConfirmModal
        open={open}
        onClose={() => setOpen(false)}
        heading="Relaunch this campaign?"
        confirmLabel={busy ? "Asking Meta…" : "Check with Meta and continue"}
        onConfirm={() => void prepare()}
        busy={busy}
      >
        <s-stack gap="small-200">
          <s-paragraph>AutoAds AI will first ask Meta to confirm the campaign is really deleted.</s-paragraph>
          <s-paragraph>
            A relaunch creates a <s-text type="strong">new</s-text> campaign, ad set and ad from this build&apos;s
            current settings. All of it is created <s-text type="strong">paused</s-text>, so nothing spends until you
            resume it.
          </s-paragraph>
          <s-paragraph>
            Nothing is created yet. If Meta confirms the old campaign is deleted, you are taken to Preview &amp; launch
            to review everything and press Launch yourself.
          </s-paragraph>
          <s-paragraph>
            The deleted campaign&apos;s saved figures and recommendations are cleared here, so the new campaign starts
            clean. The history of what AutoAds AI changed on your account is kept. If Meta says the campaign is archived
            or still exists, nothing is changed.
          </s-paragraph>
        </s-stack>
      </ConfirmModal>
    </s-stack>
  );
}
