"use client";

import { useRef, type ReactNode } from "react";
import { LaunchProgress } from "@/components/campaigns/LaunchProgress";
import { metaLaunchProgress } from "@/lib/launch-progress";
import { NO_WORKER_MESSAGE, NO_WORKER_TITLE } from "@/lib/queue/worker-health";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import { useAdminModal, type ModalElement } from "@/components/polaris/useAdminModal";
import { StoredImage } from "@/components/campaigns/adimages/StoredImage";
import { imageSourceLabel, type AdState } from "@/lib/meta-ads/ad-state";
import type { MetaLaunchState } from "@/lib/meta-ads/launch-state";
import {
  AREA_LABEL,
  launchFixTarget,
  type LaunchFinding,
  type LaunchReadiness,
  type LaunchReview,
} from "@/lib/meta-ads/launch-review";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// REVIEW AND LAUNCH — the last thing a merchant sees before a Meta campaign is
// created. Modelled on the Google launch review's interaction (status and counts
// pinned at the top, blockers apart from warnings, one footer of actions), and
// Meta's own in every word and field.
//
// ── IT DECIDES NOTHING ──
//
// The blockers, the warnings and whether Launch may be pressed all arrive from
// `lib/meta-ads/launch-review.ts`, which is pure and tested. The sections are
// `buildAdState`'s — the same model the Review step renders. This file arranges.
//
// ── EVERY BLOCKER SAYS WHAT, AND WHERE TO FIX IT ──
//
// A Fix link goes to the one step that owns the thing, and closes the dialog so
// a merchant is not left looking at it over the screen they came to change.
//
// ── Phase 8 port (Polaris) ──
// Rebuilt from ../adpilot-saas/components/campaigns/preview/MetaLaunchReviewModal.tsx.
// Props (minus `workspaceId`, S3), exported view types, sections and copy are the SaaS's.
// Changed only where the conversion forces it:
//   · Modal → an `s-modal` driven ONLY by `useAdminModal` (by id). Launch is its primary
//     action; Validate and Cancel/Close are secondary actions; Cancel/Close close it with
//     `commandFor`+`command="--hide"`. The admin draws the modal, so Esc / ✕ close it even
//     mid-launch (the SaaS ignored those while launching) — closing cancels nothing, the
//     request is already sent and the screen keeps polling. Cancel is still withheld
//     (disabled) mid-flight, as in the SaaS;
//   · the pinned header is the first block of the body (an admin modal has no sticky
//     region); the disabled Launch button's `title` tooltip is printed as text (the SaaS
//     already printed it beside the buttons as well);
//   · Badge/Alert/ul rows → s-badge, s-banner/ProblemBanner, bordered s-box rows; a Fix
//     link → `s-button href` whose onClick closes the dialog; images → `StoredImage`;
//   · `launchFixTarget` (ported lib, unchanged signature) still takes a workspace id it no
//     longer uses — URLs carry none (S3) — so it is passed "".
// ─────────────────────────────────────────────────────────────────────────────

export interface LaunchPolicyView {
  label: string;
  tone: "success" | "warning" | "danger" | "outline";
  headline: string;
  lastRun: string | null;
  blocking: number;
  warnings: number;
}

/** The workspace's Meta connection, as the server's state view describes it. */
export interface LaunchConnectionView {
  /** `describeMetaConnection`'s own headline and detail — never re-derived here. */
  headline: string;
  detail: string;
  /** May Meta campaigns be built on it, by the same availability the gate reads. */
  usable: boolean;
  accountName: string | null;
  pageSelected: boolean;
  currencyCode: string | null;
}

export interface LaunchImagesView {
  /** The shapes AutoAds AI makes for every image, e.g. "1:1 — Feed". */
  shapes: string[];
  /** The shape the ad set's placements suit best. */
  suggested: string;
}

type BadgeTone = "neutral" | "info" | "success" | "warning" | "critical";

/** The SaaS badge tones, in Polaris's words ("danger" → critical, "outline" → neutral). */
function badgeTone(tone: string): BadgeTone {
  switch (tone) {
    case "success":
      return "success";
    case "warning":
      return "warning";
    case "danger":
      return "critical";
    case "info":
      return "info";
    default:
      return "neutral";
  }
}

export function MetaLaunchReviewModal({
  open,
  onClose,
  metaPipelineId,
  review,
  readiness,
  launch,
  pollStopped,
  workerStalled = false,
  adState,
  images,
  policy,
  connection,
  preview,
  checking,
  launching,
  error,
  onValidate,
  onLaunch,
}: {
  open: boolean;
  onClose: () => void;
  metaPipelineId: string;
  /** Stored findings merged with Meta's answer, when there is one. */
  review: LaunchReview;
  readiness: LaunchReadiness;
  /** The REAL launch state, from the server's rows. */
  launch: Pick<MetaLaunchState, "state" | "failureCode" | "failureMessage"> &
    Partial<Pick<MetaLaunchState, "created" | "failedStep">>;
  /** Polling gave up before an outcome — the launch may still be running. */
  pollStopped: boolean;
  /** Launching, and no worker has claimed the job after the grace period. */
  workerStalled?: boolean;
  adState: AdState;
  images: LaunchImagesView;
  policy: LaunchPolicyView;
  connection: LaunchConnectionView;
  /** The ad as it will appear — the Preview step's own mockup, rendered here. */
  preview: ReactNode;
  checking: boolean;
  launching: boolean;
  error: string | null;
  onValidate: () => void;
  onLaunch: () => void;
}) {
  const modalRef = useRef<ModalElement | null>(null);
  const modalId = useAdminModal(modalRef, open, onClose, "meta-launch-review");
  // Only a COMPLETE launch closes the flow. Launching keeps the dialog open and
  // the button disabled; a failure leaves Launch available as the retry.
  const done = readiness.state === "launched";

  return (
    <s-modal id={modalId} ref={modalRef} heading="Review and launch" size="large">
      <s-stack gap="base">
        <s-paragraph>
          This is exactly what will be created on your connected Meta ad account — the campaign, ad
          set and ad, all paused.
        </s-paragraph>

        {/* PINNED: the verdict is the context for everything below it. */}
        <s-box border="base" borderRadius="base" padding="small-200" background="subdued">
          <s-stack gap="small-200">
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-badge tone={badgeTone(readiness.tone)}>{readiness.label}</s-badge>
              {done ? null : (
                <s-text color="subdued">
                  {review.blockers.length} blocking · {review.warnings.length} warning
                  {review.warnings.length === 1 ? "" : "s"}
                </s-text>
              )}
            </s-stack>
            <s-paragraph>{readiness.explanation}</s-paragraph>
          </s-stack>
        </s-box>

        {error ? <ProblemBanner tone="critical" message={error} /> : null}

        {/* THE LAST ATTEMPT'S REAL OUTCOME — the step it stopped at, what exists
            on Meta, and why — so reopening a failed launch says so at once. */}
        {launch.state === "failed" && launch.failureMessage ? (
          <s-banner tone="critical" heading="The last launch attempt failed">
            <s-paragraph>
              {launch.failureMessage}
              {launch.failureCode ? (
                <>
                  {" "}
                  <s-text type="strong">{launch.failureCode}</s-text>
                </>
              ) : null}
            </s-paragraph>
            <AskAssistantButton />
          </s-banner>
        ) : null}
        {launch.state === "launching" || launch.state === "failed" || launch.state === "launched" ? (
          <LaunchProgress
            steps={metaLaunchProgress({
              state: launch.state,
              created: launch.created ?? [],
              failedStep: launch.failedStep ?? null,
              workerStalled,
              failureMessage: launch.failureMessage,
            })}
          />
        ) : null}
        {launch.state === "launching" && workerStalled ? (
          <s-banner tone="warning" heading={NO_WORKER_TITLE}>
            <s-paragraph>{NO_WORKER_MESSAGE}</s-paragraph>
            <AskAssistantButton />
          </s-banner>
        ) : null}
        {launch.state === "launching" && pollStopped && !workerStalled ? (
          <s-banner tone="warning" heading="Still running">
            <s-paragraph>
              The launch has not reported a result yet. It may still be running — reopen this page
              in a minute to see the outcome. Nothing will be launched twice.
            </s-paragraph>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {review.blockers.length > 0 ? (
          <FindingList
            title="Blocking — fix before launch"
            severity="block"
            findings={review.blockers}
            metaPipelineId={metaPipelineId}
            onNavigate={onClose}
          />
        ) : null}

        {review.warnings.length > 0 ? (
          <FindingList
            title="Warnings — these do not stop the launch"
            severity="warn"
            findings={review.warnings}
            metaPipelineId={metaPipelineId}
            onNavigate={onClose}
          />
        ) : null}

        {/* THE PREVIEW, IN THE FINAL STEP — the same mockup the page shows, so
            the last thing read before Launch is the ad itself. */}
        <s-stack gap="small-200">
          <s-heading>Preview</s-heading>
          <s-box maxInlineSize="320px">{preview}</s-box>
        </s-stack>

        <s-stack gap="small-200">
          <s-heading>What will be created</s-heading>

          {adState.sections.map((section) => (
            <Section key={section.id} title={section.id === "audience" ? "Ad set" : section.title}>
              {section.rows.map((row) => (
                <Row key={row.label} label={row.label} value={row.value} note={row.note} missing={row.missing} />
              ))}
            </Section>
          ))}

          <Section title={adState.isCarousel ? `Ad images — ${adState.products.length} cards` : "Ad image"}>
            {adState.products.length === 0 ? (
              <Row label="Image" value="No image chosen" missing />
            ) : (
              adState.products.map((product, index) => (
                <s-box
                  key={`${product.title}:${index}`}
                  padding="small-200"
                  borderWidth="none none base none"
                  borderColor="base"
                >
                  <s-grid gridTemplateColumns="40px minmax(0, 1fr) auto" gap="small-200" alignItems="center">
                    <s-box inlineSize="40px" borderRadius="small" overflow="hidden" background="strong">
                      {product.imageUrl ? (
                        <StoredImage src={product.imageUrl} alt="" aspectRatio="1/1" />
                      ) : (
                        <s-text color="subdued">None</s-text>
                      )}
                    </s-box>
                    <s-stack gap="none">
                      <s-text type="strong">{product.title}</s-text>
                      {product.headline ? (
                        <s-text color="subdued">
                          {product.headline}
                          {product.description ? ` · ${product.description}` : ""}
                        </s-text>
                      ) : null}
                    </s-stack>
                    <s-badge tone={product.source === "none" ? "critical" : "neutral"}>
                      {product.source === "none" ? "Needs an image" : imageSourceLabel(product.source)}
                    </s-badge>
                  </s-grid>
                </s-box>
              ))
            )}
            <Row
              label="Shapes"
              value={images.shapes.join(" · ")}
              note={`${images.suggested} suits the placements chosen on the ad set.`}
            />
          </Section>

          <Section title="Policy & review">
            <s-box padding="small-200">
              <s-stack gap="small-100">
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-badge tone={badgeTone(policy.tone)}>{policy.label}</s-badge>
                  <s-text color="subdued">
                    {policy.blocking} blocking · {policy.warnings} warning{policy.warnings === 1 ? "" : "s"}
                  </s-text>
                </s-stack>
                <s-text>{policy.headline}</s-text>
                {policy.lastRun ? <s-text color="subdued">{policy.lastRun}</s-text> : null}
              </s-stack>
            </s-box>
          </Section>

          {/* THE ACCOUNT IT WILL BE CREATED ON, in the connection's own words. A
              connection that cannot launch is also a blocker above — this says
              where things stand, the blocker says what to do. */}
          <Section title="Meta account">
            <s-box padding="small-200" borderWidth="none none base none" borderColor="base">
              <s-stack gap="small-100">
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-badge tone={connection.usable ? "success" : "critical"}>
                    {connection.usable ? "Connected" : "Needs attention"}
                  </s-badge>
                  <s-text type="strong">{connection.headline}</s-text>
                </s-stack>
                <s-text color="subdued">{connection.detail}</s-text>
              </s-stack>
            </s-box>
            <Row label="Ad account" value={connection.accountName ?? "Not named"} missing={!connection.accountName} />
            <Row label="Facebook Page" value={connection.pageSelected ? "Selected" : "Not selected"} missing={!connection.pageSelected} />
            <Row label="Currency" value={connection.currencyCode ?? "Not known yet"} missing={!connection.currencyCode} />
          </Section>
        </s-stack>

        <s-text color="subdued">
          AutoAds AI&rsquo;s review and Meta&rsquo;s validation both check the request before anything
          is created. Meta reviews the ad itself after it is submitted.
        </s-text>

        {/* WHY LAUNCH IS OFF, IN VIEW. A reason only in hover text does not exist
            on a phone or for a keyboard user, so it is printed. */}
        {!done && !readiness.canLaunch && readiness.disabledReason ? (
          <s-text color="subdued">{readiness.disabledReason}</s-text>
        ) : null}
      </s-stack>

      {done ? (
        <s-button slot="secondary-actions" commandFor={modalId} command="--hide">
          Close
        </s-button>
      ) : (
        <>
          {/* Withheld mid-flight: the request is already gone. */}
          <s-button slot="secondary-actions" commandFor={modalId} command="--hide" disabled={launching}>
            Cancel
          </s-button>
          <s-button
            slot="secondary-actions"
            onClick={onValidate}
            loading={checking}
            disabled={launching || review.blockers.some((finding) => finding.area !== "meta" && !finding.fromMeta)}
          >
            {checking ? "Asking Meta…" : "Validate with Meta"}
          </s-button>
          <s-button
            slot="primary-action"
            variant="primary"
            icon="rocket"
            onClick={onLaunch}
            disabled={!readiness.canLaunch || launching}
            loading={launching}
          >
            {launching ? "Submitting…" : "Launch campaign"}
          </s-button>
        </>
      )}
    </s-modal>
  );
}

function FindingList({
  title,
  severity,
  findings,
  metaPipelineId,
  onNavigate,
}: {
  title: string;
  severity: "block" | "warn";
  findings: LaunchFinding[];
  metaPipelineId: string;
  onNavigate: () => void;
}) {
  return (
    <s-stack gap="small-200">
      <s-heading>{title}</s-heading>
      {findings.map((finding, index) => {
        const fix = launchFixTarget(finding.area, "", metaPipelineId);
        return (
          <s-box
            key={`${finding.area}:${index}`}
            border={severity === "block" ? "base strong" : "base"}
            borderRadius="base"
            padding="small-200"
          >
            <s-stack gap="small-100">
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-badge tone={severity === "block" ? "critical" : "warning"}>
                  {severity === "block" ? "Blocking" : "Warning"}
                </s-badge>
                <s-text color="subdued">{AREA_LABEL[finding.area]}</s-text>
              </s-stack>
              <s-text type="strong">{finding.title}</s-text>
              <s-paragraph>{finding.detail}</s-paragraph>
              {/* WHY IT BLOCKS — from the rule that found it, so a merchant knows
                  this is not arbitrary. */}
              {finding.why ? <s-text color="subdued">{finding.why}</s-text> : null}
              {/* Closing matters: the dialog must not stay open over the screen the
                  merchant is sent to. */}
              {fix ? (
                <s-box>
                  <s-button href={fix.href} onClick={onNavigate}>
                    {fix.label}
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

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <s-box border="base" borderRadius="base" overflow="hidden">
      <s-box padding="small-200" background="subdued" borderWidth="none none base none" borderColor="base">
        <s-text type="strong" color="subdued">
          {title}
        </s-text>
      </s-box>
      <s-stack gap="none">{children}</s-stack>
    </s-box>
  );
}

function Row({
  label,
  value,
  note,
  missing,
}: {
  label: string;
  value: string;
  note?: string;
  missing?: boolean;
}) {
  return (
    <s-box padding="small-200" borderWidth="none none base none" borderColor="base">
      <s-grid gridTemplateColumns="minmax(0, 10rem) minmax(0, 1fr)" gap="base">
        <s-text color="subdued">{label}</s-text>
        <s-stack gap="none">
          {missing ? <s-text color="subdued">{value}</s-text> : <s-text type="strong">{value}</s-text>}
          {note ? <s-text color="subdued">{note}</s-text> : null}
        </s-stack>
      </s-grid>
    </s-box>
  );
}
