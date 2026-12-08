import { CTA_VALUES, type CtaType } from "../creative/concepts";

// ─────────────────────────────────────────────────────────────────────────────
// META AD CREATIVE TEXT: VALIDATED, AND DELIBERATELY LIGHTER THAN THE RSA ONE.
//
// A Meta link ad's text has three slots, and they are not Google's:
//
//   primaryText  the body above the image — the main copy
//   headline     the bold line under the image (`link_data.name`)
//   description  the small line under the headline (`link_data.description`)
//
// ── WHY THIS DOES NOT MIRROR `lib/copy/rsa.ts`'S CHARACTER LIMITS ──
//
// Google publishes and ENFORCES exact RSA limits (30 / 90 characters), so
// `rsa.ts` refuses at those numbers and a launch that passes cannot be rejected
// for length. **Meta does not work that way.** Its published figures — around
// 125 characters of primary text, ~27–40 for a headline — are TRUNCATION
// GUIDANCE for how a feed renders, not API validation, and they differ by
// placement. The Graph API accepts far longer strings and simply shows less.
//
// So hard-coding "40" here would be inventing an enforcement Meta does not
// perform, and refusing copy Meta would have accepted. This project's rule is
// to derive from what is real or refuse — not to fabricate a precision it does
// not have. Therefore:
//
//   · EMPTINESS AND SANITY BOUNDS ARE ENFORCED (a blank headline is a broken
//     ad; a 5,000-character headline is a caller bug, not a style choice);
//   · THE RECOMMENDED LENGTHS ARE REPORTED AS **WARNINGS**, never refusals, and
//     they say they are about how the ad renders rather than whether it is
//     valid;
//   · nothing is silently truncated — the same reasoning as `rsa.ts`: a
//     merchant should be told their copy will be clipped, not discover it in a
//     live ad.
//
// A `problems` list blocks a launch. A `warnings` list never does.
//
// PURE: no I/O, no clock.
// ─────────────────────────────────────────────────────────────────────────────

/** Code POINTS, not UTF-16 units — the `rsa.ts` reasoning applies identically. */
export function charLength(text: string): number {
  return [...text].length;
}

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Meta's own published rendering guidance. WARNINGS ONLY. See the header. */
export const RECOMMENDED_PRIMARY_TEXT_CHARS = 125;
export const RECOMMENDED_HEADLINE_CHARS = 40;
export const RECOMMENDED_DESCRIPTION_CHARS = 30;

/**
 * Sanity ceilings. These are NOT Meta's limits — they are the point past which
 * an input is a bug rather than long copy, chosen generously so they never
 * refuse something a merchant plausibly meant.
 */
export const MAX_PRIMARY_TEXT_CHARS = 2_000;
export const MAX_HEADLINE_CHARS = 255;
export const MAX_DESCRIPTION_CHARS = 255;

export type CreativeField = "primaryText" | "headline" | "description";

export interface CreativeInput {
  primaryText: string;
  headline: string;
  description: string;
  /** From the shared creative vocabulary (D10). */
  callToAction: CtaType;
  /** Validated by `assertPublicHttpUrl` elsewhere; checked for presence here. */
  linkUrl: string;
  /**
   * Meta's hash for an uploaded image, when this workspace has attached one
   * (Step 6d). OPTIONAL, and its absence is a WARNING rather than a problem —
   * see `imageWarning` below.
   */
  imageHash?: string | null;
}

export type CreativeProblem =
  | { kind: "empty"; field: CreativeField }
  | { kind: "too_long"; field: CreativeField; length: number; max: number }
  | { kind: "bad_cta"; value: string }
  | { kind: "missing_link" };

export interface CreativeWarning {
  field: CreativeField | "image";
  length: number;
  recommended: number;
  message: string;
}

const LABELS: Readonly<Record<CreativeField, string>> = {
  primaryText: "Primary text",
  headline: "Headline",
  description: "Description",
};

/**
 * The missing-image warning. Step 6d.
 *
 * **A WARNING, NOT A PROBLEM, AND THAT IS DELIBERATE.** A single-image link ad
 * without an image is very likely to be refused by Meta — but this project has
 * made no live Meta ad call (register item V8), so *"Meta requires an image
 * here"* is a claim it has not verified. Turning it into a refusal would mean
 * blocking a launch on our own guess about someone else's API; turning it into
 * nothing would mean a merchant discovering it at the launch. So it is stated,
 * it says plainly that the app cannot confirm it, and it blocks nothing.
 *
 * When V8 clears and a real launch either accepts or refuses an image-less ad,
 * THIS is the one place that changes.
 */
export const MISSING_IMAGE_WARNING =
  "This ad has no image. Meta usually needs one for a single-image ad, and this app " +
  "cannot confirm whether yours will be accepted without one — generate or choose an " +
  "image to be sure. This will still be sent.";

export function describeCreativeProblem(problem: CreativeProblem): string {
  switch (problem.kind) {
    case "empty":
      return `${LABELS[problem.field]} is blank.`;
    case "too_long":
      return `${LABELS[problem.field]} is ${problem.length} characters, which is beyond what this app will send (${problem.max}).`;
    case "bad_cta":
      return `"${problem.value}" is not a call-to-action this app supports.`;
    case "missing_link":
      return "The ad has no landing page URL.";
  }
}

const SANITY_MAX: Readonly<Record<CreativeField, number>> = {
  primaryText: MAX_PRIMARY_TEXT_CHARS,
  headline: MAX_HEADLINE_CHARS,
  description: MAX_DESCRIPTION_CHARS,
};

const RECOMMENDED: Readonly<Record<CreativeField, number>> = {
  primaryText: RECOMMENDED_PRIMARY_TEXT_CHARS,
  headline: RECOMMENDED_HEADLINE_CHARS,
  description: RECOMMENDED_DESCRIPTION_CHARS,
};

export interface CreativeValidation {
  /** Non-empty blocks a launch. */
  problems: CreativeProblem[];
  /** Never blocks. About how the ad RENDERS, not whether it is valid. */
  warnings: CreativeWarning[];
}

/**
 * Every problem AND every rendering warning at once.
 *
 * All of them, not the first — a merchant fixing copy should see everything in
 * one pass rather than resubmitting repeatedly.
 */
export function validateCreative(input: CreativeInput): CreativeValidation {
  const problems: CreativeProblem[] = [];
  const warnings: CreativeWarning[] = [];

  for (const field of ["primaryText", "headline", "description"] as const) {
    const text = collapseWhitespace(input[field]);

    if (text.length === 0) {
      problems.push({ kind: "empty", field });
      continue;
    }

    const length = charLength(text);
    if (length > SANITY_MAX[field]) {
      problems.push({ kind: "too_long", field, length, max: SANITY_MAX[field] });
      continue;
    }

    if (length > RECOMMENDED[field]) {
      warnings.push({
        field,
        length,
        recommended: RECOMMENDED[field],
        message:
          `${LABELS[field]} is ${length} characters. Meta usually shows about ` +
          `${RECOMMENDED[field]} before truncating it in the feed, so the rest may be ` +
          "hidden behind a “See more”. This will still launch.",
      });
    }
  }

  if (!(CTA_VALUES as readonly string[]).includes(input.callToAction)) {
    problems.push({ kind: "bad_cta", value: String(input.callToAction) });
  }

  if (collapseWhitespace(input.linkUrl).length === 0) {
    problems.push({ kind: "missing_link" });
  }

  if (typeof input.imageHash !== "string" || input.imageHash.trim().length === 0) {
    warnings.push({
      field: "image",
      length: 0,
      recommended: 1,
      message: MISSING_IMAGE_WARNING,
    });
  }

  return { problems, warnings };
}

/** True when this creative can be sent to Meta. Warnings do not block. */
export function isSendableCreative(input: CreativeInput): boolean {
  return validateCreative(input).problems.length === 0;
}

/**
 * The `object_story_spec` Meta expects for a single-image link ad.
 *
 * Built here so the one Graph shape lives in one place, and takes the Page id
 * explicitly — a Meta ad cannot exist without a Page, and passing it in rather
 * than reading a connection keeps this module pure.
 */
export function buildObjectStorySpec(input: {
  pageId: string;
  creative: CreativeInput;
}): Record<string, unknown> {
  const creative = input.creative;
  const imageHash =
    typeof creative.imageHash === "string" && creative.imageHash.trim().length > 0
      ? creative.imageHash.trim()
      : null;

  return {
    page_id: input.pageId,
    link_data: {
      message: collapseWhitespace(creative.primaryText),
      link: creative.linkUrl,
      name: collapseWhitespace(creative.headline),
      description: collapseWhitespace(creative.description),
      call_to_action: { type: creative.callToAction },
      // OMITTED ENTIRELY when there is no attached image, rather than sent as
      // null or "": Meta treats an empty `image_hash` as a value it must
      // resolve, and a request that names a nonexistent image fails
      // differently — and less legibly — than one that names none.
      ...(imageHash ? { image_hash: imageHash } : {}),
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// THE CAROUSEL'S OWN SHAPE.
//
// ── A CAROUSEL IS NOT A SINGLE-IMAGE AD WITH MORE PRODUCTS ──
//
// Meta builds one creative with a SHARED `message` and an array of
// `child_attachments`, each card carrying its own link, headline, description
// and picture. Sending a multi-product ad through `buildObjectStorySpec` would
// produce a valid request for the WRONG ad: one product, one picture, and the
// other nine silently not there.
//
// ── EACH CARD NAMES AN `image_hash`, NEVER A URL ──
//
// The reference sends `picture: <public S3 URL>`. This project has no public
// object URLs (D56) — every asset is served through an authenticated route — so
// a card names the `image_hash` Meta returned when its bytes were uploaded,
// exactly as the single-image path already does. That is the same fact stated
// in the form this architecture can honestly produce.
//
// ── THE TOP-LEVEL `link` IS REQUIRED EVEN SO ──
//
// Meta requires a link on `link_data` with child attachments present. It is the
// FIRST CARD'S link, which is the card Meta shows first; inventing a different
// one would send people somewhere no card points at.
// ─────────────────────────────────────────────────────────────────────────────

export interface CarouselCardInput {
  /** This card's product URL, read from the product row. Never built. */
  link: string;
  /** This card's own headline. */
  name: string;
  /** Optional — an empty description is a real answer, not a gap. */
  description?: string;
  /** Meta's id for this card's uploaded image. */
  imageHash: string;
}

export function buildCarouselObjectStorySpec(input: {
  pageId: string;
  primaryText: string;
  callToAction: string;
  cards: readonly CarouselCardInput[];
}): Record<string, unknown> {
  const first = input.cards[0];

  return {
    page_id: input.pageId,
    link_data: {
      message: collapseWhitespace(input.primaryText),
      // Required by Meta alongside `child_attachments`; the first card's link.
      link: first?.link,
      child_attachments: input.cards.map((card) => ({
        link: card.link,
        name: collapseWhitespace(card.name),
        image_hash: card.imageHash,
        // OMITTED rather than sent empty, for the reason the single-image path
        // omits an absent image hash: an empty value is a value Meta must
        // resolve, and it fails less legibly than an absent key.
        ...(card.description && collapseWhitespace(card.description).length > 0
          ? { description: collapseWhitespace(card.description) }
          : {}),
      })),
      call_to_action: {
        type: input.callToAction,
        value: { link: first?.link },
      },
    },
  };
}
