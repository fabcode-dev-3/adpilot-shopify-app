import { charLength } from "./ad-creative";
import { META_AD_FORMAT_VALUES, type MetaAdFormat } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// SINGLE IMAGE OR CAROUSEL. **PURE — no I/O, no clock, no database.**
//
// ── WHY CAROUSEL IS POSSIBLE NOW AND WAS NOT BEFORE ──
//
// `SINGLE_IMAGE_ONLY` refused this format, and the refusal was right at the
// time: a carousel needs a product catalogue with a headline, a description, an
// image and a link PER CARD, and this project had no products model, no product
// picker and one headline. Phases 2–4 built all three — `ShopifyProduct`, the
// picker, and product media — so the sentence that said "this app does not have
// that yet" has stopped being true. This is the format arriving, not the
// refusal being overridden.
//
// ── A CARD IS A REFERENCE, NOT A COPY ──
//
// A card stores the merchant's own words and a `ShopifyProduct._id`. It does
// NOT store the product's title, price, image or URL — those are read from the
// product row whenever the cards are shown or validated. Two reasons, and the
// second is the important one:
//
//   · a copy goes stale the moment the store changes, and a carousel pointing
//     at last month's price is worse than one that says the product is gone;
//   · **THE LINK CAN NEVER BE FABRICATED.** A card's URL is whatever the synced
//     product row holds and nothing else. There is no template here, no
//     `https://{shop}/products/{handle}` built from a handle — a product with no
//     usable URL produces a card problem, not a guessed link that 404s on a
//     click somebody paid for.
//
// ── ORDER IS THE ARRAY'S ORDER ──
//
// Meta shows carousel cards in the order they are sent, so the array IS the
// running order and reordering is moving an element. There is no `position`
// field to disagree with the array it lives in.
//
// ── LENGTHS ARE COUNTED IN CODE POINTS ──
//
// `charLength` from the creative module, not `.length` — D38's rule, and it is
// the same rule for the same reason: `"".length` counts UTF-16 units, so an
// emoji counts 2 and Devanagari is mis-measured. A merchant advertising in
// Hindi is exactly the shape of business this product is for.
// ─────────────────────────────────────────────────────────────────────────────

export { META_AD_FORMAT_VALUES, type MetaAdFormat };

/**
 * Meta's own published limits for a carousel card.
 *
 * Unlike the single-image lengths (D49), these are ENFORCED: a card headline
 * over the limit is refused rather than warned about, because a carousel card
 * has no room to clip gracefully — the headline is the card's whole line of
 * text. They are stated as refusals on both sides, client and server.
 */
export const CARD_HEADLINE_MAX = 45;
export const CARD_DESCRIPTION_MAX = 18;

/**
 * HOW MANY PRODUCTS EACH FORMAT ALLOWS — the format IS the count rule.
 *
 * A single-image ad advertises exactly one product; a carousel is 2–10, each a
 * swipeable card. So choosing the format is choosing how many products may be
 * selected, and the two can never disagree: the selection and the cards are the
 * same list.
 */
export const CAROUSEL_MIN_CARDS = 2;
export const CAROUSEL_MAX_CARDS = 10;
export const SINGLE_IMAGE_MAX_CARDS = 1;

/** How many products this format allows, as one answer both sides read. */
export function productLimits(format: MetaAdFormat): { min: number; max: number } {
  return format === "carousel"
    ? { min: CAROUSEL_MIN_CARDS, max: CAROUSEL_MAX_CARDS }
    : { min: 0, max: SINGLE_IMAGE_MAX_CARDS };
}

export interface AdCard {
  /** A `ShopifyProduct._id` — OURS, workspace-scoped, never a `gid://`. */
  shopifyProductRef: string;
  /** Required. The card's own line of text. */
  headline: string;
  /** Optional, and genuinely optional: an empty string is a real answer. */
  description: string;
  /**
   * WHICH OF THE PRODUCT'S OWN PHOTOS THIS CARD SHOWS.
   *
   * A SELECTION, not a copy: it must be one of the URLs on that product's row,
   * and the server checks that before it is stored — the same rule the product
   * image import follows. Null means "the product's first photo", which is what
   * a card that nobody has touched shows.
   *
   * It is stored because the CHOICE is the merchant's and nothing else records
   * it; the URL itself is still only ever one the store gave us.
   */
  imageUrl: string | null;
}

export interface AdFormatPlan {
  format: MetaAdFormat;
  /** Empty for a single-image ad. Ordered — index IS the running order. */
  cards: AdCard[];
}

export interface AdCardProblem {
  /** Which card, or null for a problem with the set as a whole. */
  index: number | null;
  field: "format" | "cards" | "product" | "image" | "headline" | "description";
  message: string;
}

/** The stored row's format fields, structurally. */
export interface StoredFormatRow {
  format?: string | null;
  cards?:
    | readonly {
        shopifyProductRef?: string | null;
        headline?: string | null;
        description?: string | null;
        imageUrl?: string | null;
      }[]
    | null;
}

export function isMetaAdFormat(value: unknown): value is MetaAdFormat {
  return typeof value === "string" && (META_AD_FORMAT_VALUES as readonly string[]).includes(value);
}

const EMPTY_PLAN: AdFormatPlan = { format: "single_image", cards: [] };

/**
 * The stored format, or the single-image default.
 *
 * AN AD WRITTEN BEFORE THIS FEATURE HAS NO FORMAT, and reads back as
 * `single_image` with no cards — which is exactly what it is. Nothing about an
 * existing ad changes, by construction rather than by a branch somebody has to
 * remember. A row whose format is unrecognised degrades the same way rather
 * than throwing: a value this app does not model is not a carousel.
 */
export function adFormatFromRow(row: StoredFormatRow | null | undefined): AdFormatPlan {
  if (!row) return EMPTY_PLAN;

  const format = isMetaAdFormat(row.format) ? row.format : "single_image";

  const cards: AdCard[] = [];
  for (const card of row.cards ?? []) {
    const ref = card?.shopifyProductRef?.trim();
    if (!ref) continue; // a card with no product is not a card
    cards.push({
      shopifyProductRef: ref,
      headline: card.headline?.trim() ?? "",
      description: card.description?.trim() ?? "",
      imageUrl: card.imageUrl?.trim() || null,
    });
  }

  // A SINGLE-IMAGE AD KEEPS AT MOST ONE. Cards left behind by a merchant who
  // built a carousel and switched back are not sent, and carrying them here
  // would make every later reader decide which one counted.
  return {
    format,
    cards: format === "carousel" ? cards : cards.slice(0, SINGLE_IMAGE_MAX_CARDS),
  };
}

/**
 * Is this set of cards sendable?
 *
 * `catalogue` maps each `ShopifyProduct._id` this workspace holds to that
 * product's own image URLs — passed in rather than read here, because this
 * module is pure and the caller has already done the workspace-scoped read. It
 * answers both questions a card raises: is this product still ours, and is this
 * picture one of ITS pictures.
 *
 * Omit it to check only what needs no catalogue (counts, lengths, duplicates),
 * which is what the editor does as you type.
 */
export type CardCatalogue = ReadonlyMap<string, readonly string[]>;

export function validateAdFormat(
  plan: AdFormatPlan,
  catalogue?: CardCatalogue,
): AdCardProblem[] {
  const problems: AdCardProblem[] = [];

  if (plan.format !== "carousel") {
    // ── A SINGLE-IMAGE AD IS EXACTLY ONE PRODUCT ────────────────────────
    //
    // ZERO IS ALSO VALID, and that is not laxness: every ad written before
    // this screen existed carries its product on the SUBJECT rather than as a
    // card, and refusing those would break ads that are already running.
    if (plan.cards.length > SINGLE_IMAGE_MAX_CARDS) {
      problems.push({
        index: null,
        field: "cards",
        message:
          "A single-image ad advertises one product. Remove the others, or switch to " +
          "Carousel to show them all.",
      });
    }
    return validateCardFields(plan, catalogue, problems);
  }

  if (plan.cards.length < CAROUSEL_MIN_CARDS) {
    problems.push({
      index: null,
      field: "cards",
      message:
        `A carousel needs at least ${CAROUSEL_MIN_CARDS} products — one product is a ` +
        "single-image ad. Add another, or switch the format back.",
    });
  }
  if (plan.cards.length > CAROUSEL_MAX_CARDS) {
    problems.push({
      index: null,
      field: "cards",
      message: `Meta shows at most ${CAROUSEL_MAX_CARDS} carousel cards. Remove some products.`,
    });
  }

  return validateCardFields(plan, catalogue, problems);
}

/**
 * The checks every card gets, whatever the format.
 *
 * Shared so a single-image ad's one card is held to the same headline limit as
 * a carousel's — the card is the same thing in both, and a rule that applied to
 * only one of them would be a rule nobody could predict.
 */
function validateCardFields(
  plan: AdFormatPlan,
  catalogue: CardCatalogue | undefined,
  problems: AdCardProblem[],
): AdCardProblem[] {
  // THE SAME PRODUCT TWICE IS A MISTAKE, NOT A FEATURE. Two identical cards
  // spend the same budget showing the same thing, and nothing on screen would
  // explain why the carousel looked repetitive.
  const seen = new Set<string>();
  plan.cards.forEach((card, index) => {
    if (seen.has(card.shopifyProductRef)) {
      problems.push({
        index,
        field: "product",
        message: "This product is already a card in this carousel. Each card is one product.",
      });
    }
    seen.add(card.shopifyProductRef);

    if (catalogue && !catalogue.has(card.shopifyProductRef)) {
      problems.push({
        index,
        field: "product",
        message:
          "This product is no longer in your synced catalogue, so this card has no image " +
          "or link. Sync your store, or remove the card.",
      });
    }

    // THE CHOSEN PICTURE MUST BE ONE OF THIS PRODUCT'S OWN. A URL from anywhere
    // else — another product, or somewhere that is not the store at all — is
    // refused rather than rendered, on the server as well as here.
    if (catalogue && card.imageUrl && catalogue.has(card.shopifyProductRef)) {
      const images = catalogue.get(card.shopifyProductRef) ?? [];
      if (!images.includes(card.imageUrl)) {
        problems.push({
          index,
          field: "image",
          message:
            "That picture is not one of this product's photos. It may have changed since " +
            "the last sync — choose another.",
        });
      }
    }

    // ── A CARD'S OWN WORDS ARE CHECKED ONLY WHERE THEY ARE SENT ───────────
    //
    // These two rules were applied to every format, and their own messages say
    // why that was wrong: they name a CAROUSEL card on an ad that may not be
    // one. A single-image ad sends the AD-LEVEL headline and description
    // (`buildObjectStorySpec` reads `creative.headline`) and never a card's, so
    // on that format this refused a field nothing would send — and, now that
    // the editor for it is a carousel control, refused it with nothing on
    // screen that could fix it. A product title over 45 characters seeds an
    // EMPTY card headline by design, which is exactly the shape that would have
    // made such an ad permanently unsavable.
    //
    // THIS ONLY EVER RELAXES: a plan that was valid before is still valid, and
    // a carousel is held to precisely the rules it was. The ad-level pair is
    // still required for a single-image ad by `validateCreative`, which is the
    // check that matches what is actually sent.
    if (plan.format === "carousel") {
      const headline = card.headline.trim();
      if (headline.length === 0) {
        problems.push({
          index,
          field: "headline",
          message: "Every carousel card needs its own headline.",
        });
      } else if (charLength(headline) > CARD_HEADLINE_MAX) {
        problems.push({
          index,
          field: "headline",
          message: `This headline is ${charLength(headline)} characters. Meta allows ${CARD_HEADLINE_MAX} on a carousel card.`,
        });
      }

      // The description is OPTIONAL — an empty one is a real answer, not a gap.
      const description = card.description.trim();
      if (description.length > 0 && charLength(description) > CARD_DESCRIPTION_MAX) {
        problems.push({
          index,
          field: "description",
          message: `This description is ${charLength(description)} characters. Meta allows ${CARD_DESCRIPTION_MAX} on a carousel card.`,
        });
      }
    }
  });

  return problems;
}

/** Move a card, returning a NEW array. Out-of-range moves are no-ops. */
export function moveCard(cards: readonly AdCard[], from: number, to: number): AdCard[] {
  if (from === to) return [...cards];
  if (from < 0 || from >= cards.length) return [...cards];
  if (to < 0 || to >= cards.length) return [...cards];
  const next = [...cards];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/**
 * What a card looks like once its product has been resolved.
 *
 * THE URL AND THE IMAGE COME FROM THE PRODUCT ROW, always. A product that is
 * gone, or one the store never gave a public URL, yields nulls — and the card
 * says so rather than showing a link nobody can follow.
 */
export interface ResolvedAdCard extends AdCard {
  productTitle: string | null;
  productUrl: string | null;
  imageUrl: string | null;
  /** Every photo this card could show. Empty when the product is gone. */
  images: string[];
  /** False when the product is no longer in the synced catalogue. */
  resolved: boolean;
}

export interface CardProductRow {
  _id: string;
  title: string;
  productUrl?: string | null;
  images: readonly { url: string }[];
}

export function resolveCards(
  cards: readonly AdCard[],
  products: readonly CardProductRow[],
): ResolvedAdCard[] {
  const byId = new Map(products.map((product) => [product._id, product]));
  return cards.map((card) => {
    const product = byId.get(card.shopifyProductRef);
    return {
      ...card,
      productTitle: product?.title ?? null,
      // NEVER BUILT, ONLY READ. See the header.
      productUrl: product?.productUrl ?? null,
      // THE CHOSEN PICTURE WHEN IT IS STILL ONE OF THE PRODUCT'S, otherwise the
      // product's first. A choice that no longer matches the catalogue falls
      // back rather than rendering a picture the store no longer serves.
      imageUrl:
        (card.imageUrl && product?.images.some((image) => image.url === card.imageUrl)
          ? card.imageUrl
          : product?.images[0]?.url) ?? null,
      /** Every photo this card could show, for the per-card chooser. */
      images: product?.images.map((image) => image.url) ?? [],
      resolved: product !== undefined,
    };
  });
}

/**
 * TURN A SET OF SELECTED PRODUCTS INTO CARDS, KEEPING WHAT WAS ALREADY WRITTEN.
 *
 * The selection and the cards are the same list — picking products IS building
 * the ad — so this runs whenever the selection changes. A product that was
 * already a card keeps its headline, description and chosen picture, in the
 * position the merchant put it; a newly selected one is appended blank; a
 * deselected one is dropped with whatever was typed on it.
 *
 * ORDER IS PRESERVED RATHER THAN RECOMPUTED, because the order is the running
 * order of the carousel and a merchant who arranged it would not expect
 * selecting a sixth product to rearrange the first five.
 */
export function cardsFromProducts(
  selected: readonly string[],
  existing: readonly AdCard[],
  /**
   * Product titles, for the FIRST headline.
   *
   * A new card opens with its product's name already in the headline, because
   * that is the true answer often enough to be worth offering and it is the
   * merchant's own wording either way — it is their product's name, from their
   * own store. They overwrite it, or press the AI button, or leave it.
   *
   * A title that does not FIT is not used: `charLength` counts code points, and
   * a name clipped mid-word is a headline nobody wrote. An over-long title
   * leaves the field empty, which is the state that asks to be filled in.
   */
  titles?: ReadonlyMap<string, string>,
): AdCard[] {
  const wanted = new Set(selected);
  const kept = existing.filter((card) => wanted.has(card.shopifyProductRef));
  const have = new Set(kept.map((card) => card.shopifyProductRef));

  const added = selected
    .filter((ref) => !have.has(ref))
    .map((ref) => {
      const title = titles?.get(ref)?.trim() ?? "";
      return {
        shopifyProductRef: ref,
        headline: title.length > 0 && charLength(title) <= CARD_HEADLINE_MAX ? title : "",
        description: "",
        imageUrl: null,
      };
    });

  return [...kept, ...added];
}
