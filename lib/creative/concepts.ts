// ─────────────────────────────────────────────────────────────────────────────
// THE ONE CREATIVE VOCABULARY (decision D10).
//
// Call-to-action buttons, copy angles ("styles"), strategic creative angles
// ("concepts") and their prompt directives — shared by every creative
// generator on every platform.
//
// PORTED WITH ITS VALUES BYTE-FOR-BYTE. D10 requires exactly that, and the
// reason is in `google-adsPilot`'s own header: these values are PERSISTED
// (a stored concept on a generated asset), so a renamed value silently orphans
// every stored row. Only this header differs from the source; every constant,
// every value and every directive string below is unchanged.
//
// `validate-meta.ts` IS NOT PORTED AS A FILE — also D10. The reference had
// already merged its vocabulary into this file when the Meta module was
// removed, and re-creating a Meta-specific copy is exactly the two-lists-that-
// drift problem this project keeps refusing.
//
// THE `META_` PREFIXES STAY DROPPED. These are creative concepts, not Meta ad
// structures: `CTA_OPTIONS` values are Graph API `call_to_action` types and are
// used by the Meta ad creative in Step 6c, but the styles, concepts and
// directives are platform-neutral and drive Google copy generation too.
//
// PURE. No imports, no DB, no I/O — importable from a client component.
// ─────────────────────────────────────────────────────────────────────────────

// Supported call-to-action buttons. Labels are what the user picks in a creative
// dropdown; the values are the original Graph API `call_to_action` types and are
// LEFT ALONE because reel rows persist them — see this file's header.
export const CTA_OPTIONS = [
  { value: "SHOP_NOW", label: "Shop Now" },
  { value: "LEARN_MORE", label: "Learn More" },
  { value: "CONTACT_US", label: "Contact Us" },
  { value: "BOOK_NOW", label: "Book Now" },
  { value: "GET_QUOTE", label: "Get Quote" },
  { value: "DOWNLOAD", label: "Download" },
  { value: "SIGN_UP", label: "Sign Up" },
] as const;

export type CtaType = (typeof CTA_OPTIONS)[number]["value"];

export const CTA_VALUES = CTA_OPTIONS.map((o) => o.value) as [
  CtaType,
  ...CtaType[],
];

// Multi-product creative bounds: 2..10 products (one per card / one per shot); a
// single product uses the single-image path instead. Read by the Studio's product
// picker to cap a hero set.
export const CAROUSEL_MIN_PRODUCTS = 2;
export const CAROUSEL_MAX_PRODUCTS = 10;

// Copy angles offered by the creative generators. Centralised here (alongside the
// CTA list) so the union is shared by every creative generator rather than being
// re-declared in each.
export const CREATIVE_STYLES = [
  { value: "benefit", label: "Benefit-led" },
  { value: "urgency", label: "Urgency" },
  { value: "social_proof", label: "Social proof" },
  { value: "premium", label: "Premium" },
  { value: "playful", label: "Playful" },
] as const;

export type CreativeStyleValue = (typeof CREATIVE_STYLES)[number]["value"];

export const CREATIVE_STYLE_VALUES = CREATIVE_STYLES.map(
  (s) => s.value,
) as [CreativeStyleValue, ...CreativeStyleValue[]];

// Creative CONCEPTS — a second, orthogonal axis to the styles above. A style is a
// tone of voice (benefit-led, urgent, playful, ...); a concept is a strategic
// creative angle (room transformation, gift, price/offer, ...) sourced from the
// the PixelFex creative-strategy notes. OPTIONAL everywhere it is read: a
// caller that never picks one gets exactly today's copy, unchanged. Centralised
// here for the same reason the styles are — shared by the persisting generator,
// the ad-hoc generator, and any future picker UI, rather than re-declared in each.
export const CREATIVE_CONCEPTS = [
  { value: "room_transformation", label: "Room Transformation" },
  { value: "emotional_story", label: "Emotional Story" },
  { value: "product_showcase", label: "Product Showcase" },
  { value: "quality_detail", label: "Quality / Detail" },
  { value: "gift", label: "Gift" },
  { value: "price_offer", label: "Price / Offer" },
  { value: "ugc_style", label: "UGC Style" },
  { value: "discovery_carousel", label: "Discovery Carousel" },
  { value: "comparison", label: "Comparison / Reasons Why" },
  { value: "brand_story", label: "Brand Story" },
] as const;

export type CreativeConceptValue = (typeof CREATIVE_CONCEPTS)[number]["value"];

export const CREATIVE_CONCEPT_VALUES = CREATIVE_CONCEPTS.map(
  (c) => c.value,
) as [CreativeConceptValue, ...CreativeConceptValue[]];


/**
 * One directive block per concept. Keyed by the closed vocabulary in
 * CREATIVE_CONCEPTS above, so a new concept cannot exist in the schema without
 * prompt text to back it (a missing key is a TypeScript error, not a silent gap).
 */
export const CONCEPT_DIRECTIVES: Record<CreativeConceptValue, string> = {
  room_transformation: `CONCEPT: ROOM TRANSFORMATION
- The angle is "before → after": something is missing, then the product completes it. Frame the hook around the gap the product fills (e.g. "Something is missing.") and the payoff around what having it changes (e.g. "Turn an empty wall into something meaningful.").
- Lead with the transformation, not the object — the reader should picture their own space changing, not read a spec sheet.
- Close on a plain, direct action (e.g. "Shop Wall Art."), not a hard sell.`,

  emotional_story: `CONCEPT: EMOTIONAL STORY
- The angle is feeling, not feature: what owning this says about the buyer's home, taste or life — not what the product is made of.
- Write toward a moment: someone noticing what's missing, then the payoff of fixing it (e.g. "Your home tells your story. Make your walls say something meaningful.").
- A line like "Some places stay with you forever." is the register to aim for: warm, personal, unhurried — never a features list dressed up as a feeling.`,

  product_showcase: `CONCEPT: PRODUCT SHOWCASE
- The angle is confident, direct product presentation: name the product and its core promise plainly (e.g. "Bring [product] home.").
- Pair the hook with the concrete, checkable claims already in the product context above (material, finish, price, delivery promise) — this is the one concept where stating them plainly, not obliquely, is correct.
- Keep the tone assured rather than showy; the product itself is the argument.`,

  quality_detail: `CONCEPT: QUALITY / DETAIL
- The angle answers the buyer's real question at this price: "What am I actually getting?" Point at the tangible things that answer it — material, finish, construction, how it's packaged or delivered — using only what the product context above actually states.
- A short, confident hook carries this concept (e.g. "See the difference." / "Look closer.") — let the specifics do the persuading, not adjectives.
- Never assert a quality claim ("museum-grade", "premium finish") the product context doesn't already support.`,

  gift: `CONCEPT: GIFT
- Write for the GIVER, not the eventual owner — the giver is the one deciding to buy, so the copy must speak to their moment (a housewarming, a festival, a milestone), not to the recipient's taste.
- Open with the giver's situation or dilemma (e.g. "Looking for a meaningful gift?" / "Don't give another generic present.") rather than the product itself.
- Close on what the gift means to receive, day to day (e.g. "A gift they'll see every day."), not a generic "great gift idea".`,

  price_offer: `CONCEPT: PRICE / OFFER
- Structure the copy around the number: state the actual price, and only if the product context above gives a real original price or discount, the crossed-out comparison and the percentage saved — never invent a price, discount or "% off" the context doesn't support.
- This is a direct-response format: lead with the offer, back it with whatever practical reassurance is already in context (shipping, guarantee, delivery), and close with a plain instruction to act.
- This is one format in a mix, not the only story a product gets — do not make every variant price-led.`,

  ugc_style: `CONCEPT: UGC STYLE
- Write like a real customer talking, not a brand: first-person, casual, a little imperfect — the copy should feel native to a social feed, not like a polished advertisement.
- A register like "POV: you finally [did the thing]." or "I didn't expect it to look this good." is the target voice — surprised, personal, specific to a real moment rather than a marketing claim.
- Avoid brand-voice words ("premium", "museum-grade", "curated") entirely in this concept — a real customer wouldn't use them.`,

  discovery_carousel: `CONCEPT: DISCOVERY CAROUSEL
- The angle is choice, not a single sell: invite the reader to find the one option that's theirs among several, rather than pushing one product.
- The hook should read as a question the reader answers by looking (e.g. "Which one belongs in your home?"), and the close as a soft, open invitation (e.g. "Which one speaks to you?") — never a hard CTA.
- Each option should carry its own specific meaning or reason to want it, not a shared generic tagline repeated for every option.`,

  comparison: `CONCEPT: COMPARISON / REASONS WHY
- The angle is a short, numbered case for choosing this brand or product: a plain "why us" hook (e.g. "Why [brand]?") followed by a small set of concrete reasons drawn only from what the product/brand context above actually states — never invent a differentiator.
- Present the reasons as a clean enumerated list (e.g. "01 — ...", "02 — ...") rather than folding them into one dense sentence — the numbering is what makes the case feel decisive.
- Close on a short, confident line that ties the reasons back to the action (e.g. "Bring it home."), not a recap of the list.`,

  brand_story: `CONCEPT: BRAND STORY
- The angle is what the brand or product represents, not the transaction: heritage, craft, culture or identity, framed as something bigger than the item itself (e.g. "Some things are more than things. They're memories and stories.").
- If a brand tagline appears in the context above, treat it as the anchor this copy returns to — echo its idea rather than the product's spec sheet.
- Close by bringing the story back down to the concrete action (e.g. "Bring them home."), so the ad still ends as an ad, not just a mood piece.`,
};


/**
 * Renders the concept directive, or `""` when no concept was chosen — the whole
 * compatibility guarantee: a caller that never passes `concept` gets nothing
 * interpolated, so its prompt is unaffected by this feature existing.
 */
export function renderConceptBlock(
  concept: CreativeConceptValue | null | undefined,
): string {
  if (!concept) return "";
  return CONCEPT_DIRECTIVES[concept] ?? "";
}

/**
 * The advertising rules every creative generator should follow.
 *
 * RELOCATED from lib/creative/concepts.ts with the rest of this file. The
 * text is unchanged and platform-neutral — it is about how to write an ad, not
 * about where the ad runs — and the reel script prompt is now its only caller.
 */
export const COPY_DIRECTIVES = `WRITE ADVERTISING, NOT PRODUCT DESCRIPTIONS
- Lead with the outcome or benefit for the buyer, not the product's features.
- Primary text should sell the offer/brand promise so it works across every product in the ad; card headlines and descriptions stay product-specific.
- Use the description slot to answer an objection (shipping, returns, warranty, sizing) rather than restating the headline.
- Never write generic lifestyle filler ("find your inner peace", "elevate your space") that could apply to any unrelated product.
- Never make an unsubstantiated superlative or absolute claim ("best", "#1", "guaranteed") unless the context explicitly supports it, never fabricate urgency or scarcity, and never call out the reader's personal attributes, health, or circumstances.`;
