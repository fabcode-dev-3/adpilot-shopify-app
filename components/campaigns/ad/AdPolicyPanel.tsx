"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import {
  fieldEditTarget,
  fieldLabel,
  findingFix,
  findingLanguage,
  severityLabel,
  summariseReview,
  FIELD_ORDER,
  type ReviewStatus,
} from "@/lib/creative/meta-policy-language";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// THE POLICY REVIEW PANEL.
//
// ── IT RUNS NOTHING ON MOUNT ──
//
// One button, one request, inside a click handler. No effect that fires a
// review when a page renders: a review SPENDS, and a merchant opening a screen
// has not asked for anything.
//
// ── IT DECIDES NOTHING EITHER ──
//
// The status, the freshness and every finding come from the server; the four
// reported states, the counts and the wording for each code come from
// `lib/creative/meta-policy-language.ts`, which is pure and tested. This file
// arranges them and adds no judgement of its own — a second implementation
// would disagree with the launch eventually, and the merchant would be reading
// the one that is not the gate.
//
// ── A STALE VERDICT REPORTS `Not checked` ──
//
// The stored findings describe text that is gone, so the copy on screen is
// exactly copy nothing has reviewed. `summariseReview` makes that call once and
// this renders it; the old findings are not listed either, because a list of
// problems with vanished text is a list a merchant cannot act on.
//
// ── NOTHING HERE FIXES ANYTHING ──
//
// Every finding names its field, says what the rule is, and links to the ONE
// Meta screen that owns that field (`fieldEditTarget`) — Review renders no
// editor of its own. There is no automatic repair: repaired copy is copy
// nobody wrote, and on an ad it is copy a merchant would be launching under
// their own name.
//
// ── IT IS NOT META'S REVIEW, AND NEVER SAYS IT IS ──
//
// AutoAds AI checks the wording BEFORE submission; Meta reviews the ad AFTER it.
// Nothing here reports a Meta rejection or a Meta violation, because this
// project has never made a live Meta ad call (V8) and is in no position to.
//
// Rebuilt in Polaris (Phase 8) from ../adpilot-saas/components/campaigns/ad/AdPolicyPanel.tsx.
// State, handlers and copy are the SaaS's; the export and its props are kept (minus
// `workspaceId`, S3) because the Review page mounts it. Changed only where the conversion
// forces it: the route is `/api/meta-pipelines/{id}/ad/policy-review`; Card → s-section with the
// Run review / Re-check button in its header row; Badge → s-badge (outline → neutral, danger →
// critical); Alert → s-banner / ProblemBanner; a finding is an `s-box` (a blocking one gets the
// heavy strong border and background, a warning the plain one; Polaris boxes take no critical tint); the label/value rows are an
// `s-grid`; ButtonLink → `s-button href`.
// ─────────────────────────────────────────────────────────────────────────────

export interface AdReviewView {
  status: string;
  freshness: "unreviewed" | "current" | "stale";
  summary: string | null;
  findings: {
    field: string;
    code: string;
    severity: string;
    phrase: string;
    message: string;
    suggestion: string;
    replacement: string | null;
  }[];
  attempts: number;
  checkedAt: string | null;
  current: boolean;
  label: string;
  detail: string;
  showStatus: boolean;
}

type BadgeTone = "success" | "warning" | "critical" | "neutral";

const STATUS_TONE: Record<ReviewStatus, BadgeTone> = {
  passed: "success",
  warning: "warning",
  needs_attention: "critical",
  not_checked: "neutral",
};

export function AdPolicyPanel({
  metaPipelineId,
  initial,
  launched,
  /** False when there is no saved copy — the route refuses, so say so first. */
  reviewable,
  /** The pipeline's base URL; each finding's Edit links under it. */
  editBase,
}: {
  metaPipelineId: string;
  initial: AdReviewView;
  launched: boolean;
  reviewable: boolean;
  editBase: string;
}) {
  const router = useRouter();

  const [review, setReview] = useState<AdReviewView>(initial);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reviewerError, setReviewerError] = useState<string | null>(null);

  async function run() {
    setRunning(true);
    setError(null);
    setReviewerError(null);
    try {
      const res = await fetch(
        `/api/meta-pipelines/${metaPipelineId}/ad/policy-review`,
        { method: "POST" },
      );
      // `.catch(() => null)` because a crashed route answers with HTML, and a
      // bare `res.json()` would throw here and leave the panel stuck.
      const payload = (await res.json().catch(() => null)) as {
        review?: AdReviewView;
        reviewerError?: string | null;
        error?: string;
      } | null;

      if (!res.ok || !payload?.review) {
        setError(payload?.error ?? "The review could not be run. Nothing has changed.");
        return;
      }
      setReview(payload.review);
      setReviewerError(payload.reviewerError ?? null);
      router.refresh();
    } finally {
      setRunning(false);
    }
  }

  const summary = summariseReview({
    freshness: review.freshness,
    findings: review.findings,
    attempts: review.attempts,
    checkedAt: review.checkedAt,
  });

  // A stale verdict lists nothing — see the header. The summary has already
  // decided that, so this reads its answer rather than re-testing freshness.
  const showFindings = summary.status !== "not_checked" && review.findings.length > 0;

  // ONE CARD PER FINDING, in the order a merchant reads the ad. A field the
  // order does not know sorts last rather than disappearing.
  const rank = (field: string) => {
    const index = FIELD_ORDER.indexOf(field as (typeof FIELD_ORDER)[number]);
    return index === -1 ? FIELD_ORDER.length : index;
  };
  const ordered = [...review.findings].sort((a, b) => rank(a.field) - rank(b.field));

  return (
    <s-section>
      <s-stack gap="base">
        <s-stack direction="inline" gap="base" alignItems="start" justifyContent="space-between">
          <s-stack gap="small-100">
            <s-heading>Policy and quality review</s-heading>
            <s-text color="subdued">
              AutoAds AI checks the wording against its own restrictions and against what it
              actually read on your site, before you submit. It changes nothing — you fix what
              it finds.
            </s-text>
          </s-stack>
          {launched ? null : (
            <s-button
              variant="secondary"
              icon="shield-check-mark"
              onClick={run}
              loading={running}
              disabled={!reviewable}
            >
              {summary.status === "not_checked" ? "Run review" : "Re-check"}
            </s-button>
          )}
        </s-stack>

        {error ? <ProblemBanner tone="critical" message={error} /> : null}

        {!reviewable && !launched ? (
          <s-banner tone="info">
            Save this ad&rsquo;s copy first — a review needs something written to attach to.
          </s-banner>
        ) : null}

        {/* ── THE TOP SUMMARY: one status, the counts behind it, and when it ran ── */}
        <s-box padding="base" border="base" borderRadius="base" background="subdued">
          <s-stack gap="small-200">
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-badge tone={STATUS_TONE[summary.status]}>{summary.label}</s-badge>
              {summary.status === "not_checked" ? null : (
                <>
                  <s-badge tone={summary.blocking > 0 ? "critical" : "neutral"}>
                    {summary.blocking} needing attention
                  </s-badge>
                  <s-badge tone={summary.warnings > 0 ? "warning" : "neutral"}>
                    {summary.warnings} warning{summary.warnings === 1 ? "" : "s"}
                  </s-badge>
                  <s-badge tone="neutral">
                    {summary.clear} of {summary.checked} fields clear
                  </s-badge>
                </>
              )}
            </s-stack>

            <s-paragraph>{summary.headline}</s-paragraph>

            {summary.lastRun ? <s-text color="subdued">{summary.lastRun}</s-text> : null}
          </s-stack>
        </s-box>

        {/* ── THE OUTCOME, stated once and near the top ──
            Ready when nothing blocks; otherwise the blocking count in the
            critical voice, so it cannot be missed below a long list. Both read
            the pure summary and decide nothing themselves. */}
        {summary.readyForPreview ? (
          <s-banner tone="success" heading="Ready for preview">
            <s-paragraph>
              {summary.warnings > 0
                ? `Nothing is blocking this ad. The ${summary.warnings} warning${summary.warnings === 1 ? "" : "s"} below ${summary.warnings === 1 ? "is" : "are"} worth a look, but ${summary.warnings === 1 ? "it does" : "they do"} not hold anything up.`
                : "AutoAds AI found nothing to fix."}{" "}
              This is not an approval from Meta — Meta reviews an ad after it is submitted,
              and AutoAds AI has no way to know that outcome in advance.
            </s-paragraph>
          </s-banner>
        ) : null}

        {summary.blocking > 0 ? (
          <s-banner tone="critical" heading="Not ready for preview">
            <s-paragraph>
              {summary.blocking === 1
                ? "1 finding needs attention before this ad can launch. Warnings do not hold it up."
                : `${summary.blocking} findings need attention before this ad can launch. Warnings do not hold it up.`}
            </s-paragraph>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {/* The reviewer's own sentence, when it ran and had one. Kept beside the
            findings rather than replacing them: it summarises, it does not list. */}
        {summary.status !== "not_checked" && review.summary ? (
          <s-text color="subdued">{review.summary}</s-text>
        ) : null}

        {reviewerError ? (
          <s-banner tone="info" heading="Only the automatic checks ran">
            {reviewerError}
          </s-banner>
        ) : null}

        {/* ── the findings: one card each, each with its own way to fix it ── */}
        {showFindings ? (
          <s-stack gap="small-200">
            {ordered.map((finding, index) => (
              <FindingCard
                key={`${finding.field}-${finding.code}-${index}`}
                field={finding.field}
                finding={finding}
                locked={launched}
                editBase={editBase}
              />
            ))}
          </s-stack>
        ) : null}

        <s-text color="subdued">
          Editing the ad after a review makes the result out of date, and the re-check is
          always something you ask for. AutoAds AI never rewrites your copy.
        </s-text>
      </s-stack>
    </s-section>
  );
}

/**
 * ONE FINDING: how bad, where, what, why, what to change, and where to change it.
 *
 * Severity → Field → Problem → Why → Suggested fix → Edit, in that order and
 * as labelled rows, so a merchant scanning a list reads the left column and
 * stops at the one that matters. The title leads the Problem row rather than
 * sitting as a second heading.
 */
function FindingCard({
  field,
  finding,
  locked,
  editBase,
}: {
  field: string;
  finding: {
    code: string;
    severity: string;
    phrase: string;
    message: string;
    suggestion?: string;
    replacement?: string | null;
  };
  locked: boolean;
  editBase: string;
}) {
  const blocking = finding.severity === "block";
  const language = findingLanguage(finding.code, field);
  // THIS finding's own fix, built from this ad and this store — the per-code
  // rule only for a row written before per-finding fixes existed.
  const fix = findingFix({ ...finding, field });
  const target = fieldEditTarget(editBase, field);

  return (
    <s-box
      padding="small-300"
      borderRadius="base"
      // WARNINGS ARE VISUALLY DISTINCT FROM BLOCKING ONES, which the previous
      // version was not: both drew the same neutral box, so a merchant had to
      // read every badge to find the things that actually held the ad up.
      border={blocking
        ? "large-100 strong"
        : "base"}
      background={blocking ? "strong" : "subdued"}
    >
      <s-stack gap="small-200">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-badge tone={blocking ? "critical" : "warning"}>{severityLabel(finding.severity)}</s-badge>
          <s-text color="subdued">{fieldLabel(field)}</s-text>
        </s-stack>

        <s-grid gridTemplateColumns="6rem 1fr" gap="small-200">
          <s-text type="strong">Problem:</s-text>
          <s-stack gap="small-100">
            <s-text type="strong">{language.title}</s-text>
            <s-paragraph>
              {/* THE PHRASE THAT TRIGGERED IT, quoted, so a merchant can find it
                  in their own text rather than re-reading the field guessing. */}
              {finding.phrase ? (
                <>
                  <s-text type="strong">{`“${finding.phrase}”`}</s-text>{" "}
                </>
              ) : null}
              {finding.message}
            </s-paragraph>
          </s-stack>

          <s-text type="strong">Why:</s-text>
          <s-text color="subdued">{language.why}</s-text>

          <s-text type="strong">Suggested fix:</s-text>
          {fix ? (
            <s-stack gap="small-100">
              <s-text color="subdued">{fix.text}</s-text>
              {/* VERIFIED WORDING, to paste into the ad's own editor. Shown, never
                  applied: the Edit below opens the one place it is typed. */}
              {fix.replacement ? (
                <s-box padding="small-200" border="base" borderRadius="base" background="base">
                  <s-text>{fix.replacement}</s-text>
                </s-box>
              ) : null}
            </s-stack>
          ) : (
            // NO FIX IS INVENTED WHERE THE REVIEW SUPPLIES NONE. The reason is
            // stated instead, so an empty space does not read as an oversight.
            <s-text color="subdued">
              The review recorded no suggested wording for this one — what it found is above.
            </s-text>
          )}
        </s-grid>

        {/* THE EDIT BELONGS TO THIS FINDING, and opens the one screen that owns
            the field — never a second editor here. */}
        {target && !locked ? (
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-button href={target.href} variant="secondary">
              Edit {fieldLabel(field).toLowerCase()}
            </s-button>
            <s-text color="subdued">Opens {target.stepLabel}</s-text>
          </s-stack>
        ) : null}
      </s-stack>
    </s-box>
  );
}
