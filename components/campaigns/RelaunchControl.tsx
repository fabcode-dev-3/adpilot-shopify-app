"use client";

import { useEffect, useEffectEvent, useState } from "react";
import { useRouter } from "next/navigation";
import { RelaunchReviewModal, type RelaunchCampaignView } from "./RelaunchReviewModal";
import {
  relaunchState,
  type ApprovalRow,
  type RelaunchState,
} from "@/lib/google-ads/relaunch-summary";
import type { LaunchSummaryRow } from "@/lib/google-ads/launch-summary";
import type { ReadinessFinding } from "@/lib/google-ads/launch-readiness";

// ─────────────────────────────────────────────────────────────────────────────
// THE RELAUNCH BUTTON AND EVERYTHING BEHIND IT.
//
// Same shape as `LaunchControl`, and for the same reason: the relaunch is
// reachable from the campaign overview and could reasonably be reachable from
// elsewhere, and two copies of this state would be two places for the
// duplicate-submit guard and the "submitted is not relaunched" rule to drift.
//
// ── SUBMITTED IS NOT RELAUNCHED ──
//
// `POST /relaunch` enqueues; a worker performs the mutate. So success is not
// the POST returning 202 — it is the RECORDED Google campaign id changing,
// which is the only evidence in this system that a new campaign exists. Until
// then this says "Relaunching…" and polls the free GET for that one fact.
//
// ── Phase 7 port (Polaris) ──
// Ported from ../adpilot-saas/components/campaigns/RelaunchControl.tsx. State, handlers,
// polling and copy are the SaaS's. Changed only where the conversion forces it: no
// `workspaceId` prop (S3; the API is /api/pipelines/{id}/relaunch); Button + RocketIcon →
// `s-button icon="rocket"`; the poll's interval body is a `useEffectEvent` (the SaaS
// silenced exhaustive-deps with a disable comment, which this project's lint refuses) —
// same interval, timeout and stop conditions.
// ─────────────────────────────────────────────────────────────────────────────

interface RelaunchResponse {
  campaign?: RelaunchCampaignView & { localStatus?: string };
  state?: RelaunchState;
  configuration?: LaunchSummaryRow[];
  approvals?: ApprovalRow[];
  needsApproval?: boolean;
  preview?: { headlines: string[]; descriptions: string[] };
  landingPageUrl?: string | null;
  findings?: ReadinessFinding[];
  summary?: { blockers: number; warnings: number; notes: number; headline: string };
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
  error?: string;
}

const POLL_MS = 3_000;
const POLL_TIMEOUT_MS = 120_000;

export function RelaunchControl({
  pipelineId,
  variant = "primary",
  label = "Relaunch campaign",
}: {
  pipelineId: string;
  variant?: "primary" | "secondary";
  label?: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [review, setReview] = useState<RelaunchResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  /**
   * The Google id this session submitted against.
   *
   * The polling condition, and deliberately not a boolean: "the recorded id is
   * no longer this one" is a fact about the database, where "we submitted a
   * while ago" is a fact about this browser tab. Only the first one means a
   * campaign was created.
   */
  const [replacing, setReplacing] = useState<string | null>(null);
  /**
   * The id of the campaign this session's relaunch actually created.
   *
   * Set only when the recorded id has CHANGED — the one piece of evidence that
   * a new campaign exists. It is what turns "Relaunching…" into "Relaunched",
   * and nothing else in this component is allowed to claim success.
   */
  const [createdId, setCreatedId] = useState<string | null>(null);

  const base = `/api/pipelines/${pipelineId}/relaunch`;

  /** FREE — stored state only, no Google call. Safe to poll. */
  async function load(): Promise<RelaunchResponse | null> {
    const res = await fetch(base);
    const body = (await res.json().catch(() => null)) as RelaunchResponse | null;
    if (!res.ok) {
      setError(body?.error ?? "Could not read this campaign.");
      return null;
    }
    setReview(body);
    return body;
  }

  async function openModal() {
    setOpen(true);
    setError(null);
    setLoading(true);
    await load();
    setLoading(false);
  }

  async function recheck() {
    setError(null);
    setLoading(true);
    await load();
    setLoading(false);
  }

  /**
   * Confirm the relaunch.
   *
   * THE LOCAL HALF OF THE DUPLICATE GUARD. The durable half is the route's job
   * key — `{pipelineId}:relaunch:{the id being replaced}` — which BullMQ and
   * then `JobRun`'s unique index both refuse a second time. This stops the
   * second request being made at all, which is what a double-clicking merchant
   * actually experiences.
   */
  async function confirm() {
    if (submitting || replacing) return;

    setSubmitting(true);
    setError(null);

    const res = await fetch(base, { method: "POST" });
    const body = (await res.json().catch(() => null)) as
      | { error?: string; replacingGoogleCampaignId?: string }
      | null;

    setSubmitting(false);

    if (!res.ok) {
      // The server's own reason — the campaign is still live, the account could
      // not be read, the queue is not configured. The modal STAYS OPEN so it is
      // read against the campaign that produced it.
      setError(body?.error ?? "Could not submit this relaunch.");
      await load();
      return;
    }

    // A previous run's success must not make this one look already finished.
    setCreatedId(null);
    setReplacing(body?.replacingGoogleCampaignId ?? review?.campaign?.googleCampaignId ?? null);
  }

  /** One poll: success is the recorded id having CHANGED from the one being replaced. */
  const pollRelaunch = useEffectEvent(async (startedAt: number, isCancelled: () => boolean) => {
    const body = await load();
    if (isCancelled() || !body) return;

    if (body.campaign && body.campaign.googleCampaignId !== replacing) {
      setReplacing(null);
      setCreatedId(body.campaign.googleCampaignId);
      router.refresh();
      return;
    }
    if (Date.now() - startedAt > POLL_TIMEOUT_MS) {
      setReplacing(null);
      setError(
        "The relaunch was submitted and has not reported back yet. It may still complete — " +
          "reopen this page in a minute to see where it got to. Nothing was created twice, " +
          "and this build still points at the campaign it did before.",
      );
    }
  });

  /** Watch for the worker's outcome — the recorded id changing. */
  useEffect(() => {
    if (!replacing) return;

    let cancelled = false;
    const startedAt = Date.now();

    const timer = setInterval(() => {
      void pollRelaunch(startedAt, () => cancelled);
    }, POLL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [replacing]);

  // The SERVER's state, with the two facts only this session knows folded in.
  const state: RelaunchState = review?.campaign
    ? relaunchState({
        verifiedDeleted: review.campaign.localStatus === "removed",
        statusConfirmedAt: review.campaign.statusConfirmedAt ?? null,
        awaitingWorker: Boolean(replacing) || submitting,
        replaced: Boolean(createdId),
        lastErrorCode: review.lastErrorCode ?? null,
      })
    : (review?.state ?? "unverified");

  return (
    <>
      <s-button variant={variant} icon="rocket" onClick={() => void openModal()} loading={loading && !open}>
        {label}
      </s-button>

      <RelaunchReviewModal
        open={open}
        state={state}
        pipelineId={pipelineId}
        campaign={review?.campaign ?? null}
        configuration={review?.configuration ?? []}
        approvals={review?.approvals ?? []}
        needsApproval={Boolean(review?.needsApproval)}
        preview={review?.preview ?? { headlines: [], descriptions: [] }}
        landingPageUrl={review?.landingPageUrl ?? null}
        findings={review?.findings ?? []}
        summary={review?.summary ?? null}
        error={error}
        lastErrorCode={review?.lastErrorCode ?? null}
        lastErrorMessage={review?.lastErrorMessage ?? null}
        loading={loading}
        submitting={submitting || Boolean(replacing)}
        onClose={() => {
          setOpen(false);
          setError(null);
        }}
        onConfirm={() => void confirm()}
        onRecheck={() => void recheck()}
      />
    </>
  );
}
