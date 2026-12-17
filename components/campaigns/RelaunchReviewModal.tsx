"use client";

import { useRef } from "react";
import { LocalTime } from "@/components/polaris/LocalTime";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import { ConfigurationRow } from "./LaunchReviewModal";
import { FindingGroups } from "./LaunchReviewModal";
import { useAdminModal, type ModalElement } from "./useAdminModal";
import {
  RELAUNCH_STATE_VIEW,
  type ApprovalRow,
  type ApprovalTone,
  type RelaunchState,
} from "@/lib/google-ads/relaunch-summary";
import type { LaunchSummaryRow } from "@/lib/google-ads/launch-summary";
import type { ReadinessFinding } from "@/lib/google-ads/launch-readiness";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import { describeLaunchFailure } from "@/lib/google-ads/launch-failure-text";

// ─────────────────────────────────────────────────────────────────────────────
// REVIEW AND RELAUNCH — the confirmation for replacing a deleted campaign.
//
// ── IT IS THE LAUNCH MODAL'S SHAPE, WITH ONE EXTRA QUESTION ──
//
// Built on the SAME modal mechanism and rendering findings through the SAME
// `FindingGroups` the launch review uses, so there is one dialog system and one
// "here is what is wrong and where you fix it" implementation. What a relaunch
// adds is the question a first launch does not have to ask: the campaign this
// build launched is gone, so **what exactly goes out this time**? That is the
// approval summary, and it is the reason this is not a plain "are you sure?".
//
// ── THE DELETED CAMPAIGN IS NOT COMING BACK, AND IT SAYS SO ──
//
// Google treats REMOVED as terminal — no call restores it, in this app or in
// the Google Ads UI. A merchant pressing Relaunch is creating something NEW
// with a new id, new history and no performance data, and telling them
// otherwise by omission would be the kindest-looking lie on this screen.
//
// ── THE MODAL DECIDES NOTHING ──
//
// The state, the readiness findings and the approval counts all arrive from the
// server. The one thing computed here is whether the button can be pressed, and
// that is the ordinary "not while a request is in flight" guard, not a second
// opinion about whether a relaunch is allowed.
//
// ── Phase 7 port (Polaris) ──
// Rebuilt from ../adpilot-saas/components/campaigns/RelaunchReviewModal.tsx. Props, gate and
// copy are the SaaS's. Changed only where the conversion forces it: no `workspaceId` (S3;
// links are `/app/pipelines/{id}/ad-copy`); Modal → `s-modal` by id (`useAdminModal`), so Esc
// / ✕ close it even mid-submit (closing cancels nothing — the control keeps polling); the
// sticky header is the body's first block; Badge/Alert/dl/ad mockup → s-badge, s-banner,
// bordered s-box rows. Phase 9: "Ask the assistant what this means" (SaaS AlertExtras) is on
// every warning and critical banner (`AskAssistantButton`; the ProblemBanner carries its own).
// ─────────────────────────────────────────────────────────────────────────────

type BadgeTone = "neutral" | "info" | "success" | "warning" | "critical";

const STATE_TONE: Record<RelaunchState, BadgeTone> = {
  deleted: "warning",
  live: "success",
  unverified: "neutral",
  relaunching: "info",
  relaunched: "success",
  failed: "critical",
};

const APPROVAL_TONE: Record<ApprovalTone, BadgeTone> = {
  ok: "success",
  needs_approval: "warning",
  absent: "neutral",
};

const APPROVAL_LABEL: Record<ApprovalTone, string> = {
  ok: "Will be sent",
  needs_approval: "Needs approval",
  absent: "None",
};

export interface RelaunchCampaignView {
  googleCampaignId: string;
  campaignName: string;
  statusConfirmedAt: string | null;
  previousGoogleCampaignIds: string[];
}

export function RelaunchReviewModal({
  open,
  state,
  pipelineId,
  campaign,
  configuration,
  approvals,
  needsApproval,
  preview,
  landingPageUrl,
  findings,
  summary,
  error,
  lastErrorCode,
  lastErrorMessage,
  loading,
  submitting,
  onClose,
  onConfirm,
  onRecheck,
}: {
  open: boolean;
  state: RelaunchState;
  pipelineId: string;
  campaign: RelaunchCampaignView | null;
  configuration: LaunchSummaryRow[];
  approvals: ApprovalRow[];
  needsApproval: boolean;
  preview: { headlines: string[]; descriptions: string[] };
  landingPageUrl: string | null;
  findings: ReadinessFinding[];
  summary: { blockers: number; warnings: number; notes: number; headline: string } | null;
  /** This session's own failure, if any. */
  error: string | null;
  lastErrorCode: string | null;
  lastErrorMessage?: string | null;
  loading: boolean;
  submitting: boolean;
  onClose: () => void;
  onConfirm: () => void;
  onRecheck: () => void;
}) {
  const modalRef = useRef<ModalElement | null>(null);
  const modalId = useAdminModal(modalRef, open, onClose, "relaunch-review");
  const view = RELAUNCH_STATE_VIEW[state];
  const blockers = findings.filter((finding) => finding.severity === "blocker");
  const rest = findings.filter((finding) => finding.severity !== "blocker");
  const adCopyHref = `/app/pipelines/${pipelineId}/ad-copy`;

  // THE GATE. `deleted` is the only state a relaunch is offered from, and it
  // traces back to a Google read that actually completed — the server sets it
  // from `localStatus === "removed"`, and the POST re-reads Google before
  // anything is created. `submitting` and `loading` are the duplicate-submit
  // guard's local half; the route's job key is the durable one.
  const canConfirm = state === "deleted" && !submitting && !loading;

  return (
    <s-modal id={modalId} ref={modalRef} heading="Review and relaunch" size="large">
      <s-stack gap="base">
        <s-paragraph>
          This creates a NEW campaign from the keywords and ad copy approved right now. The deleted campaign is not restored.
        </s-paragraph>

        {/* The state and the counts are the context for everything below. */}
        <s-box border="base" borderRadius="base" padding="small-200" background="subdued">
          <s-stack gap="small-200">
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-badge tone={STATE_TONE[state]}>{view.label}</s-badge>
              {needsApproval ? <s-badge tone="warning">Needs approval</s-badge> : null}
              {summary && state !== "relaunched" ? (
                <s-text color="subdued">
                  {summary.blockers} blocking · {summary.warnings} warnings · {summary.notes} notes
                </s-text>
              ) : null}
            </s-stack>
            <s-paragraph>{view.blurb}</s-paragraph>
          </s-stack>
        </s-box>

        {/* THE DELETED CAMPAIGN, NAMED. Without the id and the name, "your
            campaign was deleted" is an assertion about something the merchant
            cannot check against their own account. */}
        {campaign && state === "deleted" ? (
          <s-banner tone="warning" heading="The campaign this build launched is gone">
            <s-stack gap="small-200">
              <s-paragraph>
                <s-text type="strong">{campaign.campaignName}</s-text> (Google id{" "}
                <s-text type="strong">{campaign.googleCampaignId}</s-text>) is no longer in the Google
                Ads account, so nothing is spending.
              </s-paragraph>
              <s-paragraph>
                Removal is permanent in Google Ads — it cannot be undone there or here. Relaunching
                creates a new campaign with a new id, and its performance history starts from zero.
              </s-paragraph>
              {campaign.statusConfirmedAt ? (
                <s-paragraph>
                  Confirmed with Google on <LocalTime iso={String(campaign.statusConfirmedAt)} />. It is
                  checked again before anything is created.
                </s-paragraph>
              ) : null}
            </s-stack>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {error ? <ProblemBanner tone="critical" heading="That relaunch did not go through" message={error} /> : null}

        {state === "failed" && lastErrorCode && !error ? (
          <s-banner tone="critical" heading="The last relaunch attempt failed">
            <s-stack gap="small-200">
              <s-paragraph>{lastErrorMessage ?? describeLaunchFailure(lastErrorCode).text}</s-paragraph>
              <s-paragraph>No campaign was created, so this build still points at the campaign it did before.</s-paragraph>
              <s-text color="subdued">Code: {lastErrorCode}</s-text>
            </s-stack>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {blockers.length > 0 ? (
          <s-stack gap="small-200">
            <s-heading>Needs attention before relaunch</s-heading>
            <FindingGroups
              findings={blockers}
              pipelineId={pipelineId}
              onNavigate={onClose}
            />
          </s-stack>
        ) : null}

        {/* ── WHAT IS APPROVED RIGHT NOW ──────────────────────────────────
            The half a first launch does not need. These are counted from the
            rows the relaunch itself reads, so an unapproved sitelink shows as
            one that will NOT be sent rather than quietly disappearing. */}
        <s-stack gap="small-200">
          <s-stack direction="inline" gap="small-200" alignItems="center" justifyContent="space-between">
            <s-heading>What will be sent this time</s-heading>
            <s-button variant="tertiary" href={adCopyHref} onClick={onClose}>
              Review ad copy
            </s-button>
          </s-stack>
          <s-box border="base" borderRadius="base">
            {approvals.map((row, i) => (
              <s-box key={row.label} padding="small-200" borderWidth={i === 0 ? "none" : "base none none none"} borderColor="base">
                <s-stack gap="small-100">
                  <s-stack direction="inline" gap="small-200" alignItems="center">
                    <s-text type="strong" color="subdued">
                      {row.label}
                    </s-text>
                    <s-text type="strong">{row.value}</s-text>
                    <s-badge tone={APPROVAL_TONE[row.tone]}>{APPROVAL_LABEL[row.tone]}</s-badge>
                  </s-stack>
                  <s-text color="subdued">{row.note}</s-text>
                </s-stack>
              </s-box>
            ))}
          </s-box>
        </s-stack>

        {/* THE AD, FROM THE COPY APPROVED NOW — not from what was launched. */}
        {preview.headlines.length > 0 ? (
          <s-stack gap="small-200">
            <s-heading>The ad as it stands</s-heading>
            <s-box border="base" borderRadius="base" padding="small-200">
              <s-stack gap="small-100">
                <s-text color="subdued">{`Sponsored · ${landingPageUrl ?? "your business's site"}`}</s-text>
                <s-text type="strong" tone="info">
                  {preview.headlines.join(" | ")}
                </s-text>
                <s-text>{preview.descriptions.join(" ")}</s-text>
                <s-text color="subdued">
                  Google mixes and matches headlines and descriptions, so this is one of many
                  combinations rather than the ad a searcher is guaranteed to see.
                </s-text>
              </s-stack>
            </s-box>
          </s-stack>
        ) : null}

        <s-stack gap="small-200">
          <s-heading>The campaign that will be created</s-heading>
          {loading && configuration.length === 0 ? (
            <s-text color="subdued">Reading this campaign…</s-text>
          ) : (
            <s-box border="base" borderRadius="base">
              {configuration.map((row, i) => (
                <ConfigurationRow key={row.label} row={row} first={i === 0} />
              ))}
            </s-box>
          )}
        </s-stack>

        {rest.length > 0 ? (
          <s-stack gap="small-200">
            <s-heading>Worth knowing before you relaunch</s-heading>
            <FindingGroups
              findings={rest}
              pipelineId={pipelineId}
              onNavigate={onClose}
            />
          </s-stack>
        ) : null}

        {/* THE IDS THIS BUILD HAS ALREADY REPLACED. Kept because the change log
            refers to them and an operator reading it needs somewhere to look
            them up — the campaigns themselves are gone from the account. */}
        {campaign && campaign.previousGoogleCampaignIds.length > 0 ? (
          <s-text color="subdued">
            {`Previously launched as ${campaign.previousGoogleCampaignIds.join(", ")}. Those campaigns were removed in Google Ads and cannot be restored.`}
          </s-text>
        ) : null}
      </s-stack>

      {state === "relaunched" ? (
        <s-button slot="secondary-actions" commandFor={modalId} command="--hide">
          Close
        </s-button>
      ) : (
        <>
          <s-button slot="secondary-actions" commandFor={modalId} command="--hide" disabled={submitting}>
            {state === "relaunching" ? "Close" : "Cancel"}
          </s-button>
          {needsApproval ? (
            <s-button slot="secondary-actions" icon="text" href={adCopyHref} onClick={onClose}>
              Review ad copy
            </s-button>
          ) : null}
          <s-button slot="secondary-actions" onClick={onRecheck} loading={loading} disabled={submitting}>
            {state === "relaunching" ? "Check again" : "Re-check"}
          </s-button>
          {state === "relaunching" ? null : (
            <s-button
              slot="primary-action"
              variant="primary"
              icon="rocket"
              onClick={onConfirm}
              disabled={!canConfirm}
              loading={submitting}
            >
              Confirm relaunch
            </s-button>
          )}
        </>
      )}
    </s-modal>
  );
}
