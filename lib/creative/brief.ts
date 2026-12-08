import {
  CTA_OPTIONS,
  CREATIVE_STYLES,
  CONCEPT_DIRECTIVES,
  COPY_DIRECTIVES,
  renderConceptBlock,
  type CreativeConceptValue,
  type CreativeStyleValue,
  type CtaType,
} from "./concepts";
import {
  RECOMMENDED_PRIMARY_TEXT_CHARS,
  RECOMMENDED_HEADLINE_CHARS,
  RECOMMENDED_DESCRIPTION_CHARS,
} from "../meta-ads/ad-creative";
import { findPlacement, DEFAULT_META_PLACEMENT, aspectRatioForPlacement } from "./placements";
import type { CreativeFacts } from "./grounding";
import { workspaceFingerprint } from "../queue/keys";
import { CARD_HEADLINE_MAX, CARD_DESCRIPTION_MAX } from "../meta-ads/ad-format";

// ─────────────────────────────────────────────────────────────────────────────
// THE CREATIVE BRIEF: what the model is told, built as data. **PURE.**
//
// One module builds BOTH prompts — the ad text and the image — from the same
// brief, because the reference project's own changelog records what happens
// otherwise: `images/script` built its prompt from the product name and price
// alone while the Creative step wrote that product's copy under a chosen
// CONCEPT, *"so a product whose copy was written as `brand_story` had its image
// generated with no idea that was the angle, and the two halves of one ad
// arrived unrelated. Nothing was broken; the ad was just incoherent."*
//
// ── THE VOCABULARY IS IMPORTED, NEVER RESTATED (D10) ──
//
// Concepts, styles, CTAs, the concept directives and `COPY_DIRECTIVES` all come
// from `./concepts.ts`. There is no second copy of any of them here, and the
// recommended character counts come from `lib/meta-ads/ad-creative.ts` — the
// module that also VALIDATES against them — so the number the model is told and
// the number the app checks cannot drift.
//
// ── IT REFUSES RATHER THAN INVENTING A SUBJECT ──
//
// Step 5's crawl, store profile and product layers are not built, so this
// project has no automatic source of facts about a merchant's business. The
// honest consequence is that the CALLER supplies the facts, and a brief with no
// subject at all is a REFUSAL — not a prompt that lets the model decide what
// the business sells. `briefProblems` is where that happens, and
// `lib/creative/grounding.ts` is the second half: whatever comes back, any
// checkable claim not traceable to a supplied fact is blocked.
//
// ── AND IT IS FINGERPRINTED PER WORKSPACE ──
//
// Tenancy invariant 6 and §3.6.3: *"two Workspaces with coincidentally
// identical facts must not share a cached answer."* `briefFingerprint` hashes
// the workspace id IN rather than prefixing it (the §3.6.3 example), so a cache
// addressed by the digest alone is still isolated.
// ─────────────────────────────────────────────────────────────────────────────

export interface CreativeBriefInput {
  workspaceId: string;
  /** The business, in the merchant's words. Used as the subject, never as a claim. */
  businessName: string;
  /** Where the ad sends people. Context for the model, validated elsewhere. */
  landingPageUrl: string | null;
  /** What is being advertised. AT LEAST ONE fact or `subject` is required. */
  facts: CreativeFacts;
  /**
   * A one-line subject the merchant typed — typically their existing headline.
   * Counts as a subject but NOT as evidence for a claim: it is what the ad is
   * about, and `grounding.ts` still checks every specific against `facts`.
   */
  subject: string | null;
  /**
   * WHAT THIS BUSINESS OFFERS, as one instruction sentence from
   * `store-grounding.ts` ("… is a SERVICE business … never tell the reader to
   * shop …"). A SENTENCE, never the business type: this module renders it and
   * cannot branch on what kind of business it is. Absent → the prompt is
   * byte-identical to before for that block.
   */
  offering?: string | null;
  concept: CreativeConceptValue | null;
  style: CreativeStyleValue | null;
  /** Restricted to the shared vocabulary; the model is told to use this one. */
  callToAction: CtaType;
  /** A `META_PLACEMENTS` value. Decides the image's shape only. */
  placement: string;
  /** How many text variants to ask for. Bounded below. */
  variantCount: number;
  /**
   * SET ONLY FOR A CAROUSEL. One entry per selected product, in no particular
   * order — the model returns cards keyed by `shopifyProductRef`, so order here
   * is never load-bearing.
   *
   * `facts` are THAT PRODUCT'S OWN, never another card's — the whole point of
   * carrying them separately from `facts.product` above, which is the SHARED
   * pool the primary text (running above every card) may draw from.
   *
   * `undefined` — not an empty array — means "not a carousel", so every brief
   * built before this field existed produces a byte-identical prompt.
   */
  cards?: CreativeCardBrief[];
  /**
   * THE CARD'S OWN PRODUCT PHOTOGRAPH, when it has one.
   *
   * Set for an image brief only. Its presence switches the provider to the
   * image-to-image model (`IMAGE_EDIT_MODEL`) — the reference's own rule — and
   * adds the product-fidelity rule to the prompt, because there is then a real
   * photograph the model must reproduce rather than reinterpret.
   */
  productImageUrl?: string | null;
  /**
   * THE AD'S CURRENT WORDS, so the picture matches the copy beside it.
   *
   * The reference hands its image path the same headline the ad carries; here
   * they are CONTEXT ONLY — nothing is ever drawn into the pixels (see
   * `buildImagePrompt`'s hard rules), so this steers the scene rather than
   * putting text in it.
   */
  adCopy?: { primaryText: string; headline: string } | null;
}

export interface CreativeCardBrief {
  /** A `ShopifyProduct._id`. Echoed back by the model so a reply can be mapped
   *  to its card without guessing from position or title. */
  shopifyProductRef: string;
  title: string;
  /** This product's own facts. Never merged with another card's. */
  facts: string[];
}

export const MIN_VARIANTS = 1;
export const MAX_VARIANTS = 5;
export const DEFAULT_VARIANTS = 3;

export type BriefProblemKind =
  | "no_subject"
  | "unknown_placement"
  | "bad_variant_count"
  | "unknown_style"
  | "unknown_concept"
  | "unknown_cta";

export interface BriefProblem {
  kind: BriefProblemKind;
  message: string;
}

/**
 * Everything wrong with this brief, at once. A non-empty list means DO NOT
 * SEND — and nothing is spent, because the refusal happens before the
 * transport's rate limit and cost reservation.
 */
export function briefProblems(input: CreativeBriefInput): BriefProblem[] {
  const problems: BriefProblem[] = [];

  const hasSubject =
    (input.subject?.trim().length ?? 0) > 0 || input.facts.product.some((f) => f.trim().length > 0);

  if (!hasSubject) {
    problems.push({
      kind: "no_subject",
      message:
        "There is nothing to write an ad about yet. Add what you are advertising — a line " +
        "of your own, or a few facts about the product or service — and this app will " +
        "write from that. It will not invent a business for you.",
    });
  }

  if (findPlacement(input.placement) === null) {
    problems.push({
      kind: "unknown_placement",
      message: "That is not a Meta placement this app generates for. Pick one from the list.",
    });
  }

  if (
    !Number.isInteger(input.variantCount) ||
    input.variantCount < MIN_VARIANTS ||
    input.variantCount > MAX_VARIANTS
  ) {
    problems.push({
      kind: "bad_variant_count",
      message: `Ask for between ${MIN_VARIANTS} and ${MAX_VARIANTS} variants.`,
    });
  }

  if (input.style !== null && !CREATIVE_STYLES.some((s) => s.value === input.style)) {
    problems.push({ kind: "unknown_style", message: "That copy style is not one this app offers." });
  }

  if (input.concept !== null && !(input.concept in CONCEPT_DIRECTIVES)) {
    problems.push({
      kind: "unknown_concept",
      message: "That creative concept is not one this app offers.",
    });
  }

  if (!CTA_OPTIONS.some((o) => o.value === input.callToAction)) {
    problems.push({
      kind: "unknown_cta",
      message: "That call-to-action is not one this app supports.",
    });
  }

  return problems;
}

export function isSendableBrief(input: CreativeBriefInput): boolean {
  return briefProblems(input).length === 0;
}

function factBlock(label: string, facts: readonly string[]): string {
  const kept = facts.map((f) => f.trim()).filter((f) => f.length > 0);
  if (kept.length === 0) return "";
  return `\n${label}\n${kept.map((f) => `- ${f}`).join("\n")}\n`;
}

function styleBlock(style: CreativeStyleValue | null): string {
  if (style === null) return "";
  const found = CREATIVE_STYLES.find((s) => s.value === style);
  return found ? `\nTONE: ${found.label}.\n` : "";
}

/**
 * The ad-text prompt.
 *
 * THE MODEL IS GIVEN NO COUNTERS TO DIVIDE AND NO ROWS TO SUM (§3.6.3). It gets
 * the merchant's own words and is asked for prose. Every number in the output is
 * therefore something it made up, which is exactly why `grounding.ts` blocks any
 * that is not in the facts above.
 *
 * The output contract is JSON — and it is validated, never coerced: the CTA is
 * fixed by the caller rather than chosen by the model, so a hallucinated
 * `call_to_action` cannot reach Meta.
 */
/**
 * THREE OPTIONS MUST BE THREE ANGLES, not one idea reworded.
 *
 * Without this the model returns near-identical lines — the same claim with the
 * adjectives moved — which is choice with no decision in it: a merchant reads
 * three, sees one, and has learned nothing about what else the copy could say.
 *
 * The angles are all GROUNDED ones: they are different things to say about the
 * SAME facts, never permission to reach for new ones. The hard rules above
 * still apply to every variant, and `checkGrounding` still refuses anything
 * that traces to nothing — this asks for variety within the evidence, and the
 * app blocks variety invented outside it.
 *
 * Asking is not a guarantee, which is why the app also refuses on OUTPUT: a run
 * that returns three rewrites of one line still produces three rows, and a
 * merchant can see for themselves that it did. Enforcing distinctness in code
 * would mean deciding two sentences "mean the same thing", which is a judgement
 * this project does not make about a merchant's own copy.
 */
/**
 * The per-product block for a carousel brief. Each product is numbered with
 * its EXACT ref so the model's reply can be mapped back to the right card
 * without guessing — `parseVariants` refuses a reply that invents a ref, omits
 * one, or duplicates one.
 */
function carouselCardsBlock(cards: readonly CreativeCardBrief[]): string {
  return [
    `THIS AD IS A CAROUSEL OF ${cards.length} PRODUCTS. Write ONE shared PRIMARY TEXT for`,
    "the whole carousel, and then write ONE CARD per product below. A card's headline",
    "and description must be true of, and only of, ITS OWN product — never a fact or a",
    "claim that belongs to a different card, and never a generic line that could belong",
    "to any of them.",
    "",
    "PRODUCTS (write exactly one card per product, each keyed by its exact ref):",
    ...cards.flatMap((card, index) => [
      `${index + 1}. ref: "${card.shopifyProductRef}" — ${card.title}`,
      ...(card.facts.length > 0
        ? ["   Facts you may use for THIS card (and nothing else about this product):",
           ...card.facts.map((fact) => `   - ${fact}`)]
        : ["   No facts are supplied for this product — do not invent any."]),
    ]),
  ].join("\n");
}

/**
 * THE CARD LIMITS, STATED WHERE THE CARDS ARE — and stated as a writing
 * instruction rather than a number in a list at the bottom of the prompt.
 *
 * ── WHY THIS BLOCK EXISTS ──
 *
 * `CARD_DESCRIPTION_MAX` is **18 characters**. That is two or three short
 * words, and a model handed "up to 18 characters" in a trailing LENGTHS
 * section overshoots it most of the time — which is exactly what happened: a
 * whole production run of carousel generations produced descriptions of 19+
 * characters, every reply was refused, and the batch retried until the
 * workspace's hourly AI budget was gone.
 *
 * Nothing downstream truncates — this project never shortens copy a merchant
 * might approve (D49 / `rsa.ts`'s rule) — so the ONLY place the limit can
 * actually be met is here, while the copy is being written. Three things make
 * that likely rather than hoped for:
 *
 *   · the budget is expressed in WORDS as well as characters, because "two or
 *     three short words" is a writing instruction and "18" is trivia;
 *   · short worked EXAMPLES are given, so the target shape is concrete;
 *   · **an empty description is named as the correct answer** when nothing
 *     fits. The field is genuinely optional (`validateAdFormat` treats `""` as
 *     a real answer), so the model always has a compliant move available and
 *     never has to choose between overshooting and inventing something shorter.
 */
function carouselCardRulesBlock(): string {
  return [
    "CARD LENGTHS — META REFUSES ANYTHING LONGER. Write inside them; do not write",
    "long copy and hope. Nothing shortens your text for you: an over-long card is",
    "thrown away whole, so count the characters as you write.",
    `- headline: ${CARD_HEADLINE_MAX} characters MAXIMUM — about six short words.`,
    `- description: ${CARD_DESCRIPTION_MAX} characters MAXIMUM — two or three short words.`,
    '  Examples that fit: "Solid oak", "Made by hand", "Seats six".',
    '- THE DESCRIPTION IS OPTIONAL. If what you want to say will not fit in',
    `  ${CARD_DESCRIPTION_MAX} characters, return "" for it. An empty description is correct and`,
    "  normal; a description one character too long is discarded.",
    "",
    "NO GENERIC FILLER. Every card must say something true of ITS OWN product,",
    "drawn from the facts listed under that product. Lines like \"For living",
    "spaces\", \"Great choice\" or \"Premium quality\" state nothing and trace to no",
    "fact — do not write them unless a fact for that product says exactly that.",
    "Use the product's own name where it helps the card read as that product's.",
  ].join("\n");
}

/**
 * The creative direction when the merchant chose none.
 *
 * A chosen Concept or Copy angle is ALWAYS the direction — those blocks render
 * above and this one does not. With neither, the honest default is the one
 * thing the brief certainly has: the products themselves and the shop's own
 * niche. It is a direction, not a new fact source — the grounding rules above
 * are unchanged and still decide what may be said.
 */
function defaultDirectionBlock(): string {
  return [
    "CREATIVE DIRECTION: none was chosen for this ad, so lead with the PRODUCT.",
    "Each card says what its own product IS, in the shop's own words, from that",
    "product's facts. The shared primary text describes what this shop sells —",
    "its niche and the set of products below — never one card's product alone.",
  ].join("\n");
}

function diversityBlock(count: number): string {
  return [
    `EACH OF THE ${count} VARIANTS MUST TAKE A DIFFERENT ANGLE on the facts above.`,
    "Pick a different one per variant, choosing only angles the facts support:",
    "- what the thing IS — the offering itself, plainly described",
    "- the PROBLEM it solves for the person reading",
    "- the BENEFIT of having it, in the reader's terms",
    "- a CAPABILITY or detail of how it is made or done",
    "- who it is FOR, when the facts say who",
    "Do not repeat a core claim or a headline concept across variants. If two",
    "variants would say the same thing, change one — and if the facts only",
    "support fewer angles than that, write fewer strong variants rather than",
    "padding with rewrites of the same one.",
  ].join("\n");
}

export function buildCopyPrompt(input: CreativeBriefInput): string {
  const conceptBlock = renderConceptBlock(input.concept);
  const carousel = Boolean(input.cards && input.cards.length > 0);

  return [
    "You are writing Meta (Facebook/Instagram) ad copy for one advertiser.",
    "",
    `ADVERTISER: ${input.businessName.trim()}`,
    input.landingPageUrl ? `LANDING PAGE: ${input.landingPageUrl}` : "",
    input.subject?.trim() ? `WHAT THIS AD IS ABOUT: ${input.subject.trim()}` : "",
    factBlock("FACTS YOU MAY USE (these are the only facts you have):", input.facts.product),
    factBlock("PUBLISHED POLICIES YOU MAY REFERENCE:", input.facts.policy),
    // WHAT THE BUSINESS IS, beside the facts that establish it — and ABOVE the
    // tone and concept, so the direction below is read as applying to it.
    input.offering?.trim()
      ? `\nWHAT THIS BUSINESS OFFERS — this decides what the ad may describe:\n${input.offering.trim()}\n`
      : "",
    carousel ? `\n${carouselCardsBlock(input.cards!)}\n` : "",
    // THE LIMITS SIT WITH THE CARDS, not in the trailing LENGTHS section — see
    // the block's own note for the run this cost.
    carousel ? `\n${carouselCardRulesBlock()}\n` : "",
    // CONCEPT AND ANGLE ARE STYLE, NEVER SUBSTANCE. A concept like a gallery
    // scene or an unboxing is a way of SAYING something; it must not become a
    // claim that the business is a gallery or sells what gets unboxed.
    input.style !== null || input.concept !== null
      ? "\nTHE TONE AND CONCEPT BELOW CHANGE HOW YOU SAY IT, NEVER WHAT THE BUSINESS OFFERS.\n" +
        "If they suggest a product, a place, a scene or an offer the facts above do not\n" +
        "support, keep the tone and ignore that part.\n"
      : "",
    styleBlock(input.style),
    conceptBlock ? `\n${conceptBlock}\n` : "",
    // A chosen angle or concept IS the direction; this only fills the gap when
    // the merchant chose neither. Carousel only — the single-image prompt is
    // unchanged.
    carousel && input.style === null && input.concept === null
      ? `\n${defaultDirectionBlock()}\n`
      : "",
    "",
    COPY_DIRECTIVES,
    "",
    "HARD RULES — copy breaking any of these is discarded by the app, not fixed:",
    "- Use ONLY the facts listed above. If a fact is not listed, you do not know it.",
    "- Never make the business appear to sell a product, category, collection or",
    "  catalogue the facts do not name, and never invent a service it does not offer.",
    "- No prices, percentages, discounts, ratings, customer counts, awards or",
    "  certifications unless they appear verbatim in the facts above.",
    "- No shipping, delivery, returns, warranty or refund claims unless they appear",
    "  in the published policies above.",
    "- No superlatives ('best', '#1'), no guarantees, no invented urgency",
    "  ('limited time', 'hurry'), no health or financial promises, and never",
    "  address the reader's personal circumstances.",
    ...(carousel
      ? [
          "- Each card's headline and description must be true of, and only of, its OWN",
          "  product — never a fact or a claim that belongs to a different card.",
        ]
      : []),
    "",
    ...(input.variantCount > 1 ? [diversityBlock(input.variantCount), ""] : []),
    "LENGTHS (Meta truncates beyond these in the feed; stay inside them):",
    `- primaryText: up to ~${RECOMMENDED_PRIMARY_TEXT_CHARS} characters`,
    // THE CARD LIMITS ARE NOT REPEATED HERE. They are a refusal, not truncation
    // guidance, and they are stated once — beside the cards — so the prompt
    // cannot end up carrying two differently worded versions of one rule.
    ...(carousel
      ? []
      : [
          `- headline: up to ~${RECOMMENDED_HEADLINE_CHARS} characters`,
          `- description: up to ~${RECOMMENDED_DESCRIPTION_CHARS} characters`,
        ]),
    "",
    carousel
      ? `Return ONLY minified JSON: {"variants":[{"primaryText":"…","cards":[{"shopifyProductRef":"…","headline":"…","description":"…"}, ...]}]}`
      : `Return ONLY minified JSON: {"variants":[{"primaryText":"…","headline":"…","description":"…"}]}`,
    carousel
      ? "Return exactly one card for EVERY product listed above, each keyed by its exact " +
        "ref — no extra cards, no missing ones, no duplicates."
      : "",
    `Return exactly ${input.variantCount} variant(s). No prose, no markdown, no code fence.`,
    "",
    `The call-to-action button is already chosen (${input.callToAction}) — do not name it.`,
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/**
 * The image prompt, built from the SAME brief as the copy — see the header for
 * the incoherence this prevents.
 *
 * NO TEXT IS BAKED INTO THE IMAGE. The reference has a whole text-baked
 * template path (`gpt-image-2`, and a tolerance constant that exists because a
 * "Shop Now" button was sliced in half by a crop). This project renders no text
 * into pixels at all: the copy lives in the ad's own fields, where Meta renders
 * it at the right size for every placement and where `grounding.ts` has already
 * checked it. A claim inside a JPEG is a claim no validator can read.
 */
export function buildImagePrompt(input: CreativeBriefInput): string {
  const placement = findPlacement(input.placement) ?? findPlacement(DEFAULT_META_PLACEMENT);
  const conceptBlock = renderConceptBlock(input.concept);
  const conditioned = Boolean(input.productImageUrl);

  return [
    // ── THE NO-TEXT RULE LEADS, AND THAT POSITION IS THE FIX ──────────────
    //
    // It was last in the HARD RULES and the model drew text anyway: a real
    // generation came back with the ad's own headline rendered into the
    // picture in garbled letterforms. The reference records exactly this
    // lesson for its own frameless rule — "diffusion models attend to tokens,
    // not logic… the classic failure mode where asking for 'no X' makes X more
    // likely" — and its fix was to LEAD with the instruction rather than trail
    // it. Same fix here, and it is stated as what the surface IS (clean) as
    // well as what it must not carry.
    "A photograph with NO text in it. No words, letters, numbers, captions, labels, logos, watermarks, signage or price tags anywhere in the frame — every surface that could carry writing is blank. The ad's own text fields carry the words; this image carries none.",
    "",
    conditioned
      ? "Re-stage the supplied product photograph as an advertising photograph for a paid social ad. Single frame, no collage."
      : "Advertising photograph for a paid social ad. Single frame, no collage.",
    "",
    input.subject?.trim() ? `SUBJECT: ${input.subject.trim()}` : "",
    factBlock("WHAT IS BEING ADVERTISED:", input.facts.product),
    // ── THE AD'S WORDS AS MOOD, NEVER AS A STRING TO RENDER ───────────────
    //
    // The copy is here so the scene answers it — a headline about a calm
    // meditation print and a picture of a neon alley are two different ads.
    // But handing a model a quoted, labelled line ("THE AD'S HEADLINE: …")
    // reads as a caption to draw, and that is precisely what came back. So it
    // is described as the MOOD to match, with the prohibition restated at the
    // point of temptation rather than left to the block above.
    input.adCopy && (input.adCopy.headline.trim() || input.adCopy.primaryText.trim())
      ? `\nMOOD TO MATCH (these are the words printed BESIDE this picture, never inside it — do not render, spell, letter or allude to them visually): ${[input.adCopy.headline.trim(), input.adCopy.primaryText.trim()].filter((line) => line.length > 0).join(" ")}\n`
      : "",
    conceptBlock ? `\nCREATIVE ANGLE\n${conceptBlock}\n` : "",
    styleBlock(input.style),
    // A chosen concept or angle IS the direction; this fills the gap when the
    // merchant chose neither, and leads with the thing the brief certainly has.
    input.concept === null && input.style === null
      ? "\nCREATIVE ANGLE\nNone was chosen, so lead with the product itself: show it plainly and attractively in a setting its own facts support, in the shop's own register. Invent no occasion, season or offer.\n"
      : "",
    // THE RESOLVED PLACEMENT'S value, never the raw input: an unrecognised
    // placement falls back to the default here, and `aspectRatioForPlacement`
    // REFUSES rather than guessing a size — so asking it about the raw value
    // would turn a graceful fallback into a thrown prompt.
    placement
      ? `\nFRAMING: composed for ${placement.label} (${placement.where}), ${aspectRatioForPlacement(placement.value)} aspect ratio. Fill the frame at that shape — do not letterbox, pad or add borders.`
      : "",
    "",
    "HARD RULES:",
    // ── THE PRODUCT-FIDELITY RULE (ported from the reference) ─────────────
    //
    // `adpilot/lib/images/creative-prompt.ts` records why this exists and why
    // it is stated POSITIVELY: Kontext is an editor whose failure mode is not
    // refusing but "improving" — given a product it will re-render, restyle or
    // simplify it, and the result advertises something the shop does not sell.
    // "Reproduce this exactly" gives the model a target; "do not change it"
    // gives it a negation to drop.
    //
    // ONLY ON THE CONDITIONED PATH. The reference makes the same distinction
    // (`withCanvasRulesTextOnly` omits it): with no supplied photograph, an
    // instruction to reproduce one is an instruction about nothing.
    ...(conditioned
      ? [
          "- Reproduce the supplied product EXACTLY as it is: identical shape, colours,",
          "  materials, markings, proportions and every detail. It is a real product being",
          "  photographed, not a reference to reinterpret — do not redesign, restyle,",
          "  recolour, simplify or substitute it, and add nothing to it and remove nothing",
          "  from it. Only the surroundings, the lighting and the camera angle may change.",
        ]
      : []),
    "- NO text, words, letters, numbers, logos, watermarks or price tags anywhere",
    "  in the image. The ad's own text fields carry the copy.",
    "- No people's faces in close-up, no recognisable brand marks, no competitor",
    "  products, no packaging copy.",
    "- Photographic and plausible. Do not depict a feature, certification or award",
    "  that is not in the facts above.",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

/**
 * Every phrase the image prompt uses to forbid rendered text.
 *
 * Exported so a test can assert the rule leads the prompt rather than trailing
 * it — position is the fix, and a regression would move it back rather than
 * delete it.
 */
export const IMAGE_NO_TEXT_LEAD = "A photograph with NO text in it.";

/**
 * A cache/provenance fingerprint for one brief, bound to its Workspace.
 *
 * Hashes the workspace id IN (not as a prefix), so the digest alone is already
 * tenant-scoped. Stored on the generated row as provenance: it answers "what
 * was this made from" without keeping the prompt itself, which would be a
 * second at-rest copy of the merchant's facts for no product reason.
 */
export function briefFingerprint(
  input: CreativeBriefInput,
  target: "copy" | "image",
): string {
  return workspaceFingerprint(input.workspaceId, [
    target,
    input.businessName.trim(),
    input.landingPageUrl ?? "",
    input.subject?.trim() ?? "",
    input.concept ?? "",
    input.style ?? "",
    // Only when present, so a brief with no offering keeps its old fingerprint.
    ...(input.offering?.trim() ? ["__offering__", input.offering.trim()] : []),
    input.callToAction,
    input.placement,
    String(input.variantCount),
    ...input.facts.product.map((f) => f.trim()),
    "__policy__",
    ...input.facts.policy.map((f) => f.trim()),
    "__cards__",
    ...(input.cards ?? []).flatMap((card) => [
      card.shopifyProductRef,
      card.title.trim(),
      ...card.facts.map((f) => f.trim()),
    ]),
  ]);
}
