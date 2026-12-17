"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  charLength,
  MAX_DESCRIPTION_CHARS,
  MAX_HEADLINE_CHARS,
  MIN_DESCRIPTIONS,
  MIN_HEADLINES,
} from "@/lib/copy/rsa";
import { describeIssueAction } from "@/lib/copy/policy-language";
import { useUnsavedChangesWarning } from "@/components/polaris/useUnsavedChangesWarning";
import { useToast } from "@/components/polaris/useToast";
import { LocalTime } from "@/components/polaris/LocalTime";
import { fixProgress, statusAfterFixes } from "@/lib/copy/apply-fix";
import type { PolicyStatus } from "@/lib/domain/vocabulary";
import type { ReviewFreshness } from "@/lib/copy/copy-fingerprint";
import {
  POLICY_STATUS_VIEW,
  PolicyVerdict,
  type PerformanceCheckView,
  type PolicyIssueView,
} from "../PolicyReviewPanel";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/adcopy/
// GroupPolicyReviewPanel.tsx. State, handlers, the fixer and every sentence are the SaaS's.
// Changed only where the conversion forces it:
//   · no `workspaceId` prop (S3): URLs are /api/pipelines/{pipelineId}/...;
//   · markup is Polaris: Card → s-section, the per-group row toggles (raw <button>) →
//     `s-clickable`, the "stacks on a phone" rows → an `s-grid` container query, Alert →
//     s-banner, TextInput → s-text-field (over-limit / flagged lines are shown with the
//     field's `error`, which is how Polaris marks a field instead of a border colour);
//   · freshness tones are Polaris badge tones (SaaS `outline` → `neutral`, `neutral` Alert →
//     `info` banner); Button `loadingLabel` → the label text switches while `loading`.
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// THE REVIEW, FOR A CAMPAIGN WHERE EVERY AD GROUP HAS ITS OWN AD.
//
// One button, one request; the server fans out to one model call per
// launch-ready ad group plus one for the campaign's extensions. This panel
// renders what came back — it decides nothing and invents no rule.
//
// ── IT RENDERS THE SAME WORDS AS THE CAMPAIGN PANEL ──
//
// `POLICY_STATUS_VIEW` and `PolicyVerdict` are imported from it rather than
// restated. A second copy is how one screen comes to call `manual_review`
// "Needs your judgement" and another "Failed" for the same stored value.
//
// ── UNREVIEWED AND STALE ARE DISTINCT, AND NEITHER IS A FAILURE ──
//
// `unreviewed` means nothing has looked; `stale` means something looked at
// copy that has since changed. Both are reported plainly and neither is shown
// as a problem, because the project's rule is that copy nobody has reviewed is
// not copy that failed review — the same rule the readiness screen follows.
//
// ── THE REVIEW IS NEVER AUTOMATIC ──
//
// Nothing in this component runs on mount, on save or after a generation. It
// runs because someone pressed the button.
// ─────────────────────────────────────────────────────────────────────────────

const FRESHNESS: Record<
  ReviewFreshness,
  { label: string; tone: "neutral" | "warning" | "success"; blurb: string | null }
> = {
  unreviewed: {
    label: "Not reviewed",
    tone: "neutral",
    blurb:
      "Nothing has looked at this ad group's copy yet. That does not mean anything is wrong with it.",
  },
  stale: {
    label: "Out of date",
    tone: "warning",
    blurb:
      "This copy was edited after its last review, so the verdict below describes text that is no longer there. Run the review again to have the current version checked.",
  },
  current: { label: "Up to date", tone: "success", blurb: null },
};

export interface GroupVerdictView {
  adGroupId: string;
  name: string;
  hasCopy: boolean;
  /** This group's saved copy, so a flagged line can be fixed here. */
  headlines: string[];
  descriptions: string[];
  status: PolicyStatus;
  freshness: ReviewFreshness;
  summary: string | null;
  issues: PolicyIssueView[];
  checks: PerformanceCheckView[];
  qualityRating: string | null;
  qualityReasoning: string | null;
  attempts: number;
  /** ISO. Rendered through `LocalTime`. */
  checkedAt: string | null;
}

export interface AssetVerdictView {
  status: PolicyStatus;
  freshness: ReviewFreshness;
  summary: string | null;
  issues: PolicyIssueView[];
  checkedAt: string | null;
  approvedCount: number;
  /**
   * Which extension each reviewed slot came from, from `campaignAssetSlots`.
   * Null when the verdict no longer describes the current assets, because
   * then the indices address a different list and naming a kind would be a
   * guess. The page decides that; this only renders what it is handed.
   */
  slots?: { headlines: string[]; descriptions: string[] } | null;
}

/** A row header: the title, then the badges — stacked when narrow, side by side when not. */
const ROW_COLUMNS = "@container (inline-size > 480px) 1fr auto, 1fr";

export function GroupPolicyReviewPanel({
  pipelineId,
  groups,
  assets,
}: {
  pipelineId: string;
  groups: GroupVerdictView[];
  assets: AssetVerdictView | null;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{ reviewed: number; skipped: number; failed: string[] } | null>(
    null,
  );
  const [openId, setOpenId] = useState<string | null>(null);

  const reviewable = groups.filter((group) => group.hasCopy);
  // THE EXTENSIONS ARE A SECOND REVIEW TARGET, the same status the "Run
  // review" button already fans out to — counted here only when there is
  // something approved to review, same gate the server uses (an unapproved
  // extension is never sent, so reviewing it would be a verdict about copy
  // that cannot launch).
  const hasAssetTarget = (assets?.approvedCount ?? 0) > 0;
  const anyToReview = reviewable.length > 0 || hasAssetTarget;

  async function runReview() {
    setBusy(true);
    setError(null);
    setOutcome(null);

    const res = await fetch(`/api/pipelines/${pipelineId}/copy/policy-review`, { method: "POST" });
    const body = (await res.json().catch(() => null)) as
      | { error?: string; reviewed?: unknown[]; skipped?: unknown[]; failed?: string[] }
      | null;

    setBusy(false);

    if (!res.ok) {
      setError(body?.error ?? "The review could not run.");
      return;
    }

    // WHAT RAN, WHAT DID NOT, AND WHAT FAILED — never collapsed into one
    // number. A partial run is a real outcome and has to be distinguishable
    // from a clean one.
    setOutcome({
      reviewed: Array.isArray(body?.reviewed) ? body.reviewed.length : 0,
      skipped: Array.isArray(body?.skipped) ? body.skipped.length : 0,
      failed: Array.isArray(body?.failed) ? body.failed : [],
    });
    router.refresh();
  }

  const reviewedGroupCount = groups.filter((g) => g.hasCopy && g.freshness === "current").length;
  // THE OVERALL COUNT INCLUDES BOTH TARGETS — the ad groups and, when there is
  // something approved to review, the campaign's extensions.
  const assetIsCurrent = hasAssetTarget && assets?.freshness === "current";
  const totalTargets = reviewable.length + (hasAssetTarget ? 1 : 0);
  const reviewedCount = reviewedGroupCount + (assetIsCurrent ? 1 : 0);

  return (
    <s-section heading="Policy and claims review">
      <s-stack gap="base">
        <s-query-container>
          <s-grid gridTemplateColumns="@container (inline-size > 560px) 1fr auto, 1fr" gap="small-200" alignItems="start">
            <s-text color="subdued">
              Every checkable claim in each ad group&rsquo;s copy and in the campaign&rsquo;s extensions
              is traced back to your own website. Anything AutoAds AI cannot trace is flagged rather than
              sent. Google runs its own review after launch.
            </s-text>
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-badge tone={reviewedCount === totalTargets && totalTargets > 0 ? "success" : "neutral"}>
                {`${reviewedCount} of ${totalTargets} up to date`}
              </s-badge>
              {anyToReview ? (
                <s-button variant="secondary" loading={busy} onClick={() => void runReview()}>
                  {busy ? "Reviewing…" : "Run review"}
                </s-button>
              ) : null}
            </s-stack>
          </s-grid>
        </s-query-container>
        <s-divider />

        {error ? (
          <s-banner tone="critical" heading="The review did not run">
            <s-paragraph>{error}</s-paragraph>
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {outcome ? (
          <s-banner tone={outcome.failed.length > 0 ? "warning" : "success"} heading="Review finished">
            <s-paragraph>
              {`${outcome.reviewed} ad group${outcome.reviewed === 1 ? "" : "s"} reviewed`}
              {outcome.skipped > 0
                ? `, ${outcome.skipped} skipped because they have no copy yet`
                : ""}
              {outcome.failed.length > 0
                ? `. ${outcome.failed.length} could not be reviewed (${outcome.failed.join(", ")}) — those keep whatever verdict they already had, and nothing was stored for them.`
                : "."}
            </s-paragraph>
            {outcome.failed.length > 0 ? <AskAssistantButton /> : null}
          </s-banner>
        ) : null}

        {!anyToReview ? (
          <s-paragraph color="subdued">
            There is nothing to review yet. Write at least one ad group&rsquo;s copy above, then
            run the review.
          </s-paragraph>
        ) : null}

        {/* ── one section per ad group ─────────────────────────────────── */}
        {groups.map((group) => {
          const fresh = FRESHNESS[group.freshness];
          const view = POLICY_STATUS_VIEW[group.status] ?? POLICY_STATUS_VIEW.unknown;
          const open = openId === group.adGroupId;
          const afterFixes =
            group.hasCopy && group.freshness !== "unreviewed"
              ? statusAfterFixes(group.status, fixProgress(group.issues, group.headlines, group.descriptions))
              : null;

          return (
            <s-box key={group.adGroupId} border="base" borderRadius="base">
              <s-clickable
                onClick={() => setOpenId(open ? null : group.adGroupId)}
                padding="small-200 base"
                accessibilityLabel={`${open ? "Collapse" : "Expand"} ${group.name}`}
              >
                <s-query-container>
                  <s-grid gridTemplateColumns={ROW_COLUMNS} gap="small-200" alignItems="center">
                    <s-text type="strong">{group.name}</s-text>
                    <s-stack direction="inline" gap="small-200" alignItems="center">
                      {!group.hasCopy ? (
                        <s-badge tone="neutral">No copy</s-badge>
                      ) : (
                        <>
                          <s-badge tone={fresh.tone}>{fresh.label}</s-badge>
                          {group.freshness !== "unreviewed" ? (
                            afterFixes?.tone ? (
                              <s-badge tone={afterFixes.tone}>{afterFixes.label}</s-badge>
                            ) : (
                              <s-badge tone={view.tone}>{view.label}</s-badge>
                            )
                          ) : null}
                        </>
                      )}
                    </s-stack>
                  </s-grid>
                </s-query-container>
              </s-clickable>

              {open ? (
                <>
                  <s-divider />
                  <s-box padding="small-200 base">
                    {!group.hasCopy ? (
                      <s-paragraph color="subdued">
                        This ad group has no copy yet, so there is nothing to review. It is also a
                        launch blocker — every ad group needs its own ad.
                      </s-paragraph>
                    ) : (
                      <s-stack gap="base">
                        {fresh.blurb ? (
                          <s-banner tone={group.freshness === "stale" ? "warning" : "info"}>
                            <s-paragraph>{fresh.blurb}</s-paragraph>
                            {group.freshness === "stale" ? <AskAssistantButton /> : null}
                          </s-banner>
                        ) : null}
                        {afterFixes ? (
                          <s-banner tone="info">
                            <s-paragraph>{afterFixes.note}</s-paragraph>
                          </s-banner>
                        ) : null}
                        {group.freshness === "unreviewed" ? null : (
                          <PolicyVerdict
                            status={group.status}
                            summary={group.summary}
                            issues={group.issues}
                            checks={group.checks}
                            qualityRating={group.qualityRating}
                            qualityReasoning={group.qualityReasoning}
                            attempts={group.attempts}
                            // NULL ON PURPOSE. The date is shown once, below,
                            // through `LocalTime`; passing it here too would
                            // duplicate it. The attempt COUNT is still shown.
                            checkedAt={null}
                            gatesLaunch
                            fix={{
                              suggestUrl: `/api/pipelines/${pipelineId}/ad-groups/${group.adGroupId}/copy/policy-fix`,
                              applyUrl: `/api/pipelines/${pipelineId}/ad-groups/${group.adGroupId}/copy`,
                              headlines: group.headlines,
                              descriptions: group.descriptions,
                            }}
                          />
                        )}
                        {/* FIX IT HERE. The flagged lines are marked in place,
                            and saving goes through the ad copy step's own route
                            — so this is the same edit, made where the problem is
                            reported rather than a page away from it. */}
                        <GroupCopyFixer
                          key={group.adGroupId}
                          pipelineId={pipelineId}
                          adGroupId={group.adGroupId}
                          headlines={group.headlines}
                          descriptions={group.descriptions}
                          issues={group.issues}
                          reviewedAt={group.checkedAt}
                          onSaved={() => router.refresh()}
                        />

                        <s-stack direction="inline" gap="small-200" alignItems="center">
                          <s-button variant="secondary" loading={busy} onClick={() => void runReview()}>
                            {busy ? "Re-checking…" : "Re-check"}
                          </s-button>
                          <s-text color="subdued">Re-checks every ad group and the extensions in one pass.</s-text>
                        </s-stack>

                        {group.checkedAt ? (
                          <s-text color="subdued">
                            Last reviewed <LocalTime iso={group.checkedAt} />.
                          </s-text>
                        ) : null}
                      </s-stack>
                    )}
                  </s-box>
                </>
              ) : null}
            </s-box>
          );
        })}

        {/* ── the campaign's extensions, separately ────────────────────────
            ALWAYS SHOWN, not only once something is approved. Hiding this row
            entirely is how "there is a second review target and its status is
            X" became invisible on a build that had not approved anything yet
            — the same target the header's count and the "Run review" gate
            already account for. */}
        {assets ? (
          <s-box border="base" borderRadius="base">
            <s-clickable
              onClick={() => setOpenId(openId === "__assets" ? null : "__assets")}
              padding="small-200 base"
              accessibilityLabel={`${openId === "__assets" ? "Collapse" : "Expand"} campaign extensions`}
            >
              <s-query-container>
                <s-grid gridTemplateColumns={ROW_COLUMNS} gap="small-200" alignItems="center">
                  <s-text>
                    <s-text type="strong">Campaign extensions</s-text>{" "}
                    <s-text color="subdued">{`${assets.approvedCount} approved`}</s-text>
                  </s-text>
                  <s-stack direction="inline" gap="small-200" alignItems="center">
                    {!hasAssetTarget ? (
                      <s-badge tone="neutral">Nothing approved yet</s-badge>
                    ) : (
                      <>
                        <s-badge tone={FRESHNESS[assets.freshness].tone}>
                          {FRESHNESS[assets.freshness].label}
                        </s-badge>
                        {assets.freshness !== "unreviewed" ? (
                          <s-badge tone={(POLICY_STATUS_VIEW[assets.status] ?? POLICY_STATUS_VIEW.unknown).tone}>
                            {(POLICY_STATUS_VIEW[assets.status] ?? POLICY_STATUS_VIEW.unknown).label}
                          </s-badge>
                        ) : null}
                      </>
                    )}
                  </s-stack>
                </s-grid>
              </s-query-container>
            </s-clickable>

            {openId === "__assets" ? (
              <>
                <s-divider />
                <s-box padding="small-200 base">
                  {!hasAssetTarget ? (
                    <s-paragraph color="subdued">
                      No extension is approved yet, so there is nothing to review — an unapproved
                      sitelink, callout or snippet is never sent. Approve at least one above, then
                      run the review.
                    </s-paragraph>
                  ) : (
                    <s-stack gap="base">
                      <s-paragraph color="subdued">
                        Sitelinks, callouts and structured snippets are campaign-wide, so they are
                        reviewed once — not per ad group. Editing one makes this verdict out of date
                        without touching any ad group&rsquo;s.
                      </s-paragraph>
                      {/* SAID ONCE, AT THE TOP. Extensions are optional, so a
                          problem here never holds the launch. */}
                      <s-paragraph color="subdued">
                        Anything flagged here does <s-text type="strong">not</s-text> stop your
                        campaign launching. Your ads go out either way — a rejected extension just
                        does not appear beside them.
                      </s-paragraph>
                      {FRESHNESS[assets.freshness].blurb ? (
                        <s-banner tone={assets.freshness === "stale" ? "warning" : "info"}>
                          <s-paragraph>{FRESHNESS[assets.freshness].blurb}</s-paragraph>
                          {assets.freshness === "stale" ? <AskAssistantButton /> : null}
                        </s-banner>
                      ) : null}
                      {assets.freshness === "unreviewed" ? null : (
                        <PolicyVerdict
                          status={assets.status}
                          summary={assets.summary}
                          issues={assets.issues}
                          checks={[]}
                          qualityRating={null}
                          qualityReasoning={null}
                          attempts={0}
                          // Same reason as the group verdict above.
                          checkedAt={null}
                          // THESE ARE EXTENSIONS, NOT HEADLINES. The reviewer
                          // only speaks RSA, so `flattenCampaignAssets` packs
                          // sitelinks, callouts and snippets into its headline
                          // and description slots.
                          targetKind="extension"
                          issueSlots={assets.slots ?? null}
                        />
                      )}
                      {assets.checkedAt ? (
                        <s-text color="subdued">
                          Last reviewed <LocalTime iso={assets.checkedAt} />.
                        </s-text>
                      ) : null}
                    </s-stack>
                  )}
                </s-box>
              </>
            ) : null}
          </s-box>
        ) : null}
      </s-stack>
    </s-section>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// FIX THE COPY WHERE THE PROBLEM IS REPORTED.
//
// The review tells a merchant which line is wrong and why; sending them to
// another screen to act on it means holding a flagged line in their head while
// they navigate, find it among fifteen, and edit it there. So the lines are
// editable HERE, and the flagged ones are marked in place.
//
// ── IT WRITES THROUGH THE SAME ROUTE THE AD COPY STEP USES ──
//
// `PUT …/ad-groups/{id}/copy`, with the whole array, exactly as
// `AdGroupCopyCard` sends it. So the same validator refuses the same copy, the
// same edited-index derivation protects the same lines from a later
// regeneration, and saving here makes the stored verdict STALE by the same
// fingerprint rule.
//
// ── EVERY LINE IS SHOWN, NOT ONLY THE FLAGGED ONES ──
//
// A `needs_revision` from a failed check names no line at all, so an editor
// that showed only flagged lines would show nothing for the most common
// blocking case.
// ─────────────────────────────────────────────────────────────────────────────

function GroupCopyFixer({
  pipelineId,
  adGroupId,
  headlines,
  descriptions,
  issues,
  reviewedAt,
  onSaved,
}: {
  pipelineId: string;
  adGroupId: string;
  headlines: string[];
  descriptions: string[];
  issues: PolicyIssueView[];
  /** Identifies the review `issues` came from; a new review numbers the lines afresh. */
  reviewedAt: string | null;
  /** Re-reads the page, so the badges above reflect the new copy. */
  onSaved: () => void;
}) {
  const [draftHeadlines, setDraftHeadlines] = useState<string[]>(headlines);
  const [draftDescriptions, setDraftDescriptions] = useState<string[]>(descriptions);
  // WHICH STORED LINE EACH DRAFT LINE CAME FROM. The review's findings are addressed by
  // the index they had when it ran, so removing a line must not slide a finding onto its
  // neighbour: findings are looked up by this original index instead.
  const [headlineOrigins, setHeadlineOrigins] = useState<number[]>(() => headlines.map((_, i) => i));
  const [descriptionOrigins, setDescriptionOrigins] = useState<number[]>(() =>
    descriptions.map((_, i) => i),
  );
  // A NEW REVIEW NUMBERS THE LINES AFRESH, so the origins restart from the current draft
  // (the text is kept). Done during render, React's reset-on-prop-change pattern.
  const [seenReviewedAt, setSeenReviewedAt] = useState(reviewedAt);
  if (reviewedAt !== seenReviewedAt) {
    setSeenReviewedAt(reviewedAt);
    setHeadlineOrigins(draftHeadlines.map((_, i) => i));
    setDescriptionOrigins(draftDescriptions.map((_, i) => i));
  }
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);

  /** The reviewer's findings, addressed by the line they are about. */
  const flagged = new Map<string, PolicyIssueView[]>();
  for (const issue of issues) {
    if (issue.index < 0) continue;
    const key = `${issue.field}:${issue.index}`;
    const group = flagged.get(key);
    if (group) group.push(issue);
    else flagged.set(key, [issue]);
  }

  const dirty =
    draftHeadlines.length !== headlines.length ||
    draftDescriptions.length !== descriptions.length ||
    draftHeadlines.some((line, i) => line !== headlines[i]) ||
    draftDescriptions.some((line, i) => line !== descriptions[i]);
  useUnsavedChangesWarning(dirty);
  const toast = useToast();

  async function save() {
    setSaving(true);
    setError(null);
    setProblems([]);
    setSaved(false);

    const res = await fetch(`/api/pipelines/${pipelineId}/ad-groups/${adGroupId}/copy`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        headlines: draftHeadlines.map((line) => line.trim()).filter((line) => line.length > 0),
        descriptions: draftDescriptions
          .map((line) => line.trim())
          .filter((line) => line.length > 0),
      }),
    });
    const body = (await res.json().catch(() => null)) as
      | { error?: string; problems?: string[] }
      | null;

    setSaving(false);

    if (!res.ok) {
      // THE SERVER'S OWN REFUSAL, verbatim — it names the line and the limit,
      // and copy a merchant wrote is refused rather than shortened for them.
      setError(body?.error ?? "That copy could not be saved.");
      setProblems(body?.problems ?? []);
      return;
    }

    setSaved(true);
    toast.notify({ id: `save:fix:${adGroupId}`, tone: "success", title: "Copy saved", message: "Run the review again to check the new wording." });
    onSaved();
  }

  return (
    <s-box padding="small-200" border="base" borderRadius="base">
      <s-stack gap="base">
        <s-text type="strong">Edit this ad group&rsquo;s copy</s-text>

        {error ? (
          <s-banner tone="critical" heading="That did not save">
            <s-paragraph>{error}</s-paragraph>
            {problems.length > 0 ? (
              <s-unordered-list>
                {problems.map((problem, i) => (
                  <s-list-item key={i}>{problem}</s-list-item>
                ))}
              </s-unordered-list>
            ) : null}
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {saved && !dirty ? (
          <s-banner tone="success">
            <s-paragraph>
              Saved. The verdict above now describes the copy you replaced, so run the review again to
              have this version checked.
            </s-paragraph>
          </s-banner>
        ) : null}

        <FixerLines
          label="Headlines"
          field="headline"
          lines={draftHeadlines}
          origins={headlineOrigins}
          minLines={MIN_HEADLINES}
          maxChars={MAX_HEADLINE_CHARS}
          flagged={flagged}
          onChange={(index, value) =>
            setDraftHeadlines((lines) => lines.map((line, i) => (i === index ? value : line)))
          }
          onRemove={(index) => {
            setDraftHeadlines((lines) => lines.filter((_, i) => i !== index));
            setHeadlineOrigins((origins) => origins.filter((_, i) => i !== index));
          }}
        />
        <FixerLines
          label="Descriptions"
          field="description"
          lines={draftDescriptions}
          origins={descriptionOrigins}
          minLines={MIN_DESCRIPTIONS}
          maxChars={MAX_DESCRIPTION_CHARS}
          flagged={flagged}
          onChange={(index, value) =>
            setDraftDescriptions((lines) => lines.map((line, i) => (i === index ? value : line)))
          }
          onRemove={(index) => {
            setDraftDescriptions((lines) => lines.filter((_, i) => i !== index));
            setDescriptionOrigins((origins) => origins.filter((_, i) => i !== index));
          }}
        />

        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-button variant="primary" onClick={() => void save()} loading={saving} disabled={!dirty}>
            {saving ? "Saving…" : "Save copy"}
          </s-button>
          {dirty ? (
            <s-text color="subdued">
              Save before re-checking — the review reads what is stored, not what is on screen.
            </s-text>
          ) : null}
        </s-stack>
      </s-stack>
    </s-box>
  );
}

/** One field's lines, with the reviewer's findings attached to the right ones. */
function FixerLines({
  label,
  field,
  lines,
  origins,
  minLines,
  maxChars,
  flagged,
  onChange,
  onRemove,
}: {
  label: string;
  field: string;
  lines: string[];
  /** The stored index each line had when the review ran. */
  origins: number[];
  /** Google's minimum for this field; Remove is disabled at it. */
  minLines: number;
  maxChars: number;
  flagged: Map<string, PolicyIssueView[]>;
  onChange: (index: number, value: string) => void;
  onRemove: (index: number) => void;
}) {
  if (lines.length === 0) return null;
  const canRemove = lines.length > minLines;

  return (
    <s-stack gap="small-200">
      <s-text color="subdued">{label}</s-text>
      {lines.map((line, index) => {
        const found = flagged.get(`${field}:${origins[index] ?? index}`) ?? [];
        const over = charLength(line) > maxChars;
        return (
          <s-stack key={origins[index] ?? index} gap="small-100">
            <s-grid gridTemplateColumns="auto 1fr auto auto" gap="small-200" alignItems="center">
              <s-text color="subdued">{index + 1}</s-text>
              <s-text-field
                label={`${label} ${index + 1}`}
                labelAccessibilityVisibility="exclusive"
                value={line}
                error={over ? `Google allows ${maxChars} characters` : found.length > 0 ? "Flagged by the review" : undefined}
                onInput={(event) => onChange(index, event.currentTarget.value)}
              />
              <s-text tone={over ? "critical" : undefined} color={over ? undefined : "subdued"}>
                {`${charLength(line)}/${maxChars}`}
              </s-text>
              <s-button
                variant="tertiary"
                tone="critical"
                disabled={!canRemove}
                accessibilityLabel={`Remove ${label} ${index + 1}`}
                onClick={() => onRemove(index)}
              >
                Remove
              </s-button>
            </s-grid>
            {found.map((issue, i) => (
              <s-text key={i} color="subdued">
                <s-text type="strong">{issue.reason}</s-text> {describeIssueAction(issue.severity)}
              </s-text>
            ))}
          </s-stack>
        );
      })}
      {!canRemove ? (
        <s-text color="subdued">
          {`Google needs at least ${minLines} ${label.toLowerCase()}, so no more can be removed. Edit them instead.`}
        </s-text>
      ) : null}
    </s-stack>
  );
}
