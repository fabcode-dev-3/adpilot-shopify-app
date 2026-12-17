"use client";

import { useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from "react";
import { useUnsavedChangesWarning } from "@/components/polaris/useUnsavedChangesWarning";
import { useRouter } from "next/navigation";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import type { GenerationStatus } from "@/lib/creative/generation-status";
import { CREATIVE_STYLES, CREATIVE_CONCEPTS } from "@/lib/creative/concepts";
// THE SAME IDS THE REVIEW PANEL JUMPS TO. Imported rather than typed out here,
// so a finding's "Edit headline" cannot point at an element that was renamed.
import { FIELD_EDIT_ANCHOR as FIELD_IDS } from "@/lib/creative/meta-policy-language";
import type { AdSubjectProduct } from "./AdSubjectPanel";
import type { AdSubjectKind } from "@/lib/shopify/ad-subject";
import { useToast } from "@/components/polaris/useToast";
import { readTrackedBatch, rememberBatch, forgetBatch } from "@/lib/ui/tracked-batch";
import { AdFormatPanel, type CardCandidate, type ResolvedCardView } from "./AdFormatPanel";
import type { AdCard, MetaAdFormat } from "@/lib/meta-ads/ad-format";
import {
  RECOMMENDED_DESCRIPTION_CHARS,
  RECOMMENDED_HEADLINE_CHARS,
  RECOMMENDED_PRIMARY_TEXT_CHARS,
  charLength,
} from "@/lib/meta-ads/ad-creative";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// THE AD EDITOR — the words, the image, and what Meta will be sent.
//
// ── IT DECIDES NOTHING ──
//
// Every problem and every warning comes from the server, from `validateAd`,
// re-fetched after each save. This component does not re-check a length, does
// not decide whether an image fits the ad set's placements and does not decide
// whether the ad is sendable — a second implementation would disagree with the
// launch eventually, and the merchant would be reading the one that is not the
// gate.
//
// The counters are the one exception, and they are not a judgement: they show
// Meta's published rendering lengths as the merchant types, and going past one
// is a WARNING the server issues and never a refusal (D49). Nothing here
// truncates.
//
// ── GENERATE PROPOSES; A HUMAN APPLIES; SAVE PERSISTS ──
//
// `Generate` enqueues the EXISTING Step-6d job — this screen adds no second
// generator — and the variants come back as proposals with the block reason on
// any the grounding check refused. `Use this` applies one through the same
// route the Creative step has always used, which writes through the same
// `setMetaCreative` the form below writes through. So there is one write path
// into the ad's text whichever way a merchant got there, and nothing the model
// produced reaches Meta without a person choosing it and then launching.
//
// Rebuilt in Polaris (Phase 8) from ../adpilot-saas/components/campaigns/ad/AdWorkspace.tsx.
// State, effects, handlers and copy are the SaaS's. Changed only where the conversion forces it:
//   · no `workspaceId` prop (S3); the API base is `/api/meta-pipelines/{id}` and the page links
//     are `/app/meta-pipelines/{id}/...`;
//   · the reload re-attach runs through `useEffectEvent` (the SaaS silenced the hooks lint with
//     a disable comment, which this project does not allow);
//   · Card → s-section; Field/TextInput/TextArea/Select → s-text-field / s-text-area /
//     s-select (the hint and the CharCount counter are the field's `details`; "optional" is
//     said in the label); Alert → s-banner / ProblemBanner; the variant cards → s-box.
// ─────────────────────────────────────────────────────────────────────────────

export interface AdView {
  saved: boolean;
  ad: {
    name: string | null;
    primaryText: string;
    headline: string;
    description: string;
    callToAction: string;
    /** The two creative inputs. Null means "as it was before these existed". */
    copyAngle: string | null;
    concept: string | null;
  };
  adSet: {
    id: string;
    summaryReady: boolean;
    /** Sent by the PUT's own view. Not read here; described so it typechecks. */
    placements?: unknown;
  } | null;
  /** What this ad is advertising. `unspecified` is the pre-phase-3 behaviour. */
  subject: {
    kind: AdSubjectKind;
    productRef: string | null;
    label: string;
    /** Resolved on the server so the chosen product renders before any fetch. */
    product: AdSubjectProduct | null;
    shopifyConnected: boolean;
  };
  image: {
    id: string;
    status: string;
    aspectRatio: string | null;
    uploaded: boolean;
    /** MEASURED pixels, when something measured them. Sent by the PUT's view. */
    width?: number | null;
    height?: number | null;
  } | null;
  suggestedAspectRatio: string;
  /** The ad's format and its cards, with every card's product resolved. */
  format: MetaAdFormat;
  cards: ResolvedCardView[];
  /** Products this workspace has synced, offered as carousel cards. */
  cardCandidates: CardCandidate[];
  formatNote: string;
  linkUrl: string;
  ctaOptions: readonly { value: string; label: string }[];
  launched: boolean;
  summary: { label: string; copy: string; media: string };
  problems: string[];
  warnings: string[];
  willSendImage: boolean;
  complete: boolean;
  sendable: boolean;
}

/** Two seconds is faster than a generation and slower than a keystroke. */
const POLL_INTERVAL_MS = 2_500;
/** ~2 minutes. A generation that has not landed by then is not landing. */
const MAX_POLLS = 48;

interface VariantCard {
  shopifyProductRef: string;
  headline: string;
  description: string;
}

interface Variant {
  id: string;
  status: string;
  primaryText: string;
  headline: string;
  description: string;
  /** Set only for a carousel suggestion — one entry per selected product. */
  cards?: VariantCard[];
  issueKind: string | null;
  sendabilityProblems?: string[];
}

/** The SaaS `CharCount`, as text for a Polaris field's `details`. */
function counter(value: string, max: number): string {
  return `${charLength(value)}/${max}`;
}

export function AdWorkspace({
  metaPipelineId,
  initial,
  onSaved,
}: {
  metaPipelineId: string;
  initial: AdView;
  /**
   * What to show after a successful save — the hand-off to the next step.
   *
   * A CONFIRMATION THAT ONLY CONFIRMS leaves a merchant on a finished screen
   * with nothing saying the flow continues, which is how the review step went
   * unnoticed. So it carries a link on to the images — offered, not forced.
   */
  onSaved: ReactNode;
}) {
  const router = useRouter();
  const base = `/api/meta-pipelines/${metaPipelineId}`;
  const launched = initial.launched;

  const [view, setView] = useState<AdView>(initial);
  const [name, setName] = useState(initial.ad.name ?? "");
  const [primaryText, setPrimaryText] = useState(initial.ad.primaryText);
  const [headline, setHeadline] = useState(initial.ad.headline);
  const [description, setDescription] = useState(initial.ad.description);
  const [callToAction, setCallToAction] = useState(initial.ad.callToAction);
  // THE TWO CREATIVE INPUTS. They go out with the ad's own Save, not a second
  // writer — they are part of the ad, like its button and its name.
  const [copyAngle, setCopyAngle] = useState(initial.ad.copyAngle ?? "");
  const [concept, setConcept] = useState(initial.ad.concept ?? "");
  const [subject, setSubject] = useState({
    kind: initial.subject.kind,
    productRef: initial.subject.productRef,
    label: initial.subject.label,
  });
  // THE FORMAT IS PART OF THE AD, so it lives in the ad's own state and goes
  // out with the ad's own Save — not a second writer and not a second button.
  const [format, setFormat] = useState<MetaAdFormat>(initial.format);
  const [cards, setCards] = useState<AdCard[]>(
    initial.cards.map((card) => ({
      shopifyProductRef: card.shopifyProductRef,
      headline: card.headline,
      description: card.description,
      imageUrl: card.imageUrl,
    })),
  );

  // For labelling a carousel suggestion's cards — "For: <product title>" — so
  // a merchant reviewing three suggested carousels can tell which card is
  // which without matching ids by eye.
  const productTitleByRef = useMemo(
    () => new Map(view.cards.map((card) => [card.shopifyProductRef, card.productTitle])),
    [view.cards],
  );

  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [variants, setVariants] = useState<Variant[]>([]);
  const [applyingId, setApplyingId] = useState<string | null>(null);

  // THE RUN, not just its output. The screen used to hold a fixed sentence
  // because the only thing it could fetch was the rows — and an empty list
  // meant queued, failed, never-started and never-asked-for all at once. The
  // server now says which.
  const [generation, setGeneration] = useState<GenerationStatus | null>(null);
  /** Which batch is on screen. A regenerate replaces it, never appends. */
  const [shownBatchId, setShownBatchId] = useState<string | null>(null);
  const batchRef = useRef<{ batchId: string; enqueuedAt: string } | null>(null);
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const toast = useToast();

  // A poll that outlives the screen keeps hitting a route nobody is reading.
  useEffect(() => {
    return () => {
      if (pollRef.current) clearTimeout(pollRef.current);
    };
  }, []);

  // A RELOAD NO LONGER LOSES A RUN. The batch id is remembered in this browser, so
  // coming back to the page re-attaches to a generation that was started before —
  // the server still says where it is (queued, running, ready, failed). Recent runs
  // only; an old one is forgotten rather than polled.
  const reattached = useRef(false);
  const reattach = useEffectEvent(() => {
    if (reattached.current) return;
    reattached.current = true;
    const remembered = readTrackedBatch(metaPipelineId);
    if (!remembered) return;
    batchRef.current = remembered;
    void (async () => {
      await loadVariants({ poll: true });
    })();
  });
  useEffect(() => {
    reattach();
  }, []);

  function touched() {
    setSaved(false);
  }

  // UNSAVED WORK: the editable fields as one string, compared with what was last
  // loaded or saved. The baseline is state set on first render and after a
  // successful save, so the comparison needs no per-field dirty flags.
  const formKey = JSON.stringify([name, primaryText, headline, description, callToAction, copyAngle, concept, subject, format, cards]);
  const [baseline, setBaseline] = useState(formKey);
  useUnsavedChangesWarning(formKey !== baseline);

  async function save() {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const res = await fetch(`${base}/ad`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim() === "" ? null : name.trim(),
          primaryText,
          headline,
          description,
          callToAction,
          // "" is the merchant choosing to have none, which is a real answer
          // and is stored as null rather than dropped.
          copyAngle: copyAngle === "" ? null : copyAngle,
          concept: concept === "" ? null : concept,
          // WHAT THE AD IS ABOUT, saved through the SAME PUT as the rest of the
          // ad. Not a second writer and not a second Save button — it is one
          // more part of one ad.
          subjectKind: subject.kind,
          shopifyProductRef: subject.productRef,
          subjectLabel: subject.label.trim() === "" ? null : subject.label.trim(),
          // THE FORMAT AND ITS CARDS, in the same PUT. The server runs the same
          // `validateAdFormat` this editor does and refuses the save if the
          // cards are not sendable.
          format,
          cards: cards.map((card) => ({
            shopifyProductRef: card.shopifyProductRef,
            headline: card.headline.trim(),
            description: card.description.trim(),
            imageUrl: card.imageUrl,
          })),
        }),
      });
      // `.catch(() => null)` because a crashed route answers with HTML, and a
      // bare `res.json()` would throw here and leave the form stuck silently.
      const payload = (await res.json().catch(() => null)) as
        | (AdView & { error?: string })
        | null;

      if (!res.ok) {
        setError(payload?.error ?? "This ad could not be saved.");
        return;
      }
      if (payload) setView(payload);
      setBaseline(formKey);
      setSaved(true);

      // NO VALIDATION ERRORS — MOVE STRAIGHT TO THE IMAGES, the next step in
      // the flow. `Add the images` in the success alert did the same
      // navigation on a click; this is that same step, taken for the merchant
      // once there is nothing left on THIS screen to fix.
      if (payload && payload.problems.length === 0) {
        router.push(`/app/meta-pipelines/${metaPipelineId}/ad-images`);
        return;
      }

      // A save that still has problems stays here — the merchant has
      // something to fix on this screen, and moving them on would hide it.
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  /** Enqueues Step 6d's existing job. This screen adds no second generator. */
  async function generate() {
    setGenerating(true);
    setGenerateError(null);
    try {
      const res = await fetch(`${base}/creative/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target: "copy", callToAction }),
      });
      const payload = (await res.json().catch(() => null)) as {
        error?: string;
        batchId?: string;
      } | null;

      if (!res.ok) {
        setGenerateError(
          payload?.error ??
            "Copy could not be generated. Nothing about your ad has changed.",
        );
        return;
      }

      // THE BATCH ID IS THE JOB KEY, which is what makes the run's state
      // readable at all. Held for the life of this screen; a reload falls back
      // to deriving the state from the rows, which is the honest answer for a
      // page that is not tracking a run.
      batchRef.current = payload?.batchId
        ? { batchId: payload.batchId, enqueuedAt: new Date().toISOString() }
        : null;
      if (batchRef.current) {
        rememberBatch(metaPipelineId, batchRef.current);
        // TELL ME WHEN IT ENDS, even from another page. Polls the same free status
        // read the screen uses; the shell reports the outcome wherever you are.
        const tracked = batchRef.current;
        toast.track({
          id: `generate:${tracked.batchId}`,
          intervalMs: 4_000,
          maxMs: 5 * 60_000,
          check: async () => {
            const r = await fetch(`${base}/creative/variants?batchId=${encodeURIComponent(tracked.batchId)}&enqueuedAt=${encodeURIComponent(tracked.enqueuedAt)}`).catch(() => null);
            const body = r?.ok ? ((await r.json().catch(() => null)) as { generation?: GenerationStatus } | null) : null;
            const g = body?.generation;
            if (!g || g.polling) return { state: "pending" };
            const href = `/app/meta-pipelines/${metaPipelineId}/ad`;
            return {
              state: "done",
              toast: {
                tone: g.state === "ready" ? "success" : g.state === "all_blocked" ? "warning" : "danger",
                title: g.state === "ready" ? "Your ad options are ready" : g.label,
                message: g.state === "ready" ? "Open the ad to choose one." : g.detail,
                href,
              },
            };
          },
        });
      } else {
        forgetBatch(metaPipelineId);
      }

      // THE OLD BATCH GOES BEFORE THE NEW ONE ARRIVES. Leaving it up would show
      // three stale options under a "writing…" banner, and a merchant would
      // reasonably press Use this on one of them.
      setVariants([]);
      setShownBatchId(null);

      await loadVariants({ poll: true });
    } finally {
      setGenerating(false);
    }
  }

  /**
   * Read the rows AND the run's state, and keep asking while it is worth it.
   *
   * The server decides whether another poll is worth making (`polling`), so the
   * client holds no opinion about how long a generation takes — and a bounded
   * attempt count means a wedged run stops the loop rather than hammering a
   * route forever.
   */
  async function loadVariants(options: { poll?: boolean; attempt?: number } = {}) {
    const attempt = options.attempt ?? 0;
    const tracked = batchRef.current;
    const query = tracked
      ? `?batchId=${encodeURIComponent(tracked.batchId)}&enqueuedAt=${encodeURIComponent(tracked.enqueuedAt)}`
      : "";

    const res = await fetch(`${base}/creative/variants${query}`);
    const payload = (await res.json().catch(() => null)) as {
      variants?: Variant[];
      batchId?: string | null;
      generation?: GenerationStatus;
    } | null;

    setVariants(payload?.variants ?? []);
    setGeneration(payload?.generation ?? null);
    setShownBatchId(payload?.batchId ?? null);

    if (!options.poll || !payload?.generation?.polling) return;

    if (attempt >= MAX_POLLS) {
      setGeneration({
        state: "not_started",
        label: "This is taking too long",
        detail:
          "AutoAds AI stopped waiting. The run may still finish — press Refresh to look " +
          "again. Nothing about your ad has changed.",
        polling: false,
      });
      return;
    }

    if (pollRef.current) clearTimeout(pollRef.current);
    pollRef.current = setTimeout(() => {
      void loadVariants({ poll: true, attempt: attempt + 1 });
    }, POLL_INTERVAL_MS);
  }

  /**
   * Applies one variant through the route the Creative step already uses.
   *
   * ── FOR A CAROUSEL, ONLY THE MATCHING CARDS' HEADLINE/DESCRIPTION MOVE ──
   *
   * The server already wrote the shared primary text and every card
   * atomically (`setMetaAdCarouselCreative`); this mirrors that on screen so
   * what is shown matches what was stored. It updates `cards` by
   * `shopifyProductRef` — never by position — and never touches a card's
   * product, its order, or its chosen picture.
   */
  async function useVariant(variant: Variant) {
    setApplyingId(variant.id);
    setGenerateError(null);
    try {
      const res = await fetch(`${base}/creative/variants`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ variantId: variant.id, decision: "selected" }),
      });
      const payload = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        setGenerateError(payload?.error ?? "That option could not be applied.");
        return;
      }
      // The form shows what was stored, so the merchant can still edit it
      // before launching — applying is not the end of the decision.
      setPrimaryText(variant.primaryText);
      if (variant.cards && variant.cards.length > 0) {
        const proposedByRef = new Map(variant.cards.map((card) => [card.shopifyProductRef, card]));
        setCards((current) =>
          current.map((card) => {
            const proposed = proposedByRef.get(card.shopifyProductRef);
            return proposed ? { ...card, headline: proposed.headline, description: proposed.description } : card;
          }),
        );
      } else {
        setHeadline(variant.headline);
        setDescription(variant.description);
      }
      setSaved(true);
      router.refresh();
    } finally {
      setApplyingId(null);
    }
  }

  return (
    <s-stack gap="large">
      {launched ? (
        <s-banner tone="info" heading="This ad is live on Meta">
          <s-paragraph>
            It was created on your Meta ad account, so this is a record of what was sent and
            can no longer be changed here. Change it in Meta Ads Manager.
          </s-paragraph>
        </s-banner>
      ) : null}

      {view.problems.length > 0 ? (
        <s-banner tone="warning" heading="This ad cannot launch yet">
          <s-unordered-list>
            {view.problems.map((problem) => (
              <s-list-item key={problem}>{problem}</s-list-item>
            ))}
          </s-unordered-list>
          <AskAssistantButton />
        </s-banner>
      ) : null}

      {view.warnings.map((warning) => (
        <s-banner key={warning} tone="info">
          {warning}
        </s-banner>
      ))}

      {error ? <ProblemBanner tone="critical" message={error} /> : null}
      {/* AFTER A SAVE, SAY WHAT IS NEXT. A confirmation that only confirms
          leaves a merchant on a finished screen with nothing telling them the
          flow continues — which is how the review step went unnoticed. */}
      {saved && !error ? onSaved : null}

      {/* ── 1. the words ─────────────────────────────────────────────────── */}
      <s-section>
        <s-stack gap="large-100">
          <s-stack direction="inline" gap="base" alignItems="start" justifyContent="space-between">
            <s-stack gap="small-100">
              <s-heading>What the ad says</s-heading>
              <s-text color="subdued">
                Meta shows the primary text above the image, and the headline and description
                below it.
              </s-text>
            </s-stack>
            {launched ? null : (
              <s-button variant="secondary" icon="magic" onClick={generate} loading={generating}>
                {variants.length > 0 ? "Generate 3 more" : "Write it with AI"}
              </s-button>
            )}
          </s-stack>

          {generateError ? <ProblemBanner tone="warning" message={generateError} /> : null}

          {/* THE RUN'S REAL STATE, from the server. The fixed sentence this
              replaces could not tell a queued run from a failed one from a
              deployment with no worker — so it said the same thing forever
              whichever had happened. */}
          {generation && generation.state !== "idle" ? (
            <GenerationStatusNote
              status={generation}
              onRefresh={() => void loadVariants({ poll: true })}
            />
          ) : null}

          {variants.length > 0 ? (
            <VariantList
              // KEYED ON THE BATCH, so a regenerate re-mounts the list rather
              // than reconciling three new options into three old rows — which
              // is how a card's pending state ends up attached to a different
              // variant than the one it was pressed on.
              key={shownBatchId ?? "none"}
              variants={variants}
              applyingId={applyingId}
              disabled={launched}
              regenerating={generating}
              onUse={useVariant}
              onRegenerate={generate}
              onDismiss={() => {
                setVariants([]);
                setShownBatchId(null);
              }}
              productTitleByRef={productTitleByRef}
            />
          ) : null}

          {/* WHAT THE AD IS ABOUT, WHAT SHAPE IT IS, AND ITS CARDS — one
              control. These were two panels that could show different answers
              under the same heading; they are one decision, so they are one
              place to make it. */}
          <AdFormatPanel
            metaPipelineId={metaPipelineId}
            subjectKind={subject.kind}
            subjectLabel={subject.label}
            shopifyConnected={view.subject.shopifyConnected}
            onSubjectChange={(next) => {
              setSubject({ ...subject, kind: next.kind, label: next.label });
              touched();
            }}
            format={format}
            cards={cards}
            resolved={view.cards}
            candidates={view.cardCandidates}
            locked={launched}
            onFormatChange={(next) => {
              setFormat(next);
              touched();
            }}
            onCardsChange={(next) => {
              setCards(next);
              touched();
            }}
            /* ── THE AD-LEVEL FIELDS, ABOVE THE CARDS ──────────────────────
               One primary text and one button for the whole ad, so they are
               asked once — before the per-product cards rather than after ten
               of them, where shared copy reads as though it belonged to the
               last card. The fields themselves are unchanged; only where they
               render has moved. */
            sharedFields={
              <>
                <s-text-field
                  label="Ad name (optional)"
                  details="Only you see this. Meta gets a name AutoAds AI generates so a retried launch can find the ad again."
                  value={name}
                  maxLength={120}
                  disabled={launched}
                  placeholder="Autumn — stoneware mugs"
                  onInput={(event) => {
                    setName(event.currentTarget.value);
                    touched();
                  }}
                />

                {/* ── HOW THIS AD SHOULD BE WRITTEN AND PICTURED ────────
                    Two real inputs, stored on the ad and read by every
                    generator: the primary text, each carousel card's own words,
                    and the pictures. So the whole ad is made under one
                    instruction instead of three independent guesses.

                    BOTH ARE OPTIONAL. "No preference" is the state every ad
                    written before these existed is in, and it generates exactly
                    what it always did. */}
                <s-grid gridTemplateColumns="repeat(auto-fit, minmax(14rem, 1fr))" gap="base">
                  <s-select
                    id="ad-copy-angle"
                    label="Copy angle (optional)"
                    details="What the words lead with."
                    value={copyAngle}
                    disabled={launched}
                    onChange={(event) => {
                      setCopyAngle(event.currentTarget.value);
                      touched();
                    }}
                  >
                    <s-option value="">No preference</s-option>
                    {CREATIVE_STYLES.map((option) => (
                      <s-option key={option.value} value={option.value}>
                        {option.label}
                      </s-option>
                    ))}
                  </s-select>

                  <s-select
                    id="ad-concept"
                    label="Concept (optional)"
                    details="The creative angle behind the words and the picture."
                    value={concept}
                    disabled={launched}
                    onChange={(event) => {
                      setConcept(event.currentTarget.value);
                      touched();
                    }}
                  >
                    <s-option value="">No preference</s-option>
                    {CREATIVE_CONCEPTS.map((option) => (
                      <s-option key={option.value} value={option.value}>
                        {option.label}
                      </s-option>
                    ))}
                  </s-select>
                </s-grid>

                <s-text-area
                  id={FIELD_IDS.primaryText}
                  label="Primary text"
                  required
                  details={`The main body of the ad. Meta usually shows about ${RECOMMENDED_PRIMARY_TEXT_CHARS} characters before a "See more". ${counter(primaryText, RECOMMENDED_PRIMARY_TEXT_CHARS)}`}
                  rows={4}
                  value={primaryText}
                  disabled={launched}
                  onInput={(event) => {
                    setPrimaryText(event.currentTarget.value);
                    touched();
                  }}
                />

                {/* ── THE AD-LEVEL HEADLINE AND DESCRIPTION ARE SINGLE-IMAGE
                    ONLY ── On a carousel Meta takes both from EACH CARD, so
                    showing them here again would be the same two fields asked
                    twice with only one of them sent. The cards carry their own,
                    and their own required rule; `validateAd` is told the format
                    so it stops asking for a pair that nothing would send. */}
                {format === "carousel" ? (
                  <s-box padding="small-300" border="base" borderRadius="base" background="subdued">
                    <s-text color="subdued">
                      Each carousel card has its own headline and description, below. The
                      primary text and the button are shared across every card.
                    </s-text>
                  </s-box>
                ) : (
                  <s-grid gridTemplateColumns="repeat(auto-fit, minmax(14rem, 1fr))" gap="base">
                    <s-text-field
                      id={FIELD_IDS.headline}
                      label="Headline"
                      required
                      details={`The bold line under the image. ${counter(headline, RECOMMENDED_HEADLINE_CHARS)}`}
                      value={headline}
                      disabled={launched}
                      onInput={(event) => {
                        setHeadline(event.currentTarget.value);
                        touched();
                      }}
                    />

                    <s-text-field
                      id={FIELD_IDS.description}
                      label="Description"
                      required
                      details={`The smaller line beneath the headline. ${counter(description, RECOMMENDED_DESCRIPTION_CHARS)}`}
                      value={description}
                      disabled={launched}
                      onInput={(event) => {
                        setDescription(event.currentTarget.value);
                        touched();
                      }}
                    />
                  </s-grid>
                )}

                <s-grid gridTemplateColumns="repeat(auto-fit, minmax(14rem, 1fr))" gap="base">
                  <s-select
                    id={FIELD_IDS.callToAction}
                    label="Button"
                    details="What the ad's button says."
                    value={callToAction}
                    disabled={launched}
                    onChange={(event) => {
                      setCallToAction(event.currentTarget.value);
                      touched();
                    }}
                  >
                    {view.ctaOptions.map((option) => (
                      <s-option key={option.value} value={option.value}>
                        {option.label}
                      </s-option>
                    ))}
                  </s-select>

                  <s-stack gap="small-100">
                    <s-text type="strong">Where the button goes</s-text>
                    <s-box padding="small-200" border="base" borderRadius="base" background="subdued">
                      <s-text color="subdued">{view.linkUrl}</s-text>
                    </s-box>
                    <s-text color="subdued">Set on the campaign.</s-text>
                  </s-stack>
                </s-grid>

                {/* A COUNTER PAST ITS MARK IS NOT AN ERROR. Meta's published
                    lengths are truncation guidance, not API validation, so
                    going over means the feed clips it — and the server says so
                    rather than refusing copy Meta would have accepted (D49). */}
                <s-text color="subdued">
                  Going past a counter is allowed. Meta clips what it shows in the feed and
                  the ad still runs — AutoAds AI never shortens what you wrote.
                </s-text>
              </>
            }
          />

          {launched ? null : (
            <s-stack direction="inline" gap="base" alignItems="center" justifyContent="space-between">
              <s-button variant="primary" onClick={save} loading={saving}>
                Save ad
              </s-button>
              <s-text color="subdued">Nothing here reaches Meta until you launch.</s-text>
            </s-stack>
          )}
        </s-stack>
      </s-section>

      {/* ── THE IMAGE IS NOT CHOSEN HERE YET ───────────────────────────────
          The picker and the product photo strip are deferred to the next
          phase, so this screen is the WORDS. `AdMediaPanel` and every route
          behind it — the generation job, the import, the Meta upload and the
          `image_hash` a launch sends — are untouched and still work; they are
          simply not mounted while the picker is being reworked.

          NOTHING ABOUT THE VERDICT CHANGED. The page still reads the selected
          asset and still passes it to `validateAd`, so an ad with no image
          still carries the same warning it always did (D61) and a chosen image
          is still sent. What is gone is the control, not the state. */}
    </s-stack>
  );
}

/**
 * What the run is doing, and what to do about it.
 *
 * It renders the server's own `label`/`detail` and decides nothing — the state
 * machine is `describeGenerationStatus`, which the route and a test both read,
 * so the sentence on screen and the sentence the server derived cannot drift.
 *
 * A REFRESH IS OFFERED ONLY WHEN IT COULD HELP. Re-asking a run that has
 * already failed just re-reads the same verdict; offering the button anyway is
 * how a merchant comes to believe the app is stuck rather than finished.
 */
function GenerationStatusNote({
  status,
  onRefresh,
}: {
  status: GenerationStatus;
  onRefresh: () => void;
}) {
  const tone =
    status.state === "ready"
      ? "success"
      : status.state === "failed" || status.state === "not_started"
        ? "warning"
        : "info";

  return (
    <s-banner tone={tone} heading={status.label}>
      <s-stack direction="inline" gap="small-200" alignItems="center">
        {status.polling ? <s-spinner size="base" accessibilityLabel="Working" /> : null}
        <s-text>{status.detail}</s-text>
      </s-stack>
      {status.state === "not_started" || status.state === "all_blocked" ? (
        <s-button slot="secondary-actions" onClick={onRefresh}>
          Look again
        </s-button>
      ) : null}
      {tone === "warning" ? <AskAssistantButton /> : null}
    </s-banner>
  );
}

/**
 * ONE BATCH'S SUGGESTIONS, and only one batch's.
 *
 * This used to render every variant the pipeline had ever produced, so each
 * regenerate added three to the same list and a merchant ended up choosing
 * between a dozen — most of them from briefs they had already rejected. A
 * generation offers three; three is what is on screen; and "Generate 3 more"
 * REPLACES them rather than appending.
 *
 * The rejected batches are not deleted — they are the record of what was
 * proposed and why, and their blocked rows still carry their reason (D60).
 * They are simply not a chooser.
 */
function VariantList({
  variants,
  applyingId,
  disabled,
  regenerating,
  onUse,
  onRegenerate,
  onDismiss,
  productTitleByRef,
}: {
  variants: Variant[];
  applyingId: string | null;
  disabled: boolean;
  regenerating: boolean;
  onUse: (variant: Variant) => void;
  onRegenerate: () => void;
  onDismiss: () => void;
  /** Product titles, for labelling a carousel suggestion's cards. */
  productTitleByRef: ReadonlyMap<string, string | null | undefined>;
}) {
  const usable = variants.filter((variant) => variant.status !== "blocked");

  return (
    <s-box padding="base" border="base" borderRadius="base" background="subdued">
      <s-stack gap="base">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-icon type="magic" />
          {/* THE COUNT IS THE USABLE ONES. Saying "3 suggestions" over two
              offers and one refusal would be counting a refusal as an option. */}
          <s-text type="strong">
            {usable.length === 1 ? "1 suggestion ready" : `${usable.length} suggestions ready`}
          </s-text>
          {variants.length > usable.length ? (
            <s-text color="subdued">{`· ${variants.length - usable.length} refused`}</s-text>
          ) : null}
        </s-stack>

        <s-stack gap="small-300">
          {variants.map((variant) => {
            // A BLOCKED VARIANT IS SHOWN WITH ITS REASON, never hidden and never
            // repaired. The grounding check refused it because something in it
            // traced to nothing on the merchant's site, and that is the useful
            // half — repaired copy is copy nobody wrote (D60).
            const blocked = variant.status === "blocked";
            return (
              <s-box
                key={variant.id}
                padding="small-300"
                border="base"
                borderRadius="base"
                background={blocked ? "subdued" : "base"}
              >
                <s-stack gap="small-200">
                  {variant.cards && variant.cards.length > 0 ? (
                    <>
                      {/* THE SHARED PRIMARY TEXT, once — it runs above every card. */}
                      <s-paragraph>{variant.primaryText}</s-paragraph>
                      <s-stack gap="small-200">
                        {variant.cards.map((card) => (
                          <s-box
                            key={card.shopifyProductRef}
                            padding="small-200"
                            border="base"
                            borderRadius="base"
                            background="subdued"
                          >
                            <s-stack gap="none">
                              <s-text color="subdued">
                                {productTitleByRef.get(card.shopifyProductRef) ?? "This product"}
                              </s-text>
                              <s-text type="strong">{card.headline}</s-text>
                              {card.description ? (
                                <s-text color="subdued">{card.description}</s-text>
                              ) : null}
                            </s-stack>
                          </s-box>
                        ))}
                      </s-stack>
                    </>
                  ) : (
                    <>
                      <s-text type="strong">{variant.headline}</s-text>
                      <s-paragraph>{variant.primaryText}</s-paragraph>
                      <s-text color="subdued">{variant.description}</s-text>
                    </>
                  )}

                  {blocked ? (
                    // THE REASON THIS ONE WAS REFUSED, and it is not always
                    // grounding. A card over Meta's per-card limit, or a variant
                    // that skipped a product, is refused for a reason the server
                    // already stated — rendering the grounding sentence over it
                    // would tell a merchant something untrue about their own copy.
                    <s-text tone="caution">
                      {(variant.sendabilityProblems ?? []).length > 0
                        ? `Not offered: ${(variant.sendabilityProblems ?? []).join(" ")}`
                        : `Not offered: this option made a claim AutoAds AI could not trace back to anything on your site${variant.issueKind ? ` (${variant.issueKind.replace(/_/g, " ")})` : ""}.`}
                    </s-text>
                  ) : (
                    <s-stack direction="inline">
                      <s-button
                        icon="check"
                        disabled={disabled}
                        loading={applyingId === variant.id}
                        onClick={() => onUse(variant)}
                      >
                        Use this
                      </s-button>
                    </s-stack>
                  )}
                </s-stack>
              </s-box>
            );
          })}
        </s-stack>

        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-button
            variant="secondary"
            icon="magic"
            onClick={onRegenerate}
            loading={regenerating}
            disabled={disabled}
          >
            Generate 3 more
          </s-button>
          <s-button variant="tertiary" onClick={onDismiss}>
            Dismiss
          </s-button>
          <s-text color="subdued">
            Generating replaces these three. Using one fills the form in — you can still edit
            it before saving.
          </s-text>
        </s-stack>
      </s-stack>
    </s-box>
  );
}
