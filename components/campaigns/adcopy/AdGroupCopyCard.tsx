"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  MAX_DESCRIPTIONS,
  MAX_DESCRIPTION_CHARS,
  MAX_HEADLINES,
  MAX_HEADLINE_CHARS,
  MIN_DESCRIPTIONS,
  MIN_HEADLINES,
} from "@/lib/copy/rsa";
import type { PolicyStatus } from "@/lib/domain/vocabulary";
import type { ReviewFreshness } from "@/lib/copy/copy-fingerprint";
import { AssetGroup } from "../GoogleBuildWorkspace";
import { AdPreview } from "../AdPreview";
import { GenerationProgress, useElapsedSeconds } from "../GenerationProgress";
import { POLICY_STATUS_VIEW } from "../PolicyReviewPanel";
import { useUnsavedChangesWarning } from "@/components/polaris/useUnsavedChangesWarning";
import { useToast } from "@/components/polaris/useToast";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Rebuilt in Polaris (Phase 7) from ../adpilot-saas/components/campaigns/adcopy/AdGroupCopyCard.tsx.
// State, handlers, the render-time server-copy adoption and every sentence are the SaaS's.
// Changed only where the conversion forces it:
//   · no `workspaceId` prop (S3): `base` is /api/pipelines/{pipelineId}/ad-groups/{id}/copy;
//   · markup is Polaris. The header toggle (a raw <button>) is an `s-clickable`; the
//     "stacked on a phone, side by side from `sm`" layout is an `s-grid` with a container
//     query inside an `s-query-container`. Card → s-box, Alert → s-banner, keyword pills →
//     s-badge, icons → s-icon, the sticky preview column → a plain grid column (Polaris has
//     no sticky positioning);
//   · freshness tones are Polaris badge tones (SaaS `outline` → `neutral`).
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// ONE AD GROUP'S AD, AS A CARD.
//
// Everything on it addresses ONE `adGroupId`: the generate call, the save, the
// preview and the verdict badge. There is no campaign-level copy anywhere in
// this component and no fallback to one — a group with nothing written says so.
//
// ── IT REUSES THE CAMPAIGN EDITOR RATHER THAN RESTATING IT ──
//
// `AssetGroup` is the same component the campaign-level `CopyPanel` uses, with
// the same character counters, the same over-limit colouring and the same
// per-group regenerate affordance. A second editor would be a second place for
// the 30/90 limits and the "dropped, not truncated" behaviour to drift.
//
// ── ONE CARD OPEN AT A TIME ──
//
// Fifteen headlines and four descriptions is a tall editor; five of them
// expanded is a page nobody can navigate. The container owns which is open, so
// a card cannot decide to open itself while another is mid-edit.
// ─────────────────────────────────────────────────────────────────────────────

const FRESHNESS: Record<ReviewFreshness, { label: string; tone: "neutral" | "warning" | "success" }> = {
  unreviewed: { label: "Not reviewed", tone: "neutral" },
  stale: { label: "Review out of date", tone: "warning" },
  current: { label: "Reviewed", tone: "success" },
};

export interface AdGroupCopyCardProps {
  pipelineId: string;
  adGroupId: string;
  name: string;
  /** This group's own keywords, from the shared grouping rule. */
  keywords: string[];
  /** This group's own landing page. Null falls back to the campaign's. */
  finalUrl: string | null;
  initialHeadlines: string[];
  initialDescriptions: string[];
  /** Problems the server found in the SAVED copy. */
  serverProblems: string[];
  policyStatus: PolicyStatus;
  reviewFreshness: ReviewFreshness;
  /** The workspace's own site, for the preview's display URL. */
  websiteUrl: string | null;
  /** The campaign's landing page, used when this group has none of its own. */
  campaignLandingPage: string | null;
  /** A launched build's copy is what was sent; edit it in Google Ads. */
  locked: boolean;
  open: boolean;
  onToggle: () => void;
}

export function AdGroupCopyCard({
  pipelineId,
  adGroupId,
  name,
  keywords,
  finalUrl,
  initialHeadlines,
  initialDescriptions,
  serverProblems,
  policyStatus,
  reviewFreshness,
  websiteUrl,
  campaignLandingPage,
  locked,
  open,
  onToggle,
}: AdGroupCopyCardProps) {
  const router = useRouter();
  const [headlines, setHeadlines] = useState<string[]>(
    initialHeadlines.length > 0 ? initialHeadlines : ["", "", ""],
  );
  const [descriptions, setDescriptions] = useState<string[]>(
    initialDescriptions.length > 0 ? initialDescriptions : ["", ""],
  );
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>(serverProblems);
  const [generating, setGenerating] = useState(false);
  const [generated, setGenerated] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);
  const [genDetails, setGenDetails] = useState<string[]>([]);
  const [blockers, setBlockers] = useState<{ fix: string; message: string }[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const [dirty, setDirty] = useState(false);
  useUnsavedChangesWarning(dirty);
  const toast = useToast();
  const [scope, setScope] = useState<"all" | "headlines" | "descriptions">("all");

  /**
   * ADOPT FRESH SERVER COPY WHEN THERE IS NOTHING UNSAVED TO LOSE.
   *
   * The page is a server component and several things on it call
   * `router.refresh()` — this card's own save, a sibling card's save, the
   * policy review. Without this the editor keeps whatever it held at mount and
   * the merchant edits a headline that is no longer the saved one.
   *
   * Done DURING RENDER, which is React's own pattern for "reset state when a
   * prop changes"; an effect would render the stale copy first and the repo's
   * lint rule against synchronous setState in an effect points at exactly that.
   * Gated on `dirty`, because discarding a half-typed headline is worse.
   */
  const serverKey = `${initialHeadlines.join("\u0000")}\u0001${initialDescriptions.join("\u0000")}`;
  const [seenServerKey, setSeenServerKey] = useState(serverKey);
  if (serverKey !== seenServerKey) {
    setSeenServerKey(serverKey);
    if (!dirty) {
      setHeadlines(initialHeadlines.length > 0 ? initialHeadlines : ["", "", ""]);
      setDescriptions(initialDescriptions.length > 0 ? initialDescriptions : ["", ""]);
      setProblems(serverProblems);
    }
  }

  const [elapsed, resetElapsed] = useElapsedSeconds(generating);

  const base = `/api/pipelines/${pipelineId}/ad-groups/${adGroupId}/copy`;
  const filledHeadlines = headlines.filter((value) => value.trim().length > 0).length;
  const filledDescriptions = descriptions.filter((value) => value.trim().length > 0).length;
  const hasCopy = initialHeadlines.length > 0 && initialDescriptions.length > 0;

  async function generate(field?: "headlines" | "descriptions") {
    if (generating) return;
    resetElapsed();
    setScope(field ?? "all");
    setGenerating(true);
    setGenError(null);
    setGenDetails([]);
    setBlockers([]);
    setNotes([]);
    setSaved(false);
    setGenerated(false);

    const res = await fetch(`${base}/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(field ? { field } : {}),
    });
    const body = (await res.json().catch(() => null)) as
      | {
          error?: string;
          details?: string[];
          warnings?: string[];
          blockers?: { fix: string; message: string }[];
          copy?: { headlines?: string[]; descriptions?: string[] };
        }
      | null;

    setGenerating(false);

    if (!res.ok) {
      setGenError(body?.error ?? "No ad copy was written for this ad group.");
      setGenDetails(body?.details ?? []);
      setBlockers(body?.blockers ?? []);
      // THE COPY ON SCREEN IS UNTOUCHED. The route writes nothing unless the run
      // produced a complete, checked set.
      return;
    }

    const savedHeadlines = body?.copy?.headlines;
    const savedDescriptions = body?.copy?.descriptions;
    if (!Array.isArray(savedHeadlines) || !Array.isArray(savedDescriptions)) {
      setGenError(
        "The generated copy came back in a shape this app could not read, so nothing on screen " +
          "was changed. Your saved ad copy is unaffected.",
      );
      return;
    }

    setHeadlines(savedHeadlines);
    setDescriptions(savedDescriptions);
    setDirty(false);
    setGenerated(true);
    setProblems([]);
    setNotes(body?.warnings ?? []);
    router.refresh();
  }

  async function save() {
    setSaving(true);
    setError(null);
    setProblems([]);
    setSaved(false);

    const res = await fetch(base, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        headlines: headlines.map((value) => value.trim()).filter((value) => value.length > 0),
        descriptions: descriptions.map((value) => value.trim()).filter((value) => value.length > 0),
      }),
    });
    const body = (await res.json().catch(() => null)) as
      | { error?: string; problems?: string[] }
      | null;

    setSaving(false);

    if (!res.ok) {
      setError(body?.error ?? "Could not save this ad group's copy.");
      setProblems(body?.problems ?? []);
      return;
    }

    setSaved(true);
    toast.notify({ id: `save:${adGroupId}`, tone: "success", title: `Saved ad copy for ${name}` });
    setDirty(false);
    router.refresh();
  }

  const freshness = FRESHNESS[reviewFreshness];
  const verdict = POLICY_STATUS_VIEW[policyStatus] ?? POLICY_STATUS_VIEW.unknown;

  return (
    <s-box border="base" borderRadius="base" background={hasCopy ? "base" : "subdued"}>
      {/* THE HEADER IS THE TOGGLE. An s-clickable rather than a plain box, so it
          is reachable from a keyboard and announced as what it is. */}
      {/* STACKED ON A PHONE, SIDE BY SIDE WHEN THERE IS ROOM.
          Side by side at 390px, the two status badges took nearly the whole
          row, squeezing the title block to a few pixels — the group name
          disappeared and "4 keywords · 15 headlines" wrapped one word per
          line. The badges only sit beside the name once there is room. */}
      <s-clickable onClick={onToggle} padding="base" accessibilityLabel={`${open ? "Collapse" : "Expand"} ${name}`}>
        <s-query-container>
          <s-grid gridTemplateColumns="@container (inline-size > 560px) 1fr auto, 1fr" gap="small-200" alignItems="start">
            <s-stack direction="inline" gap="small-200" alignItems="start">
              <s-icon type="text" tone="neutral" />
              <s-stack gap="none">
                <s-text type="strong">{name}</s-text>
                <s-text color="subdued">
                  {`${keywords.length} keyword${keywords.length === 1 ? "" : "s"}${
                    hasCopy
                      ? ` · ${initialHeadlines.length} headlines · ${initialDescriptions.length} descriptions`
                      : " · no ad copy yet"
                  }`}
                </s-text>
              </s-stack>
            </s-stack>
            <s-stack direction="inline" gap="small-200" alignItems="center">
              {hasCopy ? (
                <>
                  <s-badge tone={freshness.tone}>{freshness.label}</s-badge>
                  {/* THE VERDICT ITSELF, only while it still describes this copy.
                      Showing "no problems found" beside "out of date" would be the
                      screen asserting something about text that has since changed. */}
                  {reviewFreshness === "current" ? (
                    <s-badge tone={verdict.tone}>{verdict.label}</s-badge>
                  ) : null}
                </>
              ) : (
                <s-badge tone="neutral">Needs copy</s-badge>
              )}
              <s-icon type={open ? "chevron-up" : "chevron-down"} />
            </s-stack>
          </s-grid>
        </s-query-container>
      </s-clickable>

      {open ? (
        <>
          <s-divider />
          <s-box padding="base">
            <s-stack gap="large">
              {locked ? (
                <s-banner tone="info">
                  <s-paragraph>
                    This build has launched. The copy below is what was sent for this ad group; edit
                    the ad in Google Ads directly.
                  </s-paragraph>
                </s-banner>
              ) : null}

              {/* WHAT THIS AD HAS TO ANSWER. The searches this group will match,
                  which is the whole reason it has an ad of its own. */}
              <s-stack gap="small-200">
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-icon type="key" />
                  <s-text type="strong">What this ad group matches</s-text>
                </s-stack>
                {keywords.length > 0 ? (
                  <s-stack direction="inline" gap="small-200">
                    {keywords.map((keyword) => (
                      <s-badge key={keyword} tone="neutral">
                        {keyword}
                      </s-badge>
                    ))}
                  </s-stack>
                ) : (
                  <s-text color="subdued">
                    No keywords are assigned to this ad group yet, so it could not show an ad.
                  </s-text>
                )}
                <s-text color="subdued">
                  {"Ad opens: "}
                  <s-text type="strong">{finalUrl ?? campaignLandingPage ?? "this business's site"}</s-text>{" "}
                  {finalUrl
                    ? "— this ad group's own landing page."
                    : "— the campaign's landing page, because this ad group has none of its own."}
                </s-text>
              </s-stack>

              {blockers.length > 0 ? (
                <s-banner tone="warning" heading="This ad group is not ready for ad copy yet">
                  <s-unordered-list>
                    {blockers.map((blocker) => (
                      <s-list-item key={blocker.fix}>{blocker.message}</s-list-item>
                    ))}
                  </s-unordered-list>
                  <AskAssistantButton />
                </s-banner>
              ) : null}

              {generating ? (
                <GenerationProgress
                  title={
                    scope === "headlines"
                      ? `Writing headlines for "${name}"…`
                      : scope === "descriptions"
                        ? `Writing descriptions for "${name}"…`
                        : `Writing this ad group's ad copy…`
                  }
                  elapsed={elapsed}
                  steps={[
                    "Preparing — reading your website, this ad group's keywords and its landing page",
                    ...(scope === "descriptions" ? [] : ["Generating headlines in batches"]),
                    ...(scope === "headlines" ? [] : ["Generating descriptions"]),
                    "Reviewing every claim against your own site",
                    "Saving this ad group's copy",
                  ]}
                  footnote="Lines already used by another ad group in this campaign are dropped, so this ad says something of its own. Nothing is saved unless the whole set comes back complete."
                />
              ) : null}

              {generated ? (
                <s-banner tone="success" heading="Ad copy generated and saved for this ad group">
                  <s-paragraph>
                    Every claim was checked against your own website as it was written. It has NOT been
                    through the policy review yet — run that below once every ad group is written.
                  </s-paragraph>
                </s-banner>
              ) : null}

              {genError ? (
                <s-banner tone="critical" heading={genError}>
                  {genDetails.length > 0 ? (
                    <s-unordered-list>
                      {genDetails.map((detail, i) => (
                        <s-list-item key={i}>{detail}</s-list-item>
                      ))}
                    </s-unordered-list>
                  ) : null}
                  <AskAssistantButton />
                </s-banner>
              ) : null}

              {notes.length > 0 ? (
                <s-banner tone="info" heading="Worth knowing about this copy">
                  {notes.some((note) => note.includes("you had edited were kept")) ? (
                    <s-paragraph>
                      Lines you wrote yourself are kept when the whole set is regenerated. To replace
                      them with new AI lines, use the Regenerate button beside Headlines or
                      Descriptions.
                    </s-paragraph>
                  ) : null}
                  <s-unordered-list>
                    {notes.map((note, i) => (
                      <s-list-item key={i}>{note}</s-list-item>
                    ))}
                  </s-unordered-list>
                </s-banner>
              ) : null}

              {error ? (
                <s-banner tone="critical" heading={error}>
                  {problems.length > 0 ? (
                    <s-unordered-list>
                      {problems.map((problem, i) => (
                        <s-list-item key={i}>{problem}</s-list-item>
                      ))}
                    </s-unordered-list>
                  ) : null}
                  <AskAssistantButton />
                </s-banner>
              ) : problems.length > 0 ? (
                <s-banner tone="warning" heading="This copy is not sendable yet">
                  <s-unordered-list>
                    {problems.map((problem, i) => (
                      <s-list-item key={i}>{problem}</s-list-item>
                    ))}
                  </s-unordered-list>
                  <AskAssistantButton />
                </s-banner>
              ) : null}

              {saved ? (
                <s-banner tone="success" heading="Saved">
                  <s-paragraph>
                    Checked against Google&rsquo;s asset rules — counts, character limits, duplicates
                    and banned characters. That is a LOCAL check; Google validates at launch, and the
                    policy review below is separate.
                  </s-paragraph>
                </s-banner>
              ) : null}

              {/* EDITOR LEFT, THIS GROUP'S OWN PREVIEW RIGHT (stacked when narrow). */}
              <s-query-container>
                <s-grid gridTemplateColumns="@container (inline-size > 760px) minmax(0, 1fr) 300px, 1fr" gap="large">
                  <s-stack gap="large">
                    <AssetGroup
                      label="Headlines"
                      values={headlines}
                      setValues={(next) => {
                        setDirty(true);
                        setHeadlines(next);
                      }}
                      max={MAX_HEADLINES}
                      min={MIN_HEADLINES}
                      maxChars={MAX_HEADLINE_CHARS}
                      locked={locked}
                      multiline={false}
                      busy={generating}
                      regenerating={generating && scope === "headlines"}
                      onRegenerate={
                        filledHeadlines > 0 && hasCopy ? () => void generate("headlines") : undefined
                      }
                      hint={`Google shows three of these at a time and picks which, so each one has to make sense on its own and next to any other. ${MAX_HEADLINE_CHARS} characters is the hard limit — aim for 20-26.`}
                    />

                    <AssetGroup
                      label="Descriptions"
                      values={descriptions}
                      setValues={(next) => {
                        setDirty(true);
                        setDescriptions(next);
                      }}
                      max={MAX_DESCRIPTIONS}
                      min={MIN_DESCRIPTIONS}
                      maxChars={MAX_DESCRIPTION_CHARS}
                      locked={locked}
                      multiline
                      busy={generating}
                      regenerating={generating && scope === "descriptions"}
                      onRegenerate={
                        filledDescriptions > 0 && hasCopy
                          ? () => void generate("descriptions")
                          : undefined
                      }
                      hint={`Google shows two of these beneath the headlines. ${MAX_DESCRIPTION_CHARS} characters is the hard limit — one sentence, or two very short ones.`}
                    />
                  </s-stack>

                  <s-box>
                    {/* THIS AD GROUP'S OWN AD, never the campaign's. */}
                    <AdPreview
                      headlines={headlines}
                      descriptions={descriptions}
                      websiteUrl={websiteUrl}
                      landingPageUrl={finalUrl ?? campaignLandingPage}
                    />
                  </s-box>
                </s-grid>
              </s-query-container>
            </s-stack>
          </s-box>

          {!locked ? (
            <>
              <s-divider />
              <s-box padding="base">
                <s-stack gap="small-200">
                  <s-stack direction="inline" gap="small-200" alignItems="center">
                    <s-button variant="primary" onClick={() => void save()} loading={saving}>
                      {saving ? "Saving…" : "Save this ad group"}
                    </s-button>
                    <s-button
                      variant="secondary"
                      icon="magic"
                      loading={generating && scope === "all"}
                      disabled={generating}
                      onClick={() => void generate()}
                    >
                      {generating && scope === "all" ? "Writing…" : hasCopy ? "Regenerate with AI" : "Generate with AI"}
                    </s-button>
                  </s-stack>
                  <s-text color="subdued">
                    This ad group&rsquo;s copy is its own. Saving or regenerating it changes nothing in
                    any other ad group.
                  </s-text>
                </s-stack>
              </s-box>
            </>
          ) : null}
        </>
      ) : null}
    </s-box>
  );
}
