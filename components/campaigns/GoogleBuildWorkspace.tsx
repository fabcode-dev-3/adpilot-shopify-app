"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { describeLaunchFailure } from "@/lib/google-ads/launch-failure-text";
import {
  MAX_DESCRIPTIONS,
  MAX_DESCRIPTION_CHARS,
  MAX_HEADLINES,
  MAX_HEADLINE_CHARS,
  MIN_DESCRIPTIONS,
  MIN_HEADLINES,
  charLength,
} from "@/lib/copy/rsa";
import {
  APP_AD_MAX_DESCRIPTIONS,
  APP_AD_MAX_HEADLINES,
  APP_AD_MIN_DESCRIPTIONS,
  APP_AD_MIN_HEADLINES,
  APP_DESCRIPTION_MAX_CHARS,
  APP_HEADLINE_MAX_CHARS,
} from "@/lib/google-ads/app-campaign";
import {
  LOCAL_DESCRIPTION_MAX_CHARS,
  LOCAL_HEADLINE_MAX_CHARS,
  LOCAL_LONG_HEADLINE_MAX_CHARS,
  LOCAL_MAX_DESCRIPTIONS,
  LOCAL_MAX_HEADLINES,
  LOCAL_MAX_LONG_HEADLINES,
  LOCAL_MIN_DESCRIPTIONS,
  LOCAL_MIN_HEADLINES,
  LOCAL_MIN_LONG_HEADLINES,
} from "@/lib/google-ads/local-campaign";
import {
  YOUTUBE_DESCRIPTION_MAX_CHARS,
  YOUTUBE_HEADLINE_MAX_CHARS,
  YOUTUBE_LONG_HEADLINE_MAX_CHARS,
  YOUTUBE_MAX_DESCRIPTIONS,
  YOUTUBE_MAX_HEADLINES,
  YOUTUBE_MAX_LONG_HEADLINES,
  YOUTUBE_MIN_DESCRIPTIONS,
  YOUTUBE_MIN_HEADLINES,
  YOUTUBE_MIN_LONG_HEADLINES,
} from "@/lib/google-ads/youtube-campaign";
import { StageBadge } from "./BuildList";
import { AdPreview } from "./AdPreview";
import { GenerationProgress, useElapsedSeconds } from "./GenerationProgress";
import { LaunchControl } from "./LaunchControl";
import { useUnsavedChangesWarning } from "@/components/polaris/useUnsavedChangesWarning";
import { useToast } from "@/components/polaris/useToast";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// Ported from the SaaS `components/campaigns/GoogleBuildWorkspace.tsx` (Phase 7). Same exports
// (`GoogleBuildWorkspace`, `CopyPanel`, `AssetGroup`, `KeywordRow`) and props, minus
// `workspaceId` (S3). Every state, handler, request body and sentence is unchanged.
//
// CHANGED (conversion-forced):
//   · URLs: `/api/pipelines/...` and `/app/...`. "Open Google Ads settings" → `/app/settings#google-ads`.
//     "Read my website" (the crawl blocker) → `/app/settings`, where the store-knowledge panel
//     lives in this app (the SaaS had it on the workspace overview).
//   · Markup: cards → `s-section`, Alert → `s-banner`, inputs → `s-text-field` / `s-text-area`
//     (visually labelled by their row number, with the SaaS aria-label as the field label),
//     the per-row Remove button → a tertiary critical `s-button`.
//   · Phase 9: every warning/critical `s-banner` here (the SaaS's danger/warning Alerts) has
//     "Ask the assistant what this means" (`AskAssistantButton`), as the SaaS's AlertExtras did.
//
// THE GOOGLE BUILD WORKSPACE: keywords → ad copy → review → launch.
//
// ── EVERY REFUSAL IS RENDERED, IN THE SERVER'S OWN WORDS ──
//
// The three endpoints this drives all report what they changed or refused, and
// all of it reaches the screen:
//
//   · PUT keywords answers with `accepted`, `rejected` (each with a reason),
//     `duplicates` and `normalized`. The panel shows all four — "what we
//     changed, reported rather than discovered later" is the route's own rule,
//     and a silent normalisation is how a merchant ends up with keywords they
//     did not write.
//   · PUT copy REFUSES rather than truncating, and returns every problem at
//     once. They are listed together so one pass fixes all of them.
//   · GET launch runs the platform's validate-only pass and returns either a
//     summary of what will be created or every problem blocking it.
//
// ── THE LAUNCH BUTTON IS DELIBERATELY TWO STEPS ──
//
// Checking is separate from launching, and the confirmation restates what a
// launch does: a campaign is created PAUSED on the account. A single-click
// launch on a screen about somebody's ad spend is the wrong default.
// ─────────────────────────────────────────────────────────────────────────────

export interface KeywordRow {
  text: string;
  matchType: string;
  source: string;
}

/** Failure codes that mean "the saved Google login is not accepted" — only a reconnect fixes them. */
const CONNECTION_CODES = new Set(["unauthenticated", "invalid_grant", "insufficient_scope", "permission_denied"]);

export function GoogleBuildWorkspace({
  pipelineId,
  stage,
  launched,
  lastErrorCode,
  lastErrorMessage,
  reconnectedSinceFailure = false,
  ready = true,
}: {
  /** Google was re-authorized after the recorded failure, so that failure may be stale. */
  reconnectedSinceFailure?: boolean;
  pipelineId: string;
  stage: string;
  launched: boolean;
  lastErrorCode: string | null;
  lastErrorMessage?: string | null;
  /**
   * Whether the keywords and ad copy steps are both complete. PRESENTATION
   * ONLY — the launch modal this opens still runs the real readiness check
   * against stored state (and Google's own validate-only pass) regardless of
   * this flag, so a stale or wrong value here can make the button look ready
   * a moment early; it can never let an incomplete build actually launch.
   * Defaults to `true` so a caller that has not computed it renders exactly
   * as before.
   */
  ready?: boolean;
}) {
  return (
    <s-stack gap="base">
      {lastErrorCode && CONNECTION_CODES.has(lastErrorCode) && reconnectedSinceFailure ? (
        <s-banner tone="info" heading="You reconnected Google after the last launch failed">
          <s-paragraph>
            The earlier failure ({lastErrorCode}) was recorded before you re-authenticated, so it may no longer apply.
            Press <s-text type="strong">Check &amp; launch</s-text> and then{" "}
            <s-text type="strong">Try launching again</s-text>. If it fails again, the new reason will replace this
            message.
          </s-paragraph>
        </s-banner>
      ) : lastErrorCode && CONNECTION_CODES.has(lastErrorCode) ? (
        <s-banner tone="critical" heading="The last launch attempt failed — your Google connection needs attention">
          <s-stack gap="small-200">
            <s-paragraph>
              Google did not accept the saved login for this business, so nothing was created and launching again will
              fail the same way until you reconnect. Open Settings, press{" "}
              <s-text type="strong">Re-authenticate</s-text> on the Google Ads card, choose your Ads account if asked,
              then launch again. <s-link href="/app/settings#google-ads">Open Google Ads settings</s-link>
            </s-paragraph>
            <s-text color="subdued">Code: {lastErrorCode}</s-text>
          </s-stack>
          <AskAssistantButton />
        </s-banner>
      ) : lastErrorCode ? (
        (() => {
          const failure = describeLaunchFailure(lastErrorCode);
          return (
            <s-banner
              tone="critical"
              heading={
                failure.stoppedByAdsPilot
                  ? "The last launch was stopped before anything was sent to Google"
                  : "The last launch attempt failed"
              }
            >
              <s-stack gap="small-200">
                <s-paragraph>{lastErrorMessage && !failure.stoppedByAdsPilot ? lastErrorMessage : failure.text}</s-paragraph>
                <s-text color="subdued">Code: {lastErrorCode}</s-text>
              </s-stack>
              <AskAssistantButton />
            </s-banner>
          );
        })()
      ) : null}

      {/* THE KEYWORDS AND AD COPY EDITORS ARE NOT RENDERED HERE ANY MORE.
          Both have their own step route, and having a second full editor on
          this page meant two places to type the same thing with no sign which
          one the launch would read. The review page is now what its name says:
          the build summary, links to the steps, and the validation. Neither
          editor was deleted — `CopyPanel` is exported above and mounted by
          the ad-copy step; the keyword workflow lives on the keywords step and
          is a superset of the panel that used to sit here. */}
      <LaunchPanel pipelineId={pipelineId} stage={stage} launched={launched} ready={ready} />
    </s-stack>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// AD COPY
// ═══════════════════════════════════════════════════════════════════════════

function ProblemList({ items }: { items: string[] }) {
  return (
    <s-unordered-list>
      {items.map((item, i) => (
        <s-list-item key={i}>{item}</s-list-item>
      ))}
    </s-unordered-list>
  );
}

export function CopyPanel({
  pipelineId,
  initialHeadlines,
  initialDescriptions,
  serverProblems,
  sendable,
  locked,
  websiteUrl = null,
  landingPageUrl = null,
  format = "rsa",
  initialLongHeadlines = [],
}: {
  pipelineId: string;
  /**
   * Which ad this copy becomes. "app" is a Google App campaign's app ad: its
   * own limits (2–5 headlines of 30, 1–5 descriptions of 90), no search
   * preview, and no AI writer yet — the generator writes Search ads, and an App
   * ad's lines must never be silently cut down to fit.
   */
  format?: "rsa" | "app" | "local" | "youtube";
  /**
   * Local store visits (Performance Max) only: the long headlines. "local" has
   * its own limits (3–15 headlines of 30, 1–5 long headlines of 90, 2–5
   * descriptions of 90) and no AI writer yet — it refuses a campaign with no
   * keywords, and Performance Max has none.
   */
  initialLongHeadlines?: string[];
  initialHeadlines: string[];
  initialDescriptions: string[];
  serverProblems: string[];
  sendable: boolean;
  locked: boolean;
  /** The workspace's own site, for the preview's display URL. */
  websiteUrl?: string | null;
  /** This campaign's landing page, which is what the ad actually opens. */
  landingPageUrl?: string | null;
}) {
  // Generation state is separate from save state on purpose: a merchant can be
  // told their copy was refused for a reason that has nothing to do with the
  // text in front of them (no crawl, no keywords, a cost ceiling), and that
  // belongs in its own message with its own action rather than in the save error.
  const router = useRouter();
  const [headlines, setHeadlines] = useState<string[]>(
    initialHeadlines.length > 0 ? initialHeadlines : ["", "", ""],
  );
  const [longHeadlines, setLongHeadlines] = useState<string[]>(
    initialLongHeadlines.length > 0 ? initialLongHeadlines : [""],
  );
  const [descriptions, setDescriptions] = useState<string[]>(
    initialDescriptions.length > 0 ? initialDescriptions : ["", ""],
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>(serverProblems);
  const [saved, setSaved] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);
  const [genDetails, setGenDetails] = useState<string[]>([]);
  const [blockers, setBlockers] = useState<{ fix: string; message: string }[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  /** Unsaved local edits. Guards the server-sync below. */
  const [dirty, setDirty] = useState(false);
  useUnsavedChangesWarning(dirty);
  const toast = useToast();
  /** A run finished and the route saved its result. */
  const [generated, setGenerated] = useState(false);
  /** Which half this run is rewriting, so the progress panel can say so. */
  const [scope, setScope] = useState<"all" | "headlines" | "descriptions">("all");

  /**
   * ADOPT FRESH SERVER COPY WHEN THERE IS NOTHING UNSAVED TO LOSE.
   *
   * `useState` reads its initial value ONCE. This page is a server component and
   * several things on it call `router.refresh()` — the policy recheck, every
   * extension edit — so the server re-renders with the current copy while this
   * editor keeps showing whatever it held at mount. The merchant then edits a
   * headline that is no longer the saved one.
   *
   * Done DURING RENDER rather than in an effect, which is React's own pattern
   * for "reset state when a prop changes": an effect would render the stale copy
   * first and replace it a frame later, and the lint rule against synchronous
   * setState in an effect is pointing at exactly that cascade.
   *
   * Gated on `dirty` because the alternative failure is worse: a refresh
   * triggered by an unrelated panel would silently discard a headline someone
   * was halfway through typing.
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

  // The shared clock: a measurement, not a forecast. See `GenerationProgress`.
  const [elapsed, resetElapsed] = useElapsedSeconds(generating);

  async function generate(field?: "headlines" | "descriptions") {
    // A second click while a run is in flight would start a second generation
    // against the same pipeline, and the later one would overwrite the earlier
    // one's copy. Every button is disabled too; this is the guard that holds
    // when the click arrives from a keyboard repeat or a double submit.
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

    const res = await fetch(`/api/pipelines/${pipelineId}/copy/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // Scoped, so regenerating headlines costs a headline's work: the server
      // carries the descriptions through rather than redrafting them.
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
      setGenError(body?.error ?? "No ad copy was written.");
      setGenDetails(body?.details ?? []);
      // A 409 names WHICH prerequisite is missing, so the screen can point at
      // the step that clears it rather than at a sentence.
      setBlockers(body?.blockers ?? []);
      // THE COPY ON SCREEN IS UNTOUCHED. The route writes nothing unless the run
      // produced a complete, checked set, so a refusal leaves both the saved
      // document and this editor exactly as they were.
      return;
    }

    // Only ever the whole saved set. A response without copy is not a partial
    // success to render — it is a response this screen cannot trust, so the
    // existing copy stays.
    const savedHeadlines = body?.copy?.headlines;
    const savedDescriptions = body?.copy?.descriptions;
    if (!Array.isArray(savedHeadlines) || !Array.isArray(savedDescriptions)) {
      setGenError(
        "The generated copy came back in a shape this app could not read, so nothing on screen was " +
          "changed. Your saved ad copy is unaffected.",
      );
      return;
    }

    setHeadlines(savedHeadlines);
    setDescriptions(savedDescriptions);
    // Saved by the route itself, so there is nothing outstanding to save.
    setDirty(false);
    setGenerated(true);
    setProblems([]);
    // Notes are never failures: evidence that was missing, claims that survived,
    // trust signals that went unused. Worth reading, never worth blocking on.
    setNotes(body?.warnings ?? []);
    router.refresh();
  }

  async function save() {
    setSaving(true);
    setError(null);
    setProblems([]);
    setSaved(false);

    const res = await fetch(`/api/pipelines/${pipelineId}/copy`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        headlines: headlines.map((value) => value.trim()).filter((value) => value.length > 0),
        descriptions: descriptions
          .map((value) => value.trim())
          .filter((value) => value.length > 0),
        ...(format === "local" || format === "youtube"
          ? { longHeadlines: longHeadlines.map((value) => value.trim()).filter((value) => value.length > 0) }
          : {}),
      }),
    });

    const body = (await res.json().catch(() => null)) as
      | { error?: string; problems?: string[] }
      | null;

    setSaving(false);

    if (!res.ok) {
      setError(body?.error ?? "Could not save this ad copy.");
      // EVERY PROBLEM AT ONCE — the route returns them together so one pass
      // fixes all of them rather than a resubmit per error.
      setProblems(body?.problems ?? []);
      return;
    }

    setSaved(true);
    toast.notify({ id: "save:copy", tone: "success", title: "Ad copy saved" });
    router.refresh();
  }

  // Only used to word the generate button: "Write with AI" on an empty set,
  // "Regenerate" once there is something to replace. The per-group counts live
  // on the groups themselves.
  const isApp = format === "app";
  const isLocal = format === "local";
  const isYoutube = format === "youtube";
  /** Formats with long headlines. */
  const hasLongHeadlines = isLocal || isYoutube;
  /** Formats with no AI writer and no search preview yet. */
  const plainFormat = isApp || isLocal || isYoutube;
  const longLimits = isYoutube
    ? { min: YOUTUBE_MIN_LONG_HEADLINES, max: YOUTUBE_MAX_LONG_HEADLINES, chars: YOUTUBE_LONG_HEADLINE_MAX_CHARS }
    : { min: LOCAL_MIN_LONG_HEADLINES, max: LOCAL_MAX_LONG_HEADLINES, chars: LOCAL_LONG_HEADLINE_MAX_CHARS };
  const limits = isYoutube
    ? {
        maxHeadlines: YOUTUBE_MAX_HEADLINES,
        minHeadlines: YOUTUBE_MIN_HEADLINES,
        headlineChars: YOUTUBE_HEADLINE_MAX_CHARS,
        maxDescriptions: YOUTUBE_MAX_DESCRIPTIONS,
        minDescriptions: YOUTUBE_MIN_DESCRIPTIONS,
        descriptionChars: YOUTUBE_DESCRIPTION_MAX_CHARS,
      }
    : isLocal
    ? {
        maxHeadlines: LOCAL_MAX_HEADLINES,
        minHeadlines: LOCAL_MIN_HEADLINES,
        headlineChars: LOCAL_HEADLINE_MAX_CHARS,
        maxDescriptions: LOCAL_MAX_DESCRIPTIONS,
        minDescriptions: LOCAL_MIN_DESCRIPTIONS,
        descriptionChars: LOCAL_DESCRIPTION_MAX_CHARS,
      }
    : isApp
    ? {
        maxHeadlines: APP_AD_MAX_HEADLINES,
        minHeadlines: APP_AD_MIN_HEADLINES,
        headlineChars: APP_HEADLINE_MAX_CHARS,
        maxDescriptions: APP_AD_MAX_DESCRIPTIONS,
        minDescriptions: APP_AD_MIN_DESCRIPTIONS,
        descriptionChars: APP_DESCRIPTION_MAX_CHARS,
      }
    : {
        maxHeadlines: MAX_HEADLINES,
        minHeadlines: MIN_HEADLINES,
        headlineChars: MAX_HEADLINE_CHARS,
        maxDescriptions: MAX_DESCRIPTIONS,
        minDescriptions: MIN_DESCRIPTIONS,
        descriptionChars: MAX_DESCRIPTION_CHARS,
      };
  const filledHeadlines = headlines.filter((value) => value.trim().length > 0).length;
  const filledDescriptions = descriptions.filter((value) => value.trim().length > 0).length;

  const title = isYoutube ? "YouTube ad text" : isLocal ? "Performance Max text" : isApp ? "App ad" : "Responsive search ad";
  const description = isYoutube
    ? `Shown with your video on YouTube: ${limits.minHeadlines}–${limits.maxHeadlines} headlines of ${limits.headlineChars} characters, ${longLimits.min}–${longLimits.max} long headlines of ${longLimits.chars}, and ${limits.minDescriptions}–${limits.maxDescriptions} descriptions of ${limits.descriptionChars}. AutoAds AI refuses a line over the limit rather than trimming your words.`
    : isLocal
    ? `Google builds ads for Search, Maps, YouTube and more from these lines and your images: ${limits.minHeadlines}–${limits.maxHeadlines} headlines of ${limits.headlineChars} characters, ${LOCAL_MIN_LONG_HEADLINES}–${LOCAL_MAX_LONG_HEADLINES} long headlines of ${LOCAL_LONG_HEADLINE_MAX_CHARS}, and ${limits.minDescriptions}–${limits.maxDescriptions} descriptions of ${limits.descriptionChars}. AutoAds AI refuses a line over the limit rather than trimming your words.`
    : isApp
    ? `Google builds your app ads from these lines and your app's store listing: ${limits.minHeadlines}–${limits.maxHeadlines} headlines of ${limits.headlineChars} characters and ${limits.minDescriptions}–${limits.maxDescriptions} descriptions of ${limits.descriptionChars}. AutoAds AI refuses a line over the limit rather than trimming your words.`
    : `Google assembles every search from these assets: up to ${MAX_HEADLINES} headlines of ${MAX_HEADLINE_CHARS} characters and ${MAX_DESCRIPTIONS} descriptions of ${MAX_DESCRIPTION_CHARS}. It refuses the whole ad for one asset over the limit, so AutoAds AI refuses it here rather than trimming your words.`;

  const editors = (
    <s-stack gap="large">
      <AssetGroup
        label="Headlines"
        values={headlines}
        setValues={(next) => {
          setDirty(true);
          setHeadlines(next);
        }}
        max={limits.maxHeadlines}
        min={limits.minHeadlines}
        maxChars={limits.headlineChars}
        locked={locked}
        multiline={false}
        busy={generating}
        regenerating={generating && scope === "headlines"}
        onRegenerate={!plainFormat && filledHeadlines > 0 ? () => void generate("headlines") : undefined}
        hint={
          isApp
            ? `Short reasons to install — Google mixes them with your app's name and icon. ${limits.headlineChars} characters is the hard limit.`
            : `Google shows three of these at a time and picks which, so each one has to make sense on its own and next to any other. ${MAX_HEADLINE_CHARS} characters is the hard limit — aim for 20-26 so nothing is close to it.`
        }
      />

      {hasLongHeadlines ? (
        <AssetGroup
          label="Long headlines"
          values={longHeadlines}
          setValues={(next) => {
            setDirty(true);
            setLongHeadlines(next);
          }}
          max={longLimits.max}
          min={longLimits.min}
          maxChars={longLimits.chars}
          locked={locked}
          multiline
          busy={generating}
          regenerating={false}
          hint={`Shown where there is room for one longer line, such as on YouTube. ${longLimits.chars} characters is the hard limit.`}
        />
      ) : null}

      <AssetGroup
        label="Descriptions"
        values={descriptions}
        setValues={(next) => {
          setDirty(true);
          setDescriptions(next);
        }}
        max={limits.maxDescriptions}
        min={limits.minDescriptions}
        maxChars={limits.descriptionChars}
        locked={locked}
        multiline
        busy={generating}
        regenerating={generating && scope === "descriptions"}
        onRegenerate={!plainFormat && filledDescriptions > 0 ? () => void generate("descriptions") : undefined}
        hint={
          isApp
            ? `What the app does for the person. ${limits.descriptionChars} characters is the hard limit.`
            : `Google shows two of these beneath the headlines. ${MAX_DESCRIPTION_CHARS} characters is the hard limit — one sentence, or two very short ones, reads best.`
        }
      />
    </s-stack>
  );

  return (
    <s-section heading={title}>
      <s-stack gap="base">
        <s-paragraph color="subdued">{description}</s-paragraph>
        <s-stack direction="inline" gap="small-200" alignItems="center">
          {/* STATUS, NOT COUNTS. The per-group counts belong on the groups; what
              belongs up here is whether the set as a whole would be accepted.

              "Meets Google's limits" is a LOCAL check — counts, character
              limits, duplicates, banned characters. It deliberately does not
              say Google has seen this; Google validates at launch. */}
          <s-badge tone={problems.length > 0 ? "critical" : sendable ? "success" : "neutral"}>
            {problems.length > 0 ? "Needs fixing" : sendable ? "Meets Google's limits" : "Incomplete"}
          </s-badge>
          {!locked && !plainFormat ? (
            <s-button icon="wand" loading={generating} onClick={() => void generate()}>
              {generating ? "Writing…" : filledHeadlines > 0 ? "Regenerate all" : "Write with AI"}
            </s-button>
          ) : null}
        </s-stack>

        {locked ? (
          <s-banner tone="info">
            <s-paragraph>
              This build has launched. The copy below is what was sent; edit the ad in Google Ads directly.
            </s-paragraph>
          </s-banner>
        ) : null}

        {blockers.length > 0 ? (
          <s-banner tone="warning" heading="This campaign is not ready for ad copy yet">
            <ProblemList items={blockers.map((blocker) => blocker.message)} />
            {blockers.some((b) => b.fix === "enable_keywords") ? (
              <s-button slot="secondary-actions" href={`/app/pipelines/${pipelineId}/keywords`}>
                Review keywords
              </s-button>
            ) : null}
            {blockers.some((b) => b.fix === "crawl_store") ? (
              <s-button slot="secondary-actions" href="/app/settings">
                Read my website
              </s-button>
            ) : null}
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {generating ? (
          <GenerationProgress
            title={
              scope === "headlines"
                ? "Writing your headlines…"
                : scope === "descriptions"
                  ? "Writing your descriptions…"
                  : "Writing your ad copy…"
            }
            elapsed={elapsed}
            // Only the work this run actually performs. A headline
            // regeneration makes no description call at all, so listing one
            // would be describing a step that is not running.
            steps={[
              "Preparing — reading your website, keywords and landing page",
              ...(scope === "descriptions" ? [] : ["Generating headlines in batches"]),
              ...(scope === "headlines" ? [] : ["Generating descriptions"]),
              "Reviewing every claim against your own site",
              "Saving your ad copy",
            ]}
            footnote={
              scope === "all"
                ? "Nothing is saved until the whole set comes back complete, so your current ad copy is safe either way."
                : `Only your ${scope} are being rewritten. The other half is left exactly as it is, and nothing is saved unless the new set comes back complete.`
            }
          />
        ) : null}

        {generated ? (
          <s-banner tone="success" heading="Ad copy generated and saved">
            <s-paragraph>
              Every claim was checked against your own website before it was written, and the set was saved only
              because it came back complete. Review it below — the policy verdict is under the extensions.
            </s-paragraph>
          </s-banner>
        ) : null}

        {genError ? (
          <s-banner tone="critical" heading={genError}>
            {genDetails.length > 0 ? <ProblemList items={genDetails} /> : null}
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {notes.length > 0 ? (
          <s-banner tone="info" heading="Worth knowing about this copy">
            <ProblemList items={notes} />
          </s-banner>
        ) : null}

        {error ? (
          <s-banner tone="critical" heading={error}>
            {problems.length > 0 ? <ProblemList items={problems} /> : null}
            <AskAssistantButton />
          </s-banner>
        ) : problems.length > 0 ? (
          <s-banner tone="warning" heading="This copy is not sendable yet">
            <ProblemList items={problems} />
            <AskAssistantButton />
          </s-banner>
        ) : null}

        {saved ? (
          <s-banner tone="success" heading="Ad copy saved and validated">
            <s-paragraph>
              Validated against Google&rsquo;s asset rules — counts, character limits, duplicates and banned characters
              — by AutoAds AI. That is a LOCAL check: Google itself has not seen this copy yet. Final Google Ads
              validation happens when you launch.
            </s-paragraph>
          </s-banner>
        ) : null}

        {/* EDITOR LEFT, PREVIEW RIGHT. One column on a narrow container, where a
            side-by-side would make both halves too narrow to read. */}
        {plainFormat ? (
          editors
        ) : (
          <s-grid gridTemplateColumns="@container (inline-size > 900px) minmax(0, 1fr) 300px, minmax(0, 1fr)" gap="large">
            {editors}
            <s-box>
              <AdPreview
                headlines={headlines}
                descriptions={descriptions}
                websiteUrl={websiteUrl}
                landingPageUrl={landingPageUrl}
              />
            </s-box>
          </s-grid>
        )}

        {!locked ? (
          <s-stack gap="small-200">
            <s-box>
              <s-button variant="primary" onClick={() => void save()} loading={saving}>
                {saving ? "Saving copy…" : "Save ad copy"}
              </s-button>
            </s-box>
            {/* FOUR DIFFERENT THINGS, NAMED SEPARATELY. Collapsing them is how a
                merchant comes to believe Google has approved copy Google has never
                seen — the screen said "accepted" when only this app had looked. */}
            <s-text color="subdued">
              Saving checks Google&rsquo;s asset rules locally. The policy review below checks your claims against your
              own site. Extensions are sent only once you approve them. Google itself validates nothing until you
              launch.
            </s-text>
          </s-stack>
        ) : null}
      </s-stack>
    </s-section>
  );
}

/** "Headlines" -> "Headline". Used for labels, placeholders and aria text. */
function singular(label: string): string {
  return label.replace(/s$/, "");
}

/**
 * One asset group — the headlines, or the descriptions.
 *
 * ── THE LIMIT IS THE MOST IMPORTANT THING ON THE ROW ──
 *
 * Google refuses the WHOLE ad for one over-long asset, so the character count is
 * not a footnote: it sits on every row, turns amber before it refuses and red
 * when it would, and the group header states the limit in full rather than
 * assuming anyone remembers whether a description is 80 or 90.
 *
 * ── THE COUNT METER IS ABOUT INVENTORY, NOT COMPLETION ──
 *
 * A Responsive Search Ad takes up to 15 headlines and Google chooses 3 per
 * search, so an ad with 8 is a valid ad with less to choose from — not a
 * half-finished one. The meter shows how much of the available space is used and
 * says what the shortfall costs, rather than nagging with a progress bar toward
 * a number this app does not actually require.
 */
export function AssetGroup({
  label,
  values,
  setValues,
  max,
  min,
  maxChars,
  locked,
  multiline,
  hint,
  onRegenerate,
  regenerating,
  busy,
}: {
  label: string;
  values: string[];
  setValues: (next: string[]) => void;
  max: number;
  min: number;
  maxChars: number;
  locked: boolean;
  multiline: boolean;
  hint: string;
  /** Rewrites THIS group only. Absent before anything has been saved. */
  onRegenerate?: () => void;
  regenerating?: boolean;
  busy?: boolean;
}) {
  const filled = values.filter((value) => value.trim().length > 0).length;
  const overLimit = values.filter((value) => charLength(value) > maxChars).length;

  return (
    <s-stack gap="small-300">
      <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="small-300">
        <s-stack direction="inline" alignItems="center" gap="small-200">
          <s-heading>{label}</s-heading>
          <s-badge tone={overLimit > 0 ? "critical" : filled >= min ? "success" : "neutral"}>
            {filled} / {max}
          </s-badge>
          {/* The hard limit, stated once per group and never abbreviated. */}
          <s-badge tone="neutral">{`max ${maxChars} characters each`}</s-badge>
        </s-stack>
        <s-stack direction="inline" alignItems="center" gap="small-100">
          {!locked && onRegenerate ? (
            <s-button
              variant="tertiary"
              icon="wand"
              loading={regenerating}
              disabled={busy && !regenerating}
              onClick={onRegenerate}
            >
              {regenerating ? "Writing…" : `Regenerate ${label.toLowerCase()}`}
            </s-button>
          ) : null}
          {!locked && values.length < max ? (
            <s-button variant="tertiary" icon="plus" disabled={busy} onClick={() => setValues([...values, ""])}>
              Add {label.toLowerCase().replace(/s$/, "")}
            </s-button>
          ) : null}
        </s-stack>
      </s-stack>

      <s-text color="subdued">{hint}</s-text>

      {/* REACHABLE EMPTY STATE. The editor always seeds blank rows (Google needs
          a minimum, so there is never a zero-row list to render), which means the
          real "nothing here yet" moment is rows that exist and are all empty. */}
      {filled === 0 && !locked ? (
        <s-box padding="small-300" border="base" borderRadius="base">
          <s-text color="subdued">
            No {label.toLowerCase()} yet — use <s-text type="strong">Write with AI</s-text> above to draft a full set
            from your own website, or type into the rows below.
          </s-text>
        </s-box>
      ) : null}

      <s-stack gap="small-300">
        {values.map((value, index) => {
          const length = charLength(value);
          const over = length > maxChars;
          const near = !over && length > maxChars * 0.85;
          const fieldLabel = `${singular(label)} ${index + 1}`;
          const onInput = (next: string) => {
            const copy = [...values];
            copy[index] = next;
            setValues(copy);
          };
          return (
            <s-box key={index} padding="small-300" border="base" borderRadius="base">
              <s-stack gap="small-200">
                {/* THE TEXT GETS ITS OWN FULL-WIDTH LINE, separate from the counter and
                    the Remove button, so the one thing the merchant came here to read is
                    the most readable thing on the row. */}
                {multiline ? (
                  <s-text-area
                    label={fieldLabel}
                    value={value}
                    disabled={locked}
                    placeholder={fieldLabel}
                    rows={2}
                    error={over ? `Over Google's ${maxChars}-character limit` : undefined}
                    onInput={(e) => onInput(e.currentTarget.value)}
                  />
                ) : (
                  <s-text-field
                    label={fieldLabel}
                    value={value}
                    disabled={locked}
                    placeholder={fieldLabel}
                    error={over ? `Over Google's ${maxChars}-character limit` : undefined}
                    onInput={(e) => onInput(e.currentTarget.value)}
                  />
                )}

                {/* The meta row: the count on the left, the action on the right,
                    both separate from the text and from each other. */}
                <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="small-300">
                  <s-text
                    fontVariantNumeric="tabular-nums"
                    tone={over ? "critical" : near ? "warning" : undefined}
                    color={over || near ? undefined : "subdued"}
                  >
                    {length} / {maxChars}
                    {over ? " — over Google's limit" : ""}
                  </s-text>
                  {!locked && values.length > min ? (
                    <s-button
                      variant="tertiary"
                      tone="critical"
                      accessibilityLabel={`Remove ${singular(label).toLowerCase()} ${index + 1}`}
                      onClick={() => setValues(values.filter((_, i) => i !== index))}
                    >
                      Remove
                    </s-button>
                  ) : null}
                </s-stack>
              </s-stack>
            </s-box>
          );
        })}
      </s-stack>

      {overLimit > 0 ? (
        <s-text tone="critical" type="strong">
          {overLimit} {overLimit === 1 ? "line is" : "lines are"} over Google&rsquo;s {maxChars}-character limit.
          Google refuses the whole ad for one, so these must be shortened before this copy can be saved.
        </s-text>
      ) : filled < max ? (
        <s-text color="subdued">
          {max - filled} more {max - filled === 1 ? "slot" : "slots"} available. More assets give Google more
          combinations to choose from, but {filled} good {filled === 1 ? "one" : "ones"} beat {max} padded ones.
        </s-text>
      ) : null}
    </s-stack>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// REVIEW & LAUNCH
// ═══════════════════════════════════════════════════════════════════════════

function LaunchPanel({
  pipelineId,
  stage,
  launched,
  ready,
}: {
  pipelineId: string;
  stage: string;
  launched: boolean;
  ready: boolean;
}) {
  // A step this panel does not gate — the launch modal it opens re-reads the
  // real readiness on click, findings and all. This only decides how the
  // ENTRY POINT presents itself: the same "spotlight the next action" the
  // keywords/ad-copy cards above already use, so the whole build reads as
  // one flow rather than three unrelated cards.
  const notReadyYet = !launched && !ready;

  return (
    <s-section heading="Review and launch">
      <s-stack gap="base">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-text color="subdued">
            AutoAds AI shows you the whole campaign before it creates anything, and creates it paused.
          </s-text>
          {notReadyYet ? <s-badge tone="warning">Not ready yet</s-badge> : null}
          <StageBadge platform="google" stage={stage} />
        </s-stack>

        {launched ? (
          <s-banner tone="success" heading="This build has been launched">
            <s-paragraph>
              The campaign exists on the Google Ads account and was created paused. Resume it in Google Ads when you
              are ready for it to spend — AutoAds AI will not do that for you.
            </s-paragraph>
          </s-banner>
        ) : (
          <s-box padding="base" border="base" borderRadius="base" background="subdued">
            <s-stack direction="inline" gap="small-200" alignItems="start">
              <s-icon type="check-circle" tone="success" size="small" />
              <s-paragraph>
                <s-text type="strong">A launch creates the campaign PAUSED.</s-text> Nothing spends until you resume it
                in Google Ads. You will see the budget, the targeting and everything else this will create before you
                confirm.
              </s-paragraph>
            </s-stack>
          </s-box>
        )}

        {launched ? (
          <s-box>
            <s-button href="/app/campaigns">Back to campaigns</s-button>
          </s-box>
        ) : (
          <s-stack direction="inline" gap="small-300" alignItems="center">
            {/* THE SAME CONTROL THE AD COPY PAGE MOUNTS. One launch flow, two
                entry points — see `LaunchControl`. `variant` is its own
                existing prop; toning it down here changes nothing about what
                the click does — the modal it opens still runs the real
                check. */}
            <LaunchControl
              pipelineId={pipelineId}
              stage={stage}
              launched={launched}
              label="Check & launch"
              variant={notReadyYet ? "secondary" : "primary"}
            />
            {notReadyYet ? (
              <s-stack direction="inline" gap="small-100" alignItems="center">
                <s-icon type="alert-triangle" tone="warning" size="small" />
                <s-text tone="warning">Complete the keywords and ad copy steps first.</s-text>
              </s-stack>
            ) : null}
          </s-stack>
        )}
      </s-stack>
    </s-section>
  );
}
