"use client";

import { useState, type ReactNode } from "react";
import { ProblemBanner } from "@/components/polaris/ProblemBanner";
import { BoundedScrollBox } from "@/components/polaris/BoundedScrollBox";
import {
  CARD_DESCRIPTION_MAX,
  CARD_HEADLINE_MAX,
  CAROUSEL_MAX_CARDS,
  CAROUSEL_MIN_CARDS,
  SINGLE_IMAGE_MAX_CARDS,
  cardsFromProducts,
  moveCard,
  productLimits,
  validateAdFormat,
  type AdCard,
  type MetaAdFormat,
} from "@/lib/meta-ads/ad-format";
import { charLength } from "@/lib/meta-ads/ad-creative";
import type { AdSubjectKind } from "@/lib/shopify/ad-subject";
import { AskAssistantButton } from "@/components/ui/AskAssistantButton";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT THE AD ADVERTISES, WHAT SHAPE IT IS, AND WHAT EACH CARD SAYS.
//
// ── ONE "WHAT ARE YOU ADVERTISING?", NOT TWO ──
//
// This section used to be split across two panels that could disagree on
// screen: one showing a chosen product, the other showing "0 selected", under
// the same heading. They are one control now — the kind, the products and the
// cards are the same decision, so there is one place to make it.
//
// ── THE SELECTION IS THE AD ──
//
// Selected products ARE the cards, in order, so the ad can never be about one
// product and show another. The format is the count rule: single image is
// exactly one product, carousel is 2–10, and the picker enforces it rather than
// letting a merchant select nine and find out at the save.
//
// ── THE LIMITS ARE THE SERVER'S OWN FUNCTION ──
//
// `validateAdFormat` runs here as you type and again in the PUT. One
// implementation, so what this refuses and what a save refuses cannot drift.
//
// ── A CARD SHOWS THE PRODUCT; IT DOES NOT STORE IT ──
//
// Picture, title and LINK all come from the resolved product the server sent.
// This holds a reference, two strings and which photo — it has no template for
// a product URL and could not build one.
//
// Rebuilt in Polaris (Phase 8) from ../adpilot-saas/components/campaigns/ad/AdFormatPanel.tsx.
// State, handlers, rules and copy are the SaaS's. Changed only where the conversion forces it:
//   · no `workspaceId` prop (S3); the card-copy route is `/api/meta-pipelines/{id}/ad/card-description`;
//   · the kind and format tiles → `s-choice-list`s; the product picker → `s-clickable` rows in
//     an `s-scroll-box`; the chosen products → `s-clickable-chip`s;
//   · `<img>` → `s-thumbnail` (the store's own public CDN images); the per-card ↑ ↓ ✕ and the
//     inline AI button → icon `s-button`s; `<input>` → `s-text-field` (the counter is its
//     `details`, the problem its `error`); Alert → ProblemBanner.
// ─────────────────────────────────────────────────────────────────────────────

export interface ResolvedCardView extends AdCard {
  productTitle: string | null;
  productUrl: string | null;
  imageUrl: string | null;
  images: string[];
  resolved: boolean;
}

export interface CardCandidate {
  id: string;
  title: string;
  imageUrl: string | null;
  /** Read from the product row on the server. Never built. */
  productUrl: string | null;
  availableForAds: boolean;
}

const SUBJECT_KINDS = [
  { kind: "shopify_product" as const, label: "Shopify product" },
  { kind: "custom_product" as const, label: "Custom product" },
  { kind: "service" as const, label: "Service" },
];

const FORMAT_OPTIONS = [
  {
    value: "single_image" as const,
    title: "Single image",
    blurb: `Exactly ${SINGLE_IMAGE_MAX_CARDS} product.`,
  },
  {
    value: "carousel" as const,
    title: "Carousel",
    blurb: `${CAROUSEL_MIN_CARDS}–${CAROUSEL_MAX_CARDS} products, each a swipeable card.`,
  },
] as const;

export function AdFormatPanel({
  metaPipelineId,
  subjectKind,
  subjectLabel,
  shopifyConnected,
  format,
  cards,
  resolved,
  candidates,
  locked,
  sharedFields,
  onSubjectChange,
  onFormatChange,
  onCardsChange,
}: {
  metaPipelineId: string;
  subjectKind: AdSubjectKind;
  subjectLabel: string;
  shopifyConnected: boolean;
  format: MetaAdFormat;
  cards: AdCard[];
  resolved: ResolvedCardView[];
  candidates: CardCandidate[];
  locked: boolean;
  /**
   * THE AD-LEVEL FIELDS — ONE PRIMARY TEXT, ONE BUTTON, FOR THE WHOLE AD.
   *
   * They render BETWEEN the product picker and the cards, because that is the
   * order the decision is made in: what shape the ad is, what it is about, what
   * the ad SAYS, and only then what each card says. They were below the cards,
   * which put a carousel's shared copy after ten per-product blocks and read as
   * though it belonged to the last one.
   *
   * This panel owns the PLACEMENT and nothing else — the fields, their state and
   * their validation stay with the editor that already had them.
   */
  sharedFields?: ReactNode;
  onSubjectChange: (next: { kind: AdSubjectKind; label: string }) => void;
  onFormatChange: (format: MetaAdFormat) => void;
  onCardsChange: (cards: AdCard[]) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  /** Which card has its photo strip open. One at a time keeps the list short. */
  const [pickingImageFor, setPickingImageFor] = useState<number | null>(null);

  // A NEW CARD OPENS WITH ITS PRODUCT'S NAME as the headline — the merchant's
  // own wording, from their own store, and overwritable or regenerable.
  const titles = new Map(candidates.map((candidate) => [candidate.id, candidate.title]));

  const problems = validateAdFormat({ format, cards });
  const limits = productLimits(format);
  const chosen = cards.map((card) => card.shopifyProductRef);
  const chosenSet = new Set(chosen);
  const shopify = subjectKind === "shopify_product";
  const atMax = cards.length >= limits.max;

  function problemFor(index: number, field: "product" | "headline" | "description" | "image") {
    return problems.find((problem) => problem.index === index && problem.field === field)?.message;
  }

  /**
   * WHAT TO SHOW FOR A CARD'S PRODUCT — from whichever source knows it.
   *
   * `resolved` is the server's answer and covers cards that have been SAVED. A
   * product picked a moment ago is not in it yet, which is why a fresh
   * selection rendered as "Not in your catalogue" with an empty thumbnail: the
   * card was real, the lookup simply had nothing. The picker's own list knows
   * the title, the photo and the link, so it is the fallback.
   */
  function productFor(card: AdCard): {
    productTitle: string | null;
    productUrl: string | null;
    imageUrl: string | null;
    images: string[];
  } | undefined {
    const saved = resolved.find((entry) => entry.shopifyProductRef === card.shopifyProductRef);
    if (saved) return saved;

    const candidate = candidates.find((entry) => entry.id === card.shopifyProductRef);
    if (!candidate) return undefined;
    return {
      productTitle: candidate.title,
      productUrl: candidate.productUrl,
      imageUrl: card.imageUrl ?? candidate.imageUrl,
      // Only the saved view carries every photo; until then the card shows the
      // one the catalogue listed rather than offering a choice it cannot make.
      images: candidate.imageUrl ? [candidate.imageUrl] : [],
    };
  }

  function update(index: number, patch: Partial<AdCard>) {
    onCardsChange(cards.map((card, i) => (i === index ? { ...card, ...patch } : card)));
  }

  /** Selecting a product creates its card; what was written on it is kept. */
  function toggleProduct(productId: string) {
    const next = chosenSet.has(productId)
      ? chosen.filter((id) => id !== productId)
      : [...chosen, productId];
    if (next.length > limits.max) return;
    onCardsChange(cardsFromProducts(next, cards, titles));
  }

  /** Switching format trims the selection to what the new one allows. */
  function changeFormat(next: MetaAdFormat) {
    const allowed = productLimits(next).max;
    if (cards.length > allowed) onCardsChange(cards.slice(0, allowed));
    onFormatChange(next);
  }

  /** Ask for one card's headline or description. It fills the field; it saves nothing. */
  async function generate(index: number, field: "headline" | "description") {
    const card = cards[index];
    setBusy(`${field}:${index}`);
    setError(null);
    try {
      const res = await fetch(
        `/api/meta-pipelines/${metaPipelineId}/ad/card-description`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ shopifyProductRef: card.shopifyProductRef, field }),
        },
      );
      const payload = (await res.json().catch(() => null)) as {
        text?: string;
        error?: string;
      } | null;
      if (!res.ok || !payload?.text) {
        setError(payload?.error ?? `That ${field} could not be written.`);
        return;
      }
      update(index, field === "headline" ? { headline: payload.text } : { description: payload.text });
    } finally {
      setBusy(null);
    }
  }

  const setProblem = problems.find((problem) => problem.index === null)?.message;
  const available = candidates.filter((candidate) => !chosenSet.has(candidate.id));

  return (
    <s-stack gap="large-100">
      {error ? <ProblemBanner tone="critical" message={error} /> : null}

      {/* ── what are you advertising ──────────────────────────────────────── */}
      <s-stack gap="small-300">
        <s-choice-list
          label="What are you advertising?"
          values={[subjectKind]}
          disabled={locked}
          onChange={(event) => {
            const option = SUBJECT_KINDS.find((entry) => entry.kind === event.currentTarget.values[0]);
            if (option) onSubjectChange({ kind: option.kind, label: subjectLabel });
          }}
        >
          {SUBJECT_KINDS.map((option) => {
            const unavailable = option.kind === "shopify_product" && !shopifyConnected;
            return (
              <s-choice
                key={option.kind}
                value={option.kind}
                selected={subjectKind === option.kind}
                disabled={unavailable}
              >
                {option.label}
                {unavailable ? <s-text slot="details">Connect a store first</s-text> : null}
              </s-choice>
            );
          })}
        </s-choice-list>
        {shopify && cards.length > 0 ? (
          <s-text color="subdued">{`${cards.length} selected`}</s-text>
        ) : null}

        {shopify ? null : (
          <s-text-field
            label="Which one?"
            labelAccessibilityVisibility="exclusive"
            value={subjectLabel}
            disabled={locked}
            onInput={(event) => onSubjectChange({ kind: subjectKind, label: event.currentTarget.value })}
            placeholder={
              subjectKind === "service" ? "Kitchen fitting" : "Hand-thrown stoneware mugs"
            }
          />
        )}
      </s-stack>

      {/* ── ad format ─────────────────────────────────────────────────────── */}
      {shopify ? (
        <s-stack gap="small-300">
          <s-choice-list
            label="Ad format"
            values={[format]}
            disabled={locked}
            onChange={(event) => {
              const option = FORMAT_OPTIONS.find((entry) => entry.value === event.currentTarget.values[0]);
              if (option) changeFormat(option.value);
            }}
          >
            {FORMAT_OPTIONS.map((option) => (
              <s-choice key={option.value} value={option.value} selected={format === option.value}>
                {option.title}
                <s-text slot="details">{option.blurb}</s-text>
              </s-choice>
            ))}
          </s-choice-list>
          {setProblem ? (
            <s-banner tone="warning">
              {setProblem}
              <AskAssistantButton text={setProblem} />
            </s-banner>
          ) : null}
        </s-stack>
      ) : null}

      {/* ── the products, ONCE THE FORMAT HAS SAID HOW MANY ────────────── */}
      {shopify ? (
        <s-stack gap="small-300">
          <s-text type="strong">Products in this ad</s-text>
          {cards.length > 0 ? (
            <s-stack direction="inline" gap="small-200">
              {cards.map((card, index) => {
                const product = productFor(card);
                const title = product?.productTitle ?? "Not in your catalogue";
                return locked ? (
                  <s-chip key={card.shopifyProductRef}>{title}</s-chip>
                ) : (
                  <s-clickable-chip
                    key={card.shopifyProductRef}
                    removable
                    accessibilityLabel={`Remove ${product?.productTitle ?? "this product"}`}
                    onRemove={() => onCardsChange(cards.filter((_, i) => i !== index))}
                  >
                    {title}
                  </s-clickable-chip>
                );
              })}
            </s-stack>
          ) : null}

          {locked ? null : picking ? (
            <s-box padding="small-200" border="base" borderRadius="base" background="subdued">
              <s-stack gap="small-200">
                {available.length === 0 ? (
                  <s-text color="subdued">Every product in your catalogue is already selected.</s-text>
                ) : (
                  <BoundedScrollBox height={256} scroll={available.length > 4} label="Products you can add">
                    <s-stack gap="small-100">
                      {available.map((candidate) => (
                        <s-clickable
                          key={candidate.id}
                          disabled={atMax}
                          padding="small-100"
                          borderRadius="base"
                          accessibilityLabel={`Add ${candidate.title}`}
                          onClick={() => toggleProduct(candidate.id)}
                        >
                          <s-stack direction="inline" gap="small-200" alignItems="center">
                            {candidate.imageUrl ? (
                              <s-thumbnail src={candidate.imageUrl} alt="" size="small-200" />
                            ) : null}
                            <s-text>{candidate.title}</s-text>
                          </s-stack>
                        </s-clickable>
                      ))}
                    </s-stack>
                  </BoundedScrollBox>
                )}
                <s-stack direction="inline" gap="small-200" alignItems="center" justifyContent="space-between">
                  <s-text color="subdued">
                    {atMax
                      ? format === "carousel"
                        ? `${CAROUSEL_MAX_CARDS} is the most Meta shows.`
                        : "Switch to Carousel to add more."
                      : `Up to ${limits.max}.`}
                  </s-text>
                  <s-button variant="tertiary" onClick={() => setPicking(false)}>
                    Done
                  </s-button>
                </s-stack>
              </s-stack>
            </s-box>
          ) : (
            <s-stack direction="inline">
              <s-button variant="secondary" onClick={() => setPicking(true)}>
                {cards.length === 0 ? "Choose products" : "Change products"}
              </s-button>
            </s-stack>
          )}
        </s-stack>
      ) : null}

      {/* ── what the ad says, ONCE, FOR EVERY CARD ──────────────────────────
          Rendered unconditionally: a service or a custom product has no picker
          and no cards above it, and its primary text and button still belong
          here rather than after a section that is not on screen. */}
      {sharedFields}

      {/* ── the cards ─────────────────────────────────────────────────────── */}
      {shopify && cards.length > 0 ? (
        <s-stack gap="small-300">
          <s-stack direction="inline" gap="small-200" alignItems="center" justifyContent="space-between">
            <s-text type="strong">
              {format === "carousel" ? "Carousel cards — one per product" : "Your product"}
            </s-text>
            {/* THE PER-CARD LIMITS ARE A CAROUSEL FACT. A single-image ad says
                its headline and description ONCE, above, at Meta's own
                single-image lengths — quoting the card limits beside a product
                that has no such fields would be a rule about nothing. */}
            {format === "carousel" ? (
              <s-text color="subdued">
                {`Headline ≤ ${CARD_HEADLINE_MAX} · Description ≤ ${CARD_DESCRIPTION_MAX}`}
              </s-text>
            ) : (
              <s-text color="subdued">What the ad links to</s-text>
            )}
          </s-stack>

          <s-stack gap="small-200">
            {cards.map((card, index) => {
              const product = productFor(card);
              const images = product?.images ?? [];
              const shown = card.imageUrl ?? product?.imageUrl ?? null;
              const openStrip = pickingImageFor === index;
              const choosable = !locked && format === "carousel" && images.length > 1;

              return (
                <s-box
                  key={`${card.shopifyProductRef}:${index}`}
                  padding="small-300"
                  border="base"
                  borderRadius="base"
                  background="subdued"
                >
                  <s-stack gap="small-200">
                    <s-stack direction="inline" gap="small-200" alignItems="center">
                      {/* The thumbnail IS the image control on a carousel — one
                          press opens this card's own photos. A single-image ad's
                          picture is chosen in the image section instead, so its
                          thumbnail is just a thumbnail. */}
                      {choosable ? (
                        <s-clickable
                          borderRadius="base"
                          accessibilityLabel="Choose this card's photo"
                          onClick={() => setPickingImageFor(openStrip ? null : index)}
                        >
                          {shown ? <s-thumbnail src={shown} alt="" size="small" /> : <s-icon type="image" />}
                        </s-clickable>
                      ) : shown ? (
                        <s-thumbnail src={shown} alt="" size="small" />
                      ) : null}

                      <s-text type="strong">
                        {`${index + 1}. ${product?.productTitle ?? "Product not in your catalogue"}`}
                      </s-text>

                      {locked || format !== "carousel" ? null : (
                        <s-stack direction="inline" gap="none">
                          <s-button
                            variant="tertiary"
                            icon="arrow-up"
                            accessibilityLabel="Move this card earlier"
                            disabled={index === 0}
                            onClick={() => onCardsChange(moveCard(cards, index, index - 1))}
                          />
                          <s-button
                            variant="tertiary"
                            icon="arrow-down"
                            accessibilityLabel="Move this card later"
                            disabled={index === cards.length - 1}
                            onClick={() => onCardsChange(moveCard(cards, index, index + 1))}
                          />
                          <s-button
                            variant="tertiary"
                            icon="x"
                            accessibilityLabel="Remove this card"
                            onClick={() => onCardsChange(cards.filter((_, i) => i !== index))}
                          />
                        </s-stack>
                      )}
                    </s-stack>

                    {openStrip && images.length > 1 ? (
                      <s-stack direction="inline" gap="small-200">
                        {images.map((url) => (
                          <s-clickable
                            key={url}
                            borderRadius="base"
                            border={url === shown ? "large-100 strong" : "base"}
                            accessibilityLabel="Use this photo on this card"
                            onClick={() => {
                              update(index, { imageUrl: url });
                              setPickingImageFor(null);
                            }}
                          >
                            <s-thumbnail src={url} alt="" size="small" />
                          </s-clickable>
                        ))}
                      </s-stack>
                    ) : null}

                    {problemFor(index, "product") ? (
                      <s-text tone="critical">{problemFor(index, "product")}</s-text>
                    ) : null}

                    {/* ── A CARD'S OWN WORDS ARE A CAROUSEL FEATURE ────────────
                        Meta takes the headline and description from EACH CARD on
                        a carousel, which is why they are edited per product
                        there. A single-image ad sends the AD-LEVEL pair — one
                        headline, one description, written once above — so
                        offering a second pair here would be the same two fields
                        asked twice with only one of them sent, which is the
                        duplication this screen has been removing throughout. */}
                    {format === "carousel" ? (
                      <>
                        <CardField
                          label="Headline"
                          value={card.headline}
                          max={CARD_HEADLINE_MAX}
                          placeholder="What this product is, in a line"
                          locked={locked}
                          busy={busy === `headline:${index}`}
                          problem={problemFor(index, "headline")}
                          onChange={(value) => update(index, { headline: value })}
                          onGenerate={() => generate(index, "headline")}
                        />

                        <CardField
                          label="Description"
                          value={card.description}
                          max={CARD_DESCRIPTION_MAX}
                          placeholder="Two or three words"
                          locked={locked}
                          busy={busy === `description:${index}`}
                          problem={problemFor(index, "description")}
                          onChange={(value) => update(index, { description: value })}
                          onGenerate={() => generate(index, "description")}
                        />
                      </>
                    ) : null}

                    {/* THE LINK, READ FROM THE PRODUCT ROW AND NEVER BUILT. */}
                    <s-box padding="small-200" border="base" borderRadius="base" background="base">
                      <s-text color="subdued">
                        {product?.productUrl ?? "This product has no public link in your catalogue."}
                      </s-text>
                    </s-box>
                  </s-stack>
                </s-box>
              );
            })}
          </s-stack>
        </s-stack>
      ) : null}
    </s-stack>
  );
}

/** One card field: a label, a counter, an inline AI button, its own problem. */
function CardField({
  label,
  value,
  max,
  placeholder,
  locked,
  busy,
  problem,
  onChange,
  onGenerate,
}: {
  label: string;
  value: string;
  max: number;
  placeholder: string;
  locked: boolean;
  busy: boolean;
  problem: string | undefined;
  onChange: (value: string) => void;
  onGenerate: () => void;
}) {
  const over = charLength(value) > max;
  return (
    <s-grid gridTemplateColumns={locked ? "1fr" : "1fr auto"} gap="small-200" alignItems="start">
      <s-text-field
        label={label}
        value={value}
        disabled={locked}
        placeholder={placeholder}
        details={`${charLength(value)}/${max}`}
        error={problem ?? (over ? `${charLength(value)}/${max}` : undefined)}
        onInput={(event) => onChange(event.currentTarget.value)}
      />
      {locked ? null : (
        <s-box paddingBlockStart="large-100">
          <s-button
            variant="tertiary"
            icon="magic"
            accessibilityLabel={`Write this ${label.toLowerCase()} with AI`}
            onClick={onGenerate}
            loading={busy}
            disabled={busy}
          />
        </s-box>
      )}
    </s-grid>
  );
}
