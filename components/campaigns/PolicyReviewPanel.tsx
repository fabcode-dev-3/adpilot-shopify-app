"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { LocalTime } from "@/components/polaris/LocalTime";
import { IssueFixControl, type IssueFixTarget } from "./IssueFixControl";
import { fixedLineOf, fixProgress, statusAfterFixes } from "@/lib/copy/apply-fix";
import { isRequiredPerformanceCheck } from "@/lib/copy/policy-checks";
import {
  describeCheck,
  describeIssueAction,
  describeIssueImpact,
  describeIssueTarget,
  retargetSummaryForExtensions,
  ASSET_KIND_VIEW,
  EXTENSION_STATUS_BLURB,
  type IssueTargetKind,
} from "@/lib/copy/policy-language";
import type { PolicyStatus } from "@/lib/domain/vocabulary";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/PolicyReviewPanel.tsx.
// State, handlers, helpers and wording are the SaaS's. Changed only where the conversion
// forces it:
//   · no `workspaceId` prop (S3): the URLs are /api/pipelines/{pipelineId}/copy/... and the
//     workspace comes from the session token;
//   · markup is Polaris (Card → s-section, Badge → s-badge, Alert → s-banner, the flagged
//     lines → bordered s-box, the shield icon → none: s-section has no icon slot);
//   · `POLICY_STATUS_VIEW.tone` is now a POLARIS badge tone (SaaS `outline` → `neutral`,
//     `danger` → `critical`); labels and blurbs are unchanged. Importers render it with
//     `<s-badge tone={view.tone}>`.
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// WHAT THE REVIEW FOUND.
//
// ── `unknown` IS NOT A FAILURE, AND THIS SCREEN SAYS SO ──
//
// Copy that has not been reviewed is not copy that failed review. Rendering an
// unreviewed set with a red badge would send a merchant hunting for a banned
// claim that nobody has looked for.
//
// ── THE REQUIRED/ADVISORY SPLIT IS IMPORTED, NEVER RESTATED ──
//
// `isRequiredPerformanceCheck` is the same predicate the retry loop and the
// status derivation use. The reference kept a hand-maintained copy of that list
// in its card, with a comment explaining it could not import the real one — two
// lists, one of which was wrong.
// ─────────────────────────────────────────────────────────────────────────────

/** A Polaris `s-badge` tone. */
export type PolicyBadgeTone = "neutral" | "info" | "success" | "warning" | "critical" | "caution";

export interface PolicyIssueView {
  field: string;
  index: number;
  text: string;
  reason: string;
  severity: string;
}

export interface PerformanceCheckView {
  check: string;
  passed: boolean;
  note: string;
}

/**
 * How each stored verdict reads on screen.
 *
 * EXPORTED so the group-based panel renders the same words for the same state.
 * Two copies of this map is how one screen comes to call `manual_review`
 * "Needs your judgement" and another "Failed".
 */
export const POLICY_STATUS_VIEW: Record<PolicyStatus, { tone: PolicyBadgeTone; label: string; blurb: string }> = {
  unknown: {
    tone: "neutral",
    label: "Not reviewed",
    blurb:
      "Nothing has looked at this copy yet. That does not mean anything is wrong with it — run the review to have its claims checked against your own site.",
  },
  pending: { tone: "info", label: "Review running", blurb: "A review is in progress on this copy." },
  passed: {
    tone: "success",
    label: "Reviewed — no problems found",
    blurb:
      "AdsPilot found no policy problems and the copy cleared every check that gates a launch. This is " +
      "AdsPilot's review of your claims against your own website — it is not Google's. Google reviews " +
      "the ad after you launch, and can still disapprove it.",
  },
  needs_revision: {
    tone: "warning",
    label: "Needs revision",
    blurb:
      "Nothing here breaks Google's rules. The copy did not clear the quality checks below — it will still launch, but a rewrite would do better.",
  },
  manual_review: {
    tone: "critical",
    label: "Needs your judgement",
    blurb:
      "Something in this copy makes a claim your site does not support, or breaks a Google policy. A person has to decide on it — this is not something a rewrite settles by itself.",
  },
};

export function PolicyReviewPanel({
  pipelineId,
  status,
  summary,
  issues,
  checks,
  qualityRating,
  qualityReasoning,
  attempts,
  checkedAt,
  hasCopy,
  headlines,
  descriptions,
}: {
  pipelineId: string;
  status: PolicyStatus;
  summary: string | null;
  issues: PolicyIssueView[];
  checks: PerformanceCheckView[];
  qualityRating: string | null;
  qualityReasoning: string | null;
  attempts: number;
  checkedAt: string | null;
  hasCopy: boolean;
  /** The saved copy, so a flagged line can be fixed here. Omit to hide the fix buttons. */
  headlines?: string[];
  descriptions?: string[];
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const view = POLICY_STATUS_VIEW[status] ?? POLICY_STATUS_VIEW.unknown;
  // Lines fixed since the review: the badge says so instead of repeating a verdict
  // about wording that is gone — but never claims the new wording passed.
  const afterFixes =
    headlines && descriptions ? statusAfterFixes(status, fixProgress(issues, headlines, descriptions)) : null;

  async function recheck() {
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/pipelines/${pipelineId}/copy/policy-review`, { method: "POST" });
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    setBusy(false);
    if (!res.ok) {
      setError(body?.error ?? "The review could not run.");
      return;
    }
    router.refresh();
  }

  return (
    <s-section heading="Policy and claims review">
      <s-stack gap="base">
        <s-grid gridTemplateColumns="@container (inline-size > 560px) 1fr auto, 1fr" gap="small-200" alignItems="start">
          <s-text color="subdued">
            Every checkable claim in the copy and extensions above is traced back to your own website.
            Anything AdsPilot cannot trace is flagged rather than sent. Google runs its own review after launch.
          </s-text>
          <s-stack direction="inline" gap="small-200" alignItems="center">
            {afterFixes?.tone ? (
              <s-badge tone={afterFixes.tone}>{afterFixes.label}</s-badge>
            ) : (
              <s-badge tone={view.tone}>{view.label}</s-badge>
            )}
            {hasCopy ? (
              <s-button variant="secondary" loading={busy} onClick={() => void recheck()}>
                {busy ? "Reviewing…" : "Recheck"}
              </s-button>
            ) : null}
          </s-stack>
        </s-grid>
        <s-divider />
        {error ? (
          <s-banner tone="critical" heading="The review did not run">
            <s-paragraph>{error}</s-paragraph>
            <AskAssistantButton />
          </s-banner>
        ) : null}
        {afterFixes ? (
          <s-banner tone="info">
            <s-paragraph>{afterFixes.note}</s-paragraph>
          </s-banner>
        ) : null}

        <PolicyVerdict
          status={status}
          summary={summary}
          issues={issues}
          checks={checks}
          qualityRating={qualityRating}
          qualityReasoning={qualityReasoning}
          attempts={attempts}
          checkedAt={checkedAt}
          fix={
            headlines && descriptions
              ? {
                  suggestUrl: `/api/pipelines/${pipelineId}/copy/policy-fix`,
                  applyUrl: `/api/pipelines/${pipelineId}/copy`,
                  headlines,
                  descriptions,
                }
              : undefined
          }
        />
      </s-stack>
    </s-section>
  );
}


/**
 * One verdict, rendered.
 *
 * Split out of the panel so a GROUP-BASED campaign can show the same thing per
 * ad group without a second implementation drifting from this one — the
 * blurbs, the required/advisory split and the set-level `index: -1` case all
 * have to read identically wherever a verdict appears.
 */
export function PolicyVerdict({
  status,
  summary,
  issues,
  checks,
  qualityRating,
  qualityReasoning,
  attempts,
  checkedAt,
  targetKind = "copy",
  issueSlots = null,
  fix,
  gatesLaunch = false,
}: {
  /**
   * True for an ad group's own copy in a group-based campaign: the launch review
   * BLOCKS on `needs_revision` there (`launch-readiness.ts`, gating). The shared
   * blurb says "it will still launch", which is only true for the legacy
   * campaign-level copy, so this swaps in the sentence that matches the gate.
   */
  gatesLaunch?: boolean;
  status: PolicyStatus;
  summary: string | null;
  issues: PolicyIssueView[];
  checks: PerformanceCheckView[];
  qualityRating: string | null;
  qualityReasoning: string | null;
  attempts: number;
  checkedAt: string | null;
  /**
   * What this verdict is about. Defaults to an ad's own copy, so every
   * existing caller is unchanged. The extensions review passes `"extension"`
   * because its stored `field` is a slot in a flattened list rather than a
   * real headline — see `describeIssueTarget`.
   */
  targetKind?: IssueTargetKind;
  /**
   * Which extension each flattened slot came from, by index, from
   * `campaignAssetSlots`. Present ONLY when the stored verdict still
   * describes the current assets — an index against a changed asset set
   * names the wrong extension, so the caller withholds this instead and the
   * finding falls back to its slot number alone.
   */
  issueSlots?: { headlines: string[]; descriptions: string[] } | null;
  /**
   * Where to ask for a fix and where to save an applied one. Only meaningful for
   * an ad's own copy: extensions are edited in their own editor, so no fix
   * control is rendered for them.
   */
  fix?: IssueFixTarget;
}) {
  const view = POLICY_STATUS_VIEW[status] ?? POLICY_STATUS_VIEW.unknown;
  const failedRequired = checks.filter((c) => !c.passed && isRequiredPerformanceCheck(c.check));
  const failedAdvisory = checks.filter((c) => !c.passed && !isRequiredPerformanceCheck(c.check));

  const extension = targetKind === "extension";
  // EXTENSIONS GET THEIR OWN SENTENCES. The shared blurbs are written for an
  // ad that cannot launch until someone acts; an extension never holds a
  // launch, so saying so would be false. Anything without an extension
  // sentence falls back to the shared one.
  const blurb =
    gatesLaunch && status === "needs_revision"
      ? "Nothing here breaks Google's rules, but the copy did not clear the required checks below " +
        "(the ones marked Fix). Every ad group has to clear them before this campaign can launch, so " +
        "edit the copy below, save, and run the review again."
      : ((extension ? EXTENSION_STATUS_BLURB[status] : undefined) ?? view.blurb);
  // The reviewer saw the extensions in its headline/description slots and
  // said so. The finding is right; the noun is not.
  const shownSummary = summary && extension ? retargetSummaryForExtensions(summary) : summary;

  /** The extension a finding points at, when that can be known for certain. */
  const sourceOf = (field: string, index: number) => {
    if (!extension || !issueSlots || index < 0) return null;
    const slots = field === "description" ? issueSlots.descriptions : issueSlots.headlines;
    return ASSET_KIND_VIEW[slots[index] ?? ""] ?? null;
  };

  return (
    <s-stack gap="base">
      <s-paragraph color="subdued">{blurb}</s-paragraph>
      {shownSummary ? <s-paragraph>{shownSummary}</s-paragraph> : null}

      {issues.length > 0 ? (
        <s-stack gap="small-200">
          <s-text type="strong">{extension ? "Flagged extensions" : "Flagged lines"}</s-text>
          {issues.map((issue, i) => {
            // WHICH EXTENSION THIS IS. Null when it cannot be known for
            // certain, in which case the slot number stands alone rather
            // than a guessed asset type being printed beside it.
            const source = sourceOf(issue.field, issue.index);
            // A line edited since it was flagged — typically by an applied
            // fix. Shown as FIXED, not re-reviewed: the suggestion passed
            // AdsPilot's checks before it was offered, and untouched lines keep
            // their own findings.
            const fixedTo =
              fix && !extension ? fixedLineOf(issue, fix.headlines, fix.descriptions) : null;
            if (fixedTo !== null) {
              return (
                <s-box key={i} padding="small-200" border="base" borderRadius="base">
                  <s-stack gap="small-200">
                    <s-stack direction="inline" gap="small-200" alignItems="center">
                      <s-badge tone="success">Fixed</s-badge>
                      <s-text color="subdued">{describeIssueTarget(issue.field, issue.index, targetKind)}</s-text>
                    </s-stack>
                    <s-text type="strong">&ldquo;{fixedTo}&rdquo;</s-text>
                    <s-text color="subdued">
                      Replaced after this review, with wording that passed AdsPilot&rsquo;s checks. Only
                      this line changed; the other lines were not re-reviewed.
                    </s-text>
                  </s-stack>
                </s-box>
              );
            }
            return (
              <s-box key={i} padding="small-200" border="base" borderRadius="base">
                <s-stack gap="small-200">
                  <s-stack direction="inline" gap="small-200" alignItems="center">
                    <s-badge tone={issue.severity === "block" ? "critical" : "warning"}>
                      {describeIssueImpact(issue.severity, targetKind)}
                    </s-badge>
                    <s-text color="subdued">
                      {source ? (
                        <>
                          <s-text type="strong">{source.label}</s-text>
                          {" · "}
                        </>
                      ) : null}
                      {describeIssueTarget(issue.field, issue.index, targetKind)}
                    </s-text>
                  </s-stack>
                  {/* THE FLAGGED TEXT STAYS VISIBLE. A merchant cannot act on
                      "headline 3 is unsupported" without seeing headline 3. */}
                  {issue.text ? <s-text type="strong">“{issue.text}”</s-text> : null}
                  {/* WHAT IS WRONG — the reviewer's own sentence about this
                      line, which is the specific half and cannot be canned. */}
                  <s-text color="subdued">{issue.reason}</s-text>
                  {/* WHAT TO CHANGE — the generic half, which the stored
                      verdict has no field for. */}
                  <s-text>{describeIssueAction(issue.severity, targetKind)}</s-text>
                  {/* STRAIGHT TO THE RIGHT SECTION of the extensions editor
                      already on this page. An anchor, not a new editor. */}
                  {source ? (
                    <s-link href={source.href}>{`${source.action} →`}</s-link>
                  ) : null}
                  {/* A SOLUTION, WITH APPLY / DISCARD. Only for a line of the ad
                      itself: a set-level finding names no line, and extensions
                      have their own editor. */}
                  {fix && !extension && issue.index >= 0 && (issue.field === "headline" || issue.field === "description") ? (
                    <IssueFixControl
                      key={`${issue.field}:${issue.index}:${issue.text}`}
                      target={fix}
                      field={issue.field}
                      index={issue.index}
                    />
                  ) : null}
                </s-stack>
              </s-box>
            );
          })}
        </s-stack>
      ) : null}

      {/* WHY "NEEDS YOUR JUDGEMENT" WITH NOTHING FLAGGED. The status is
          `manual_review` when the groundedness check fails, even though no single
          line is listed (that check is about the set as a whole). Without this,
          the badge blocks the launch while the list below only says "Fix". */}
      {status === "manual_review" && issues.length === 0 && failedRequired.some((c) => c.check === "groundedness") ? (
        <s-banner tone="warning" heading="This is what is holding the launch">
          <s-paragraph>
            No single line is flagged, but the check &ldquo;{describeCheck("groundedness").label}&rdquo; below
            failed: the copy makes a claim your website does not state. Remove that claim or change it
            to something your site really says, save, then run the review again.
          </s-paragraph>
        </s-banner>
      ) : null}

      {checks.length > 0 ? (
        <s-stack gap="small-200">
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-text type="strong">Pre-launch checks</s-text>
            {qualityRating ? <s-badge tone="neutral">{qualityRating}</s-badge> : null}
          </s-stack>
          {qualityReasoning ? (
            <s-text color="subdued">
              {qualityReasoning} This is a read on the text alone — not a prediction of clicks or
              conversions, which depend on targeting, bids and timing.
            </s-text>
          ) : null}
          {[...failedRequired, ...failedAdvisory, ...checks.filter((c) => c.passed)].map((check) => {
            // PLAIN WORDS, NOT THE STORED KEY. `check.check` is
            // `message_match` / `groundedness` / `cta_clarity` — the right
            // names in the prompt and the database, and a category rather
            // than a problem on a screen.
            const language = describeCheck(check.check);
            const required = isRequiredPerformanceCheck(check.check);
            return (
              <s-grid key={check.check} gridTemplateColumns="auto 1fr" gap="small-200" alignItems="start">
                <s-badge tone={check.passed ? "success" : required ? "warning" : "neutral"}>
                  {check.passed ? "Pass" : required ? "Fix" : "Advice"}
                </s-badge>
                <s-stack gap="none">
                  <s-text>
                    <s-text type="strong">{language.label}</s-text> <s-text color="subdued">{check.note}</s-text>
                  </s-text>
                  {/* The next action, on the ones that failed only. A
                      passing check needs no instruction. */}
                  {!check.passed && language.fix ? <s-text>{language.fix}</s-text> : null}
                </s-stack>
              </s-grid>
            );
          })}
        </s-stack>
      ) : null}

      {attempts > 0 ? (
        <s-text color="subdued">
          {attempts} review{attempts === 1 ? "" : "s"} run on this copy
          {checkedAt ? (
            <>
              , last on <LocalTime iso={checkedAt} />
            </>
          ) : null}
          .
        </s-text>
      ) : null}
    </s-stack>
  );
}
