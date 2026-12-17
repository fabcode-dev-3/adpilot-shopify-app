"use client";

import { useEffect, useEffectEvent, useState } from "react";
import { useRouter } from "next/navigation";
import { LaunchReviewModal } from "./LaunchReviewModal";
import { launchState, type LaunchState, type LaunchSummaryRow } from "@/lib/google-ads/launch-summary";
import type { ReadinessFinding } from "@/lib/google-ads/launch-readiness";
import type { PipelineStage } from "@/lib/domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// THE LAUNCH BUTTON AND EVERYTHING BEHIND IT, IN ONE PLACE.
//
// ── WHY THIS IS A COMPONENT AND NOT COPIED ONTO EACH PAGE ──
//
// A merchant finishes their ad copy on the ad copy page and wants to launch from
// there; the review page has the same button. Those are two ENTRY POINTS, and
// they must not become two launch systems — a second copy of this state would be
// a second place for the readiness gate, the duplicate-submit guard and the
// "submitted is not launched" rule to drift out of agreement.
//
// So the whole flow lives here: the free review read, the metered Google
// validate, the submit, the poll for the worker's outcome, and the modal. A page
// mounts it and passes nothing but identity.
//
// ── Phase 7 port (Polaris) ──
// Ported from ../adpilot-saas/components/campaigns/LaunchControl.tsx. State, handlers,
// polling and copy are the SaaS's. Changed only where the conversion forces it: no
// `workspaceId` prop (S3; the API base is /api/pipelines/{id}); Button + RocketIcon →
// `s-button icon="rocket"`; the poll's interval body is a `useEffectEvent` (the SaaS
// silenced exhaustive-deps with a disable comment, which this project's lint refuses) —
// same 3 s interval, same 120 s stated timeout, same stop conditions.
// ─────────────────────────────────────────────────────────────────────────────

export interface GoogleCheck {
  /** True when Google never gave a verdict (unreachable, rate-limited, unclassified). */
  couldNotCheck?: boolean;
  /** What to change to get past Google's refusal. */
  fixes?: string[];
  /** Where in the campaign Google found the problem. */
  where?: string[];
  /** The same locations as data, for the suggested-fix panel. */
  issues?: { code: string | null; field: string | null; part: string; adGroupName: string | null }[];
  ready: boolean;
  message?: string;
  problems?: string[];
  code?: string;
}

interface ReviewResponse {
  alreadyLaunched?: boolean;
  state?: LaunchState;
  configuration?: LaunchSummaryRow[];
  findings?: ReadinessFinding[];
  summary?: { blockers: number; warnings: number; notes: number; headline: string };
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
  workerStalled?: boolean;
  error?: string;
}

/** How often the modal asks whether the worker has finished. */
const LAUNCH_POLL_MS = 3_000;
/** How long it keeps asking before saying so rather than spinning forever. */
const LAUNCH_POLL_TIMEOUT_MS = 120_000;

export function LaunchControl({
  pipelineId,
  stage,
  launched,
  label = "Check & launch",
  variant = "primary",
}: {
  pipelineId: string;
  stage: string;
  launched: boolean;
  label?: string;
  variant?: "primary" | "secondary";
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [review, setReview] = useState<ReviewResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** This session submitted the launch and is waiting on the worker. */
  const [awaitingWorker, setAwaitingWorker] = useState(false);
  const [validating, setValidating] = useState(false);
  /**
   * GOOGLE'S OWN verdict from a validate-only pass, when the merchant asked for
   * one. Kept separate from `review` because they answer different questions and
   * cost different things — merging them would let a free local check be read as
   * Google's approval.
   */
  const [googleCheck, setGoogleCheck] = useState<GoogleCheck | null>(null);

  const base = `/api/pipelines/${pipelineId}`;

  /**
   * The readiness review. FREE — it reads only what this workspace already
   * stored and makes no Google call, which is why the modal can open on it and
   * poll it without spending a merchant's metered allowance.
   */
  async function loadReview(): Promise<ReviewResponse | null> {
    const res = await fetch(`${base}/review`);
    const body = (await res.json().catch(() => null)) as ReviewResponse | null;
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
    setGoogleCheck(null);
    setLoading(true);
    await loadReview();
    setLoading(false);
  }

  /** A suggested fix was applied: re-read what changed, then ask Google again. */
  async function afterFix() {
    router.refresh();
    await loadReview();
    await validateWithGoogle();
  }

  async function recheck() {
    setError(null);
    // A verdict about the PREVIOUS configuration must not outlive it.
    setGoogleCheck(null);
    setLoading(true);
    await loadReview();
    setLoading(false);
  }

  /**
   * Ask GOOGLE whether it would accept this campaign. Creates nothing.
   *
   * This is the one read in the product that spends a merchant's metered
   * allowance, so it is never automatic — it happens because someone pressed the
   * button. The launch itself validates again on the worker regardless, so this
   * is a convenience, not the gate.
   */
  async function validateWithGoogle() {
    if (validating) return;
    setValidating(true);
    setError(null);

    const res = await fetch(`${base}/launch`);
    const body = (await res.json().catch(() => null)) as (GoogleCheck & { error?: string }) | null;

    setValidating(false);
    if (!res.ok) {
      setError(body?.error ?? "Google could not be asked about this campaign.");
      return;
    }
    setGoogleCheck(body ?? null);
  }

  /**
   * Submit the launch.
   *
   * ── WHY THIS DOES NOT DECLARE SUCCESS ──
   *
   * `POST /launch` enqueues a job; a worker performs the Google mutate after the
   * response has already been sent. Treating 200 here as "launched" would tell
   * the merchant Google accepted a campaign Google has not been asked about
   * yet — and if the mutate then failed they would have been told the opposite
   * of the truth. So this moves to "Launching…" and polls the free review
   * endpoint until a Campaign row exists, which is the only evidence in this
   * system that anything was really created.
   */
  async function launch() {
    // The route is idempotent on the pipeline id and the queue refuses a second
    // job, so a double submit cannot create two campaigns. This is the local
    // half: it stops the second request being made at all.
    if (launching || awaitingWorker) return;

    setLaunching(true);
    setError(null);

    const res = await fetch(`${base}/launch`, { method: "POST" });
    const body = (await res.json().catch(() => null)) as
      | { error?: string; message?: string }
      | null;

    setLaunching(false);

    if (!res.ok) {
      // The server's own reason — an already-launched 409, a queue that is not
      // configured, a workspace guard. The modal stays OPEN so the merchant can
      // read it against the configuration that produced it.
      setError(body?.error ?? "Could not submit this launch.");
      await loadReview();
      return;
    }

    setAwaitingWorker(true);
  }

  /** One poll of the worker's outcome. Stops on a terminal state or the stated timeout. */
  const pollLaunch = useEffectEvent(async (startedAt: number, isCancelled: () => boolean) => {
    const body = await loadReview();
    if (isCancelled() || !body) return;

    if (body.alreadyLaunched || body.state === "launched" || body.state === "failed") {
      setAwaitingWorker(false);
      router.refresh();
      return;
    }
    if (Date.now() - startedAt > LAUNCH_POLL_TIMEOUT_MS) {
      setAwaitingWorker(false);
      setError(
        "The launch was submitted and has not reported back yet. It may still complete — " +
          "reopen this page in a minute to see where it got to. Nothing was created twice.",
      );
    }
  });

  /**
   * Watch for the worker's outcome.
   *
   * Polling rather than a socket: the review endpoint is free and already
   * exists, and a launch resolves in seconds. It stops on a terminal state or
   * on a stated timeout — never silently, because a spinner that gives up
   * without saying so reads as a hung page.
   */
  useEffect(() => {
    if (!awaitingWorker) return;

    let cancelled = false;
    const startedAt = Date.now();

    const timer = setInterval(() => {
      void pollLaunch(startedAt, () => cancelled);
    }, LAUNCH_POLL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [awaitingWorker]);

  const state: LaunchState = launchState({
    hasCampaign: Boolean(review?.alreadyLaunched) || launched,
    stage: stage as PipelineStage,
    blockers: review?.summary?.blockers ?? 0,
    awaitingWorker: awaitingWorker || launching,
  });

  return (
    <>
      <s-button
        variant={variant}
        icon="rocket"
        onClick={() => void openModal()}
        loading={loading && !open}
        disabled={launched}
      >
        {launched ? "Launched" : label}
      </s-button>

      <LaunchReviewModal
        open={open}
        state={state}
        pipelineId={pipelineId}
        configuration={review?.configuration ?? []}
        findings={review?.findings ?? []}
        summary={review?.summary ?? null}
        error={error}
        lastErrorCode={review?.lastErrorCode ?? null}
        lastErrorMessage={review?.lastErrorMessage ?? null}
        workerStalled={review?.workerStalled === true}
        loading={loading}
        launching={launching}
        awaitingWorker={awaitingWorker}
        googleCheck={googleCheck}
        validating={validating}
        onValidate={() => void validateWithGoogle()}
        onFixApplied={afterFix}
        onClose={() => {
          setOpen(false);
          setError(null);
        }}
        onLaunch={() => void launch()}
        onRecheck={() => void recheck()}
      />
    </>
  );
}
