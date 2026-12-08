import { charLength } from "../meta-ads/ad-creative";
import {
  CREATIVE_STYLES,
  renderConceptBlock,
  type CreativeConceptValue,
} from "./concepts";
import { CARD_DESCRIPTION_MAX, CARD_HEADLINE_MAX } from "../meta-ads/ad-format";

// ─────────────────────────────────────────────────────────────────────────────
// ONE CAROUSEL CARD'S DESCRIPTION. **PURE — the model call is the caller's.**
//
// Eighteen characters. That is the whole brief, and it is why this is its own
// module rather than a setting on the copy generator: nothing about drafting a
// 125-character primary text transfers to writing two words under a product
// photograph, and a shared prompt would have to apologise for both.
//
// ── ONE PRODUCT'S FACTS, AND NO OTHER'S ──
//
// The facts handed in are built from THAT CARD'S product row alone. A carousel
// is several products on one screen, so a description generated from the pooled
// facts of all ten would cheerfully put the second product's material under the
// fifth one's picture — a claim about the wrong item, which is worse than a
// bland one because it reads as specific.
//
// ── THE MODEL PROPOSES; A LENGTH IS NOT NEGOTIABLE ──
//
// A reply over the limit is REFUSED, not truncated. Cutting "Handwoven in
// Bihar" to "Handwoven in Bih" is a phrase the merchant never wrote and the
// shop cannot stand behind, and D49's one carried-over rule is that nothing is
// silently clipped. The merchant types their own instead, which on a field this
// short is a few seconds' work.
// ─────────────────────────────────────────────────────────────────────────────

export type CardCopyField = "headline" | "description";

export interface CardCopyRequest {
  field: CardCopyField;
  productTitle: string;
  /** Sentences from this ONE product's row. Never another card's. */
  productFacts: readonly string[];
  /**
   * What the SHOP is, from the store crawl — its niche and the facts that
   * describe the business.
   *
   * THIS IS WHY THE COPY IS NOT GENERIC. "Quiet strength" under a Madhubani
   * elephant is a different sentence from "Quiet strength" under a gym bench,
   * and a model told only the product's title writes the second kind. The niche
   * is also a FACT in its own right — it is what the crawl concluded the
   * business sells — so a claim tracing to it traces to the merchant's own
   * stated trade rather than to nothing.
   */
  storeFacts: readonly string[];
  /** The shop's niche, when the crawl established one. */
  niche: string | null;
  /**
   * THE AD'S OWN COPY ANGLE AND CONCEPT, when the merchant chose them.
   *
   * SHARED ACROSS THE CARDS ON PURPOSE — they are the ad's instruction, so every
   * card is written under the same angle and the carousel reads as one ad rather
   * than as ten unrelated lines.
   *
   * They steer HOW this card's facts are said. They add NOTHING a claim may
   * trace to: the fact pools above are still the only evidence, and the rules
   * below still refuse a price, a percentage or a superlative whatever angle is
   * chosen. Both optional — absent leaves the prompt byte-identical.
   */
  copyAngle?: string | null;
  concept?: string | null;
}

const LIMITS: Record<CardCopyField, number> = {
  headline: CARD_HEADLINE_MAX,
  description: CARD_DESCRIPTION_MAX,
};

export function limitFor(field: CardCopyField): number {
  return LIMITS[field];
}

export function buildCardCopyPrompt(input: CardCopyRequest): string {
  const limit = LIMITS[input.field];
  const facts = input.productFacts.length > 0 ? input.productFacts.join("\n") : "(none supplied)";
  const store =
    input.storeFacts.length > 0 ? input.storeFacts.join("\n") : "(nothing recorded about the shop)";

  const shape =
    input.field === "headline"
      ? [
          "· A line, not a sentence fragment. It is the card's whole piece of text.",
          "· Name or evoke THIS product. A headline that would fit any product in any shop is a failure.",
        ]
      : [
          "· Two or three words is usual. It sits under the picture, beside the headline.",
          "· It adds something the headline does not already say.",
        ];

  return [
    `Write ONE ${input.field} for a Meta ad card advertising: ${input.productTitle}`,
    input.niche ? `The shop sells: ${input.niche}` : "",
    "",
    "WHAT IS TRUE ABOUT THIS PRODUCT — you may use nothing else about it:",
    facts,
    "",
    "WHAT IS TRUE ABOUT THE SHOP — use this for tone and context:",
    store,
    "",
    angleBlock(input.copyAngle, input.concept),
    "RULES:",
    `· At most ${limit} characters, including spaces. This is a hard limit.`,
    ...shape,
    "· Describe THIS product only. Say nothing about the other products in the ad.",
    "· No price, no discount, no percentage, no date, no guarantee, no superlative.",
    "· No quotation marks, no emoji, no trailing full stop.",
    "· If the facts support nothing specific, describe the product plainly rather than inventing.",
    "",
    `Reply with JSON only: {"${input.field}": "..."}`,
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/**
 * The ad's angle and concept, as instruction — never as evidence.
 *
 * Rendered from the SHARED vocabulary's own labels and directives (D10), so the
 * words here and the words the copy generator uses come from one place. A card
 * with neither set renders nothing at all, which is what every card generated
 * before these existed had.
 */
function angleBlock(copyAngle: string | null | undefined, concept: string | null | undefined): string {
  const lines: string[] = [];
  const angle = CREATIVE_STYLES.find((s) => s.value === copyAngle);
  if (angle) lines.push(`· Lead with this angle: ${angle.label}.`);
  const directive = renderConceptBlock(concept as CreativeConceptValue | null | undefined);
  if (directive) {
    lines.push("· The ad's creative concept, which the picture also follows:");
    lines.push(directive);
  }
  if (lines.length === 0) return "";
  return ["HOW TO SAY IT — this steers the wording, and is NOT a fact:", ...lines, ""].join("\n");
}

export type CardDescriptionRefusal = "unreadable" | "empty" | "too_long";

export type CardDescriptionResult =
  | { ok: true; description: string }
  | { ok: false; code: CardDescriptionRefusal; message: string };

/**
 * Read the model's reply, and hold it to the limit the card enforces.
 *
 * VALIDATED, NEVER COERCED: a reply this app cannot read is a stated refusal
 * rather than an empty string quietly saved onto a card.
 */
export function parseCardCopy(text: string, field: CardCopyField): CardDescriptionResult {
  let parsed: unknown;
  try {
    // Tolerate a fenced reply, which is a formatting habit rather than a fault.
    const unfenced = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");
    parsed = JSON.parse(unfenced);
  } catch {
    return {
      ok: false,
      code: "unreadable",
      message:
        "The AI service returned something this app could not read, so nothing was changed " +
        "on this card.",
    };
  }

  const record = parsed as Record<string, unknown> | null;
  // The field it was asked for, and `description` as the older reply shape.
  const value = record?.[field] ?? record?.description;
  const description = typeof value === "string" ? value.trim() : "";

  if (description.length === 0) {
    return {
      ok: false,
      code: "empty",
      message: `The AI service returned no ${field}, so nothing was changed on this card.`,
    };
  }

  if (charLength(description) > LIMITS[field]) {
    return {
      ok: false,
      code: "too_long",
      message:
        `The AI wrote ${charLength(description)} characters and a card ${field} allows ` +
        `${LIMITS[field]}. Nothing was changed — try again, or type your own.`,
    };
  }

  return { ok: true, description };
}

/** The older single-purpose names, kept so existing callers do not move. */
export const buildCardDescriptionPrompt = (
  input: Omit<CardCopyRequest, "field" | "storeFacts" | "niche"> &
    Partial<Pick<CardCopyRequest, "storeFacts" | "niche">>,
): string =>
  buildCardCopyPrompt({
    field: "description",
    storeFacts: [],
    niche: null,
    ...input,
  });

export const parseCardDescription = (text: string): CardDescriptionResult =>
  parseCardCopy(text, "description");
