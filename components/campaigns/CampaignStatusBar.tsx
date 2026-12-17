"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { LocalTime } from "@/components/polaris/LocalTime";
import type { CampaignLocalStatus } from "@/lib/domain/vocabulary";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/CampaignStatusBar.tsx.
// State, handlers, the two-press confirms and every sentence are the SaaS's. Changed only
// where the conversion forces it:
//   · S3: no `workspaceId` prop (CampaignOverview passes the rest unchanged); the routes
//     are `/api/campaigns/{id}/control` and `/reconcile`.
//   · Markup: the tinted status strip → `s-banner` (warning when paused, success when
//     enabled, info otherwise), Button → `s-button`, Alert → `s-banner`, the raw budget
//     `<input>` → `s-text-field`, the Pause button's `title` hint → `s-tooltip`.
//
// WHAT THIS CAMPAIGN IS DOING, AND WHAT CAN BE DONE ABOUT IT.
//
// ── THE STATUS IS OURS, NOT GOOGLE'S, AND THE BAR SAYS SO ──
//
// `localStatus` is what the last confirmed platform call recorded, not a live
// read — §3.5.2 classes serving status as TRANSIENT. So this shows when it was
// confirmed and offers a REFRESH that actually re-reads the account, rather
// than presenting a stored value as current truth.
//
// ── PAUSE, RESUME AND THE DAILY BUDGET ──
//
// They call `POST …/control`, which changes Google FIRST and records the result
// locally only once Google has confirmed (D1). So this screen updates from the
// SERVER'S reply and the refreshed page — never optimistically. Resume and a
// budget change each ask to be confirmed, because both can start or increase spend.
// ─────────────────────────────────────────────────────────────────────────────

export function CampaignStatusBar({
  campaignId,
  status,
  confirmedAt,
  dailyBudgetMicros,
}: {
  campaignId: string;
  status: CampaignLocalStatus;
  /** When the platform last confirmed this. Null means never confirmed. */
  confirmedAt: string | null;
  /** The stored daily budget in micros. Omit to hide the budget control. */
  dailyBudgetMicros?: number;
}) {
  const router = useRouter();
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /**
   * What the read actually said, when it could not complete. A refresh that fails
   * silently is indistinguishable from one that found nothing changed.
   */
  const [unavailable, setUnavailable] = useState<string | null>(null);

  const paused = status === "paused";
  const enabled = status === "enabled";

  const [acting, setActing] = useState<"pause" | "resume" | "budget" | null>(null);
  const [confirmResume, setConfirmResume] = useState(false);
  const [budgetText, setBudgetText] = useState(dailyBudgetMicros ? String(dailyBudgetMicros / 1_000_000) : "");
  const [confirmBudget, setConfirmBudget] = useState(false);
  const [result, setResult] = useState<{ tone: "info" | "critical"; text: string } | null>(null);
  const canControl = status === "paused" || status === "enabled";
  const pauseHintId = `pause-hint-${campaignId}`;

  async function control(body: { action: "pause" | "resume" } | { action: "budget"; dailyBudget: string }) {
    if (acting) return;
    setActing(body.action);
    setResult(null);
    const res = await fetch(`/api/campaigns/${campaignId}/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = (await res.json().catch(() => null)) as { message?: string; error?: string } | null;
    setActing(null);
    setConfirmResume(false);
    setConfirmBudget(false);
    if (!res.ok) {
      setResult({ tone: "critical", text: payload?.error ?? "Google Ads did not accept the change." });
      return;
    }
    setResult({ tone: "info", text: payload?.message ?? "Done." });
    router.refresh();
  }

  async function refresh() {
    if (refreshing) return;
    setRefreshing(true);
    setError(null);
    setUnavailable(null);
    const res = await fetch(`/api/campaigns/${campaignId}/reconcile`, { method: "POST" });
    const body = (await res.json().catch(() => null)) as {
      error?: string;
      presence?: { verified?: boolean; message?: string };
    } | null;
    setRefreshing(false);
    if (!res.ok) {
      setError(body?.error ?? "The account could not be read.");
      return;
    }
    // A 200 does NOT mean Google answered. `verified` is the only thing that
    // says the read completed, and an unverified one has changed nothing about
    // what is known — so it is reported rather than quietly refreshed over.
    if (body?.presence && body.presence.verified === false) {
      setUnavailable(body.presence.message ?? "Google Ads could not be reached.");
    } else if (body?.presence?.verified === true) {
      // Said out loud, so a refresh that found nothing new does not look like a dead button.
      setResult({ tone: "info", text: "Checked with Google Ads just now. The status above is what Google reported." });
    }
    router.refresh();
  }

  return (
    <s-stack gap="small-300">
      <s-banner
        tone={paused ? "warning" : enabled ? "success" : "info"}
        heading={
          paused
            ? "Campaign is paused — no ads are serving."
            : enabled
              ? "Campaign is enabled — ads can serve."
              : status === "removed"
                ? "Campaign has been removed on the account."
                : "This campaign's status has not been confirmed yet."
        }
      >
        <s-stack gap="small-300">
          <s-paragraph>
            {confirmedAt ? (
              <>
                As last confirmed with Google on <LocalTime iso={confirmedAt} />. Google remains the authority on
                what is serving right now.
              </>
            ) : (
              "Nothing has been read back from Google since launch, so this is what AutoAds AI sent rather than what the account reports."
            )}
          </s-paragraph>
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-button variant="secondary" loading={refreshing} onClick={() => void refresh()}>
              Refresh status
            </s-button>
            {paused ? (
              confirmResume ? (
                <>
                  <s-button
                    variant="primary"
                    loading={acting === "resume"}
                    onClick={() => void control({ action: "resume" })}
                  >
                    Confirm — start spending
                  </s-button>
                  <s-button variant="tertiary" disabled={acting !== null} onClick={() => setConfirmResume(false)}>
                    Cancel
                  </s-button>
                </>
              ) : (
                <s-button
                  variant="secondary"
                  disabled={!canControl || acting !== null}
                  onClick={() => setConfirmResume(true)}
                >
                  Resume
                </s-button>
              )
            ) : (
              <>
                <s-button
                  variant="secondary"
                  disabled={!canControl || acting !== null}
                  loading={acting === "pause"}
                  onClick={() => void control({ action: "pause" })}
                  interestFor={pauseHintId}
                >
                  Pause
                </s-button>
                <s-tooltip id={pauseHintId}>
                  {canControl
                    ? "Stop this campaign serving on Google Ads"
                    : "The campaign's status is not confirmed — press Refresh status first"}
                </s-tooltip>
              </>
            )}
            {/* NO "Campaign stats" HERE. The campaign overview carries the one working link. */}
          </s-stack>
        </s-stack>
      </s-banner>

      {result ? (
        <s-banner tone={result.tone}>
          <s-paragraph>{result.text}</s-paragraph>
          {result.tone === "critical" ? <AskAssistantButton text={result.text} /> : null}
        </s-banner>
      ) : null}

      {dailyBudgetMicros !== undefined && canControl ? (
        <s-box padding="base" border="base" borderRadius="base" background="subdued">
          <s-stack gap="small-300">
            <s-grid gridTemplateColumns="minmax(0, 12rem) auto auto" gap="small-200" alignItems="end">
              <s-text-field
                label="Daily budget"
                value={budgetText}
                onInput={(event) => {
                  setBudgetText(event.currentTarget.value);
                  setConfirmBudget(false);
                }}
              />
              {confirmBudget ? (
                <>
                  <s-button
                    variant="primary"
                    loading={acting === "budget"}
                    onClick={() => void control({ action: "budget", dailyBudget: budgetText })}
                  >
                    Confirm new budget
                  </s-button>
                  <s-button variant="tertiary" disabled={acting !== null} onClick={() => setConfirmBudget(false)}>
                    Cancel
                  </s-button>
                </>
              ) : (
                <>
                  <s-button
                    variant="secondary"
                    disabled={acting !== null || budgetText.trim().length === 0}
                    onClick={() => setConfirmBudget(true)}
                  >
                    Change budget
                  </s-button>
                  <s-text />
                </>
              )}
            </s-grid>
            <s-text color="subdued">
              One change can move the budget by at most ×1.5 either way, and a budget shared with other campaigns is
              refused. Google is changed first; this page then shows what it confirmed.
            </s-text>
          </s-stack>
        </s-box>
      ) : null}

      {error ? (
        <s-banner tone="critical" heading="The account could not be read">
          <s-paragraph>{error}</s-paragraph>
          <AskAssistantButton />
        </s-banner>
      ) : null}

      {unavailable ? (
        <s-banner tone="warning" heading="Google Ads could not confirm this campaign">
          <s-paragraph>{unavailable}</s-paragraph>
          <s-paragraph>
            Nothing has been assumed from it — the campaign has not been treated as deleted, and
            no relaunch is offered on the strength of a read that did not complete.
          </s-paragraph>
          <AskAssistantButton />
        </s-banner>
      ) : null}

      <s-text color="subdued">
        Pause, resume and budget changes are sent to Google Ads first; this page shows what Google confirmed. Press
        Refresh status any time to re-read the account.
      </s-text>
    </s-stack>
  );
}
