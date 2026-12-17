"use client";

import { useRef } from "react";

import { LaunchProgress } from "@/components/campaigns/LaunchProgress";
import { googleLaunchProgress } from "@/lib/launch-progress";
import { NO_WORKER_MESSAGE, NO_WORKER_TITLE } from "@/lib/queue/worker-health";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import { LAUNCH_STATE_VIEW, type LaunchState, type LaunchSummaryRow } from "@/lib/google-ads/launch-summary";
import type { ReadinessFinding } from "@/lib/google-ads/launch-readiness";
import { GoogleFixPanel, type RefusalIssueDto } from "./GoogleFixPanel";
import { useAdminModal, type ModalElement } from "./useAdminModal";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";
import { describeLaunchFailure } from "@/lib/google-ads/launch-failure-text";

// ─────────────────────────────────────────────────────────────────────────────
// THE CONFIRMATION STEP FOR THE ONE IRREVERSIBLE ACTION IN THE PRODUCT.
//
// ── IT SHOWS THE CAMPAIGN, NOT A REASSURANCE ──
//
// A launch writes a campaign to a real ad account against a real budget. A
// confirm dialog that says "are you sure?" and nothing else is asking a merchant
// to approve something they have not been shown. Every row here is a field the
// builder already stores and the launch already sends.
//
// ── SUBMITTED IS NOT LAUNCHED ──
//
// `POST /launch` ENQUEUES; a worker performs the mutate afterwards. So the
// success state is not reached by the POST returning 200 — it is reached when a
// Campaign row exists, which is the only evidence in this system that Google
// created anything. Until then this says "Launching…" and says why.
//
// ── THE MODAL DECIDES NOTHING ──
//
// Readiness is the server's `reviewLaunch` verdict and the launch guards are the
// route's. This renders them. A modal that computed its own "ready" would be a
// second opinion that could disagree with the thing actually holding the gate.
//
// ── Phase 7 port (Polaris) ──
// Rebuilt from ../adpilot-saas/components/campaigns/LaunchReviewModal.tsx. Props, state
// logic, gates and copy are the SaaS's. Changed only where the conversion forces it:
//   · no `workspaceId` prop (S3); `fixHref(area, pipelineId)` builds `/app/...` links;
//   · Modal → `s-modal` driven by id (`useAdminModal`); Launch is its primary action, the
//     rest secondary actions; Cancel closes with `command="--hide"`. The admin draws the
//     modal, so Esc / ✕ close it even mid-submit (the SaaS ignored those while launching);
//     closing cancels nothing — the request is already sent and the control keeps polling;
//   · the sticky header is the first block of the body (an admin modal has no sticky region);
//   · the disabled Launch button's `title` tooltip is shown as visible text instead;
//   · Badge/Alert/dl → s-badge, ProblemBanner/s-banner, bordered s-box rows;
//   · Phase 9: "Ask the assistant what this means" (SaaS AlertExtras) is on every warning and
//     critical banner (`AskAssistantButton`; the ProblemBanner carries its own). Pressing it
//     leaves for the assistant page, which closes this modal (see `useAdminModal`).
// ─────────────────────────────────────────────────────────────────────────────

type BadgeTone = "neutral" | "info" | "success" | "warning" | "critical";

const TONE: Record<LaunchState, BadgeTone> = {
  needs_attention: "warning",
  ready: "success",
  submitted: "info",
  launched: "success",
  failed: "critical",
};

const SEVERITY_TONE: Record<string, BadgeTone> = {
  blocker: "critical",
  warning: "warning",
  note: "neutral",
};

const SEVERITY_LABEL: Record<string, string> = {
  blocker: "Blocks launch",
  warning: "Worth a look",
  note: "For information",
};

/**
 * Where a finding is fixed.
 *
 * ── WHY THE MODAL LINKS OUT AT ALL ──
 *
 * A blocker that says "the ad group has no keywords" and leaves the merchant to
 * find the keywords step is a dead end wearing a red badge. Every area this app
 * can route to gets a link straight to the screen that clears it.
 *
 * `null` means THERE IS NOWHERE TO SEND THEM — a Merchant Center problem is
 * fixed in Google, not here. A link to a page that cannot fix it would be worse
 * than no link, so those render as text.
 */
export function fixHref(area: string, pipelineId: string): string | null {
  const pipeline = `/app/pipelines/${pipelineId}`;
  switch (area) {
    case "connection":
      // Fixed on the workspace's own connection screen, not on the campaign.
      return `/app/connections/google`;
    case "copy":
    case "extensions":
    case "policy":
      return `${pipeline}/ad-copy`;
    case "images":
      // Local store visits (Performance Max) and YouTube.
      return `${pipeline}/images`;
    case "video":
      // YouTube: the video is set on the campaign itself.
      return pipeline;
    case "keywords":
    case "structure":
      return `${pipeline}/keywords`;
    case "budget":
    case "targeting":
      return pipeline;
    default:
      return null;
  }
}

const FIX_LABEL: Record<string, string> = {
  connection: "Connect Google Ads",
  copy: "Edit ad copy",
  images: "Add images",
  video: "Open campaign",
  extensions: "Edit extensions",
  policy: "Open policy review",
  keywords: "Review keywords",
  structure: "Review ad groups",
  budget: "Edit campaign settings",
  targeting: "Edit campaign settings",
};

export function LaunchReviewModal({
  open,
  state,
  pipelineId,
  configuration,
  findings,
  summary,
  error,
  lastErrorCode,
  lastErrorMessage,
  workerStalled = false,
  loading,
  launching,
  awaitingWorker,
  googleCheck,
  validating,
  onValidate,
  onFixApplied,
  onClose,
  onLaunch,
  onRecheck,
}: {
  open: boolean;
  state: LaunchState;
  /** Identity, so a finding can link to the screen that fixes it. */
  pipelineId: string;
  configuration: LaunchSummaryRow[];
  findings: ReadinessFinding[];
  summary: { blockers: number; warnings: number; notes: number; headline: string } | null;
  /** An API or validation error from this session's own attempt. */
  error: string | null;
  /** The classified code of a previously failed launch, when there was one. */
  lastErrorCode: string | null;
  /** Our sentence for the stored failure, with where Google found it, when one was saved. */
  lastErrorMessage?: string | null;
  /** Submitted, and no worker has claimed the job after the grace period. */
  workerStalled?: boolean;
  loading: boolean;
  launching: boolean;
  /**
   * TRUE only while THIS session is waiting on the worker it just submitted to.
   *
   * A `submitted` state with this false is a launch that was submitted at some
   * earlier point and never reported back — which is recoverable, and looks
   * completely different to the merchant than one that is actively running.
   */
  awaitingWorker: boolean;
  /** Google's own validate-only verdict, when the merchant asked for one. */
  googleCheck: { ready: boolean; couldNotCheck?: boolean; fixes?: string[]; where?: string[]; issues?: RefusalIssueDto[]; message?: string; problems?: string[] } | null;
  validating: boolean;
  onValidate: () => void;
  /** A suggested fix was applied; check with Google again. */
  onFixApplied?: () => void | Promise<void>;
  onClose: () => void;
  onLaunch: () => void;
  onRecheck: () => void;
}) {
  const modalRef = useRef<ModalElement | null>(null);
  const modalId = useAdminModal(modalRef, open, onClose, "launch-review");
  const view = LAUNCH_STATE_VIEW[state];
  // NON-BLOCKING FINDINGS (warnings, notes) are not rendered as their own
  // cards — the header's counts already say how many there are, and
  // the detail lived in "Worth knowing before you launch", which restated
  // guidance a merchant can read on the builder screen itself. Only what
  // actually stops the launch gets a card here.
  // POLICY IS ITS OWN SECTION, not another line in the blockers list.
  //
  // `reviewLaunch` now GATES a group-based campaign's ad-group verdicts:
  // unreviewed, stale, still-running and manual_review arrive as `blocker`
  // (needs_revision is a `warning` since 2026-12-16), and only a current `passed`
  // verdict produces no finding at all. So the gate is the server's, exactly as it is for every
  // other blocker — this modal renders it rather than deciding it.
  //
  // Split out because "your copy makes a claim your site does not support" is
  // a different KIND of problem from "this ad group has no keywords": one is
  // fixed by rewriting a line in the review itself, the other by going to a
  // different step. Mixing them under one heading buries the distinction.
  const policyFindings = findings.filter((f) => f.area === "policy");
  const policyBlocking = policyFindings.some((f) => f.severity === "blocker");
  // Everything else that blocks, so policy is not listed twice.
  const blockers = findings.filter((f) => f.severity === "blocker" && f.area !== "policy");

  /**
   * A launch that was submitted and never came back.
   *
   * The job is enqueued for a SEPARATE worker process. If that worker is not
   * running — or died mid-job — the stage stays `launch_pending` and nothing
   * else ever moves it, so every later visit reads a launch still in flight and
   * the dialog offers no way forward. That is the state this branch recovers.
   */
  const stalled = state === "submitted" && !awaitingWorker && !launching;

  // THE GATE, IN ONE PLACE. Launching is possible from `ready`, or from a
  // stalled submission — never while something is actually in flight.
  //
  // RETRYING A STALLED LAUNCH CANNOT DOUBLE-CREATE. Three independent guards
  // stand in the way: the route refuses outright once a Campaign row exists,
  // the queue's job id is the pipeline id so a still-queued job is deduplicated
  // rather than repeated, and the launch itself reconciles against the
  // deterministic campaign name before it creates anything.
  // `state === "ready"` already requires zero blockers, and an unresolved
  // policy verdict is now one — so this is the server's gate. `policyBlocking`
  // is restated here as defence in depth and to drive the disabled reason
  // below; it can only ever agree with `state`, never over-block on its own.
  const canLaunch =
    (state === "ready" || stalled || (state === "failed" && (summary?.blockers ?? 0) === 0)) && !launching && !loading && !policyBlocking;

  // The SaaS showed this as the disabled button's tooltip; Polaris shows it as text.
  const launchDisabledReason =
    policyBlocking && !launching
      ? "Every ad group's copy has to pass the policy and claims review first."
      : undefined;

  return (
    <s-modal id={modalId} ref={modalRef} heading="Review and launch" size="large">
      <s-stack gap="base">
        <s-paragraph>This is exactly what will be created on your connected Google Ads account.</s-paragraph>

        {/* The state and the counts are the context for everything below them. */}
        <s-box border="base" borderRadius="base" padding="small-200" background="subdued">
          <s-stack gap="small-200">
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-badge tone={TONE[state]}>{view.label}</s-badge>
              {summary && state !== "launched" ? (
                <s-text color="subdued">
                  {summary.blockers} blocking · {summary.warnings} warnings · {summary.notes} notes
                </s-text>
              ) : null}
            </s-stack>
            <s-paragraph>{view.blurb}</s-paragraph>
          </s-stack>
        </s-box>

        {state === "submitted" || state === "failed" || state === "launched" ? (
          <LaunchProgress
            steps={googleLaunchProgress({ state, workerStalled: workerStalled || stalled, lastErrorCode })}
          />
        ) : null}

        {workerStalled && !stalled ? (
          <s-banner tone="warning" heading={NO_WORKER_TITLE}>
            <s-paragraph>{NO_WORKER_MESSAGE}</s-paragraph>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {stalled ? (
          <s-banner tone="warning" heading="This launch never reported back">
            <s-stack gap="small-200">
              <s-paragraph>
                It was submitted, and the background worker that creates the campaign has not said
                what happened to it. No campaign exists on the account, so nothing was created and
                nothing is spending.
              </s-paragraph>
              <s-paragraph>
                In development this usually means the worker process is not running — it is separate
                from the web server and is started with <s-text type="strong">npm run worker</s-text>.
              </s-paragraph>
              <s-paragraph>
                Trying again is safe: a campaign that already exists is refused outright, a job still
                queued is reused rather than repeated, and the launch reconciles against the account
                before creating anything.
              </s-paragraph>
            </s-stack>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {error ? <ProblemBanner tone="critical" heading="That launch did not go through" message={error} /> : null}

        {/* GOOGLE'S OWN ANSWER, kept visually distinct from AutoAds AI's. The two
            are different questions: ours is "does this look right", Google's is
            "would I accept this". Only the second is Google's opinion, and only
            after a launch does Google actually create anything. */}
        {googleCheck ? (
          googleCheck.ready ? (
            <s-banner tone="success" heading="Google accepted this in a validation pass">
              <s-paragraph>
                {googleCheck.message ??
                  "Google validated the campaign without creating it. A validation pass is not a launch — nothing exists on the account yet."}
              </s-paragraph>
            </s-banner>
          ) : (
            <s-banner
              tone="warning"
              heading={
                googleCheck.couldNotCheck
                  ? "Google's check did not finish"
                  : "Google would refuse this campaign"
              }
            >
              <s-stack gap="small-200">
                {googleCheck.message ? <s-paragraph>{googleCheck.message}</s-paragraph> : null}
                {googleCheck.problems && googleCheck.problems.length > 0 ? (
                  <s-unordered-list>
                    {googleCheck.problems.map((problem, i) => (
                      <s-list-item key={i}>{problem}</s-list-item>
                    ))}
                  </s-unordered-list>
                ) : null}
                {googleCheck.where && googleCheck.where.length > 0 ? (
                  <s-stack gap="small-100">
                    <s-text type="strong">Where Google found it</s-text>
                    <s-unordered-list>
                      {googleCheck.where.map((line, i) => (
                        <s-list-item key={i}>{line}</s-list-item>
                      ))}
                    </s-unordered-list>
                  </s-stack>
                ) : null}
                {!googleCheck.couldNotCheck && googleCheck.issues && googleCheck.issues.length > 0 && onFixApplied ? (
                  <GoogleFixPanel
                    // A new verdict (new issues) starts the panel afresh.
                    key={JSON.stringify(googleCheck.issues)}
                    pipelineId={pipelineId}
                    issues={googleCheck.issues}
                    onApplied={onFixApplied}
                  />
                ) : null}
                {googleCheck.fixes && googleCheck.fixes.length > 0 ? (
                  <s-stack gap="small-100">
                    <s-text type="strong">What you can change</s-text>
                    <s-ordered-list>
                      {googleCheck.fixes.map((fix, i) => (
                        <s-list-item key={i}>{fix}</s-list-item>
                      ))}
                    </s-ordered-list>
                  </s-stack>
                ) : null}
              </s-stack>
              <AskAssistantButton />
            </s-banner>
          )
        ) : null}

        {state === "failed" && lastErrorCode && !error ? (
          <s-banner tone="critical" heading="The last launch attempt failed">
            <s-stack gap="small-200">
              <s-paragraph>
                {lastErrorMessage ?? describeLaunchFailure(lastErrorCode).text}
              </s-paragraph>
              <s-paragraph>
                No campaign was created, so nothing is running and nothing was charged.
                {googleCheck || lastErrorMessage ? null : " Press “Ask Google why” to see the reason Google gives (nothing is created)."}
              </s-paragraph>
              <s-text color="subdued">Code: {lastErrorCode}</s-text>
            </s-stack>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {/* BLOCKERS FIRST AND SEPARATELY. They are the reason the button is
            disabled, so burying them under the configuration would leave a
            merchant looking at a greyed-out control with no explanation.
            NO FIX-IT NAVIGATION HERE — this modal summarizes the problem and
            its impact; the builder screen it belongs to is where it gets
            fixed, and a merchant closes this to go there. */}
        {blockers.length > 0 ? (
          <s-stack gap="small-200">
            <s-heading>Needs attention before launch</s-heading>
            <FindingGroups
              findings={blockers}
              pipelineId={pipelineId}
              onNavigate={onClose}
              showFix={false}
            />
          </s-stack>
        ) : null}

        {/* POLICY, IN ITS OWN SECTION. Each message names the ad group it is
            about, so this is also the answer to "which ones need changes". */}
        {policyFindings.length > 0 ? (
          <s-stack gap="small-200">
            <s-heading>
              {policyBlocking
                ? "Changes required before launch"
                : "Policy and claims review"}
            </s-heading>
            {policyBlocking ? (
              <s-paragraph>
                Every ad group&rsquo;s copy has to pass the policy and claims review before this
                campaign can launch. Fix the lines below in the ad copy step&rsquo;s review — you
                can edit them there and re-check without leaving the page.
              </s-paragraph>
            ) : null}
            <FindingGroups
              findings={policyFindings}
              pipelineId={pipelineId}
              onNavigate={onClose}
              showFix={false}
            />
          </s-stack>
        ) : null}

        <s-stack gap="small-200">
          <s-heading>What will be created</s-heading>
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

        {launchDisabledReason ? <s-text color="subdued">{launchDisabledReason}</s-text> : null}
      </s-stack>

      {state === "launched" ? (
        <s-button slot="secondary-actions" commandFor={modalId} command="--hide">
          Close
        </s-button>
      ) : (
        <>
          {/* Cancel is withheld mid-flight: the request is already gone, and a
              dialog that offers to cancel something it cannot cancel is a lie. */}
          <s-button slot="secondary-actions" commandFor={modalId} command="--hide" disabled={launching}>
            {state === "submitted" ? "Close" : "Cancel"}
          </s-button>
          {state === "submitted" ? (
            <s-button slot="secondary-actions" onClick={onRecheck} loading={loading}>
              Check again
            </s-button>
          ) : null}
          {state === "needs_attention" || state === "failed" ? (
            <s-button slot="secondary-actions" onClick={onRecheck} loading={loading}>
              Re-check
            </s-button>
          ) : null}
          {state === "ready" || state === "needs_attention" || state === "failed" ? (
            <s-button slot="secondary-actions" onClick={onValidate} loading={validating} disabled={launching}>
              {validating ? "Asking Google…" : state === "failed" ? "Ask Google why" : "Validate with Google"}
            </s-button>
          ) : null}
          {state !== "submitted" || stalled ? (
            <s-button
              slot="primary-action"
              variant="primary"
              icon="rocket"
              onClick={onLaunch}
              disabled={!canLaunch}
              loading={launching}
            >
              {stalled || state === "failed" ? "Try launching again" : "Launch campaign"}
            </s-button>
          ) : null}
        </>
      )}
    </s-modal>
  );
}

/** One "what will be created" row — the SaaS's compact label/value `dl` entry. */
export function ConfigurationRow({ row, first }: { row: LaunchSummaryRow; first: boolean }) {
  return (
    <s-box padding="small-200" borderWidth={first ? "none" : "base none none none"} borderColor="base">
      <s-grid gridTemplateColumns="minmax(0, 9rem) minmax(0, 1fr)" gap="base">
        <s-text type="strong" color="subdued">
          {row.label}
        </s-text>
        <s-stack gap="none">
          <s-text type={row.absent ? "strong" : "generic"} tone={row.absent ? "critical" : undefined}>
            {row.value}
          </s-text>
          {row.note ? <s-text color="subdued">{row.note}</s-text> : null}
        </s-stack>
      </s-grid>
    </s-box>
  );
}

/**
 * Findings, grouped by the area that fixes them.
 *
 * ── WHY GROUP AT ALL ──
 *
 * Two thin ad groups produce two findings that differ only in a quoted name,
 * each repeating the same four-line explanation and each carrying its own
 * identical "Review ad groups" button. Three buttons to one destination is
 * three times the height and no extra information — and the repetition buries
 * the findings that ARE different.
 *
 * So the explanation and the destination appear ONCE per area, and the
 * individual messages sit under them as a list. Nothing is dropped: every
 * finding the server sent is still rendered, and the count is stated.
 */
export function FindingGroups({
  findings,
  pipelineId,
  onNavigate,
  showFix = true,
}: {
  findings: ReadinessFinding[];
  pipelineId: string;
  /** Closes the modal, so navigating does not leave a dialog open behind it. */
  onNavigate: () => void;
  /**
   * Whether each group renders its "fix" sentence and a navigation button to
   * the screen that clears it. Defaults to true, which is `RelaunchReviewModal`'s
   * unchanged behaviour. The launch review modal passes `false`: it summarizes
   * problems and their impact rather than offering a second editing workflow —
   * a merchant closes it and uses the relevant builder section instead.
   */
  showFix?: boolean;
}) {
  // Insertion-ordered, so the server's own ordering survives grouping.
  const byArea = new Map<string, ReadinessFinding[]>();
  for (const finding of findings) {
    const group = byArea.get(finding.area);
    if (group) group.push(finding);
    else byArea.set(finding.area, [finding]);
  }

  return (
    <s-stack gap="small-200">
      {[...byArea.entries()].map(([area, group]) => {
        const href = showFix ? fixHref(area, pipelineId) : null;
        // The fix sentence is per-finding but identical across a group in
        // practice; showing the first once beats showing the same line N times.
        const fix = showFix ? group.find((finding) => finding.fix)?.fix : undefined;

        return (
          <s-box key={area} border="base" borderRadius="base" padding="small-200">
            <s-stack gap="small-200">
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-badge tone={SEVERITY_TONE[group[0].severity] ?? "neutral"}>
                  {SEVERITY_LABEL[group[0].severity] ?? group[0].severity}
                </s-badge>
                <s-text color="subdued">{area.replace(/_/g, " ")}</s-text>
                {group.length > 1 ? <s-text color="subdued">{`${group.length} items`}</s-text> : null}
              </s-stack>

              {group.length === 1 ? (
                <s-paragraph>{group[0].message}</s-paragraph>
              ) : (
                <s-unordered-list>
                  {group.map((finding, i) => (
                    <s-list-item key={i}>{finding.message}</s-list-item>
                  ))}
                </s-unordered-list>
              )}

              {fix ? <s-paragraph>{fix}</s-paragraph> : null}

              {/* Closing matters for a link to the page the merchant is already
                  on, where nothing navigates and the dialog would otherwise stay
                  open over the very thing they came to fix. */}
              {href ? (
                <s-box>
                  <s-button href={href} onClick={onNavigate}>
                    {FIX_LABEL[area] ?? "Go and fix this"}
                  </s-button>
                </s-box>
              ) : null}
            </s-stack>
          </s-box>
        );
      })}
    </s-stack>
  );
}
