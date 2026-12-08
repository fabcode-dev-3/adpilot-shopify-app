// ─────────────────────────────────────────────────────────────────────────────
// WHAT AN AD IS ADVERTISING. **PURE — no I/O, no clock.**
//
// ── WHY THIS IS A FIELD AND NOT AN INFERENCE ──
//
// Before this, the copy generator derived its subject from the crawl's niche or
// from whatever was already in the headline. That works for a business that
// sells one thing and is a guess for a shop with four hundred products — and a
// guess is exactly what the grounding layer then blocks every specific claim
// about, because nothing traces to a particular item. Naming the subject turns
// that guess into a fact the merchant supplied.
//
// ── `unspecified` IS FIRST-CLASS, AND IT IS THE DEFAULT ──
//
// Every ad written before this phase has no subject, and every ad written after
// it may legitimately decline to name one. `unspecified` means "derive it the
// way you always did" — so the existing service and custom-product paths keep
// working BY CONSTRUCTION rather than by a branch somebody has to remember.
// A test pins that a row with no subject produces the byte-identical brief.
//
// ── THE SELECTION REFERENCES OUR ROW, NOT SHOPIFY'S ID ──
//
// `shopifyProductRef` is a `ShopifyProduct._id`. It is deliberately NOT the
// `gid://shopify/Product/…`, for two reasons that both matter:
//
//   · OUR id is workspace-scoped. A raw Shopify id is unique within a store and
//     NOT across stores, so a selection keyed on one would be ambiguous the
//     moment two workspaces connect the same shop;
//   · OUR id SURVIVES A RE-SYNC. Phase 2's upsert is filtered on
//     `{workspaceId, shopifyProductId}`, so an unchanged product keeps its row
//     and its `_id` — which is the property that makes a selection outlive the
//     next catalogue read. That is tested in `shopify-product-sync.test.ts`
//     and it is the one thing this phase must not break.
// ─────────────────────────────────────────────────────────────────────────────

export const AD_SUBJECT_KIND_VALUES = [
  /** Nothing chosen. The pre-phase-3 behaviour, and still the default. */
  "unspecified",
  /** A row in this workspace's synced Shopify catalogue. */
  "shopify_product",
  /** Something the merchant sells that is not in a connected store. */
  "custom_product",
  /** Work performed rather than an item shipped. */
  "service",
] as const;

export type AdSubjectKind = (typeof AD_SUBJECT_KIND_VALUES)[number];

export function isAdSubjectKind(value: unknown): value is AdSubjectKind {
  return (
    typeof value === "string" &&
    (AD_SUBJECT_KIND_VALUES as readonly string[]).includes(value)
  );
}

export interface AdSubject {
  kind: AdSubjectKind;
  /** Set only for `shopify_product`. A `ShopifyProduct._id`. */
  shopifyProductRef: string | null;
  /** The merchant's own words, for `custom_product` and `service`. */
  label: string | null;
}

export const EMPTY_SUBJECT: AdSubject = {
  kind: "unspecified",
  shopifyProductRef: null,
  label: null,
};

/** The stored row's subject fields, structurally. */
export interface StoredSubjectRow {
  subjectKind?: string | null;
  shopifyProductRef?: string | null;
  subjectLabel?: string | null;
}

export function subjectFromRow(row: StoredSubjectRow | null | undefined): AdSubject {
  if (!row) return EMPTY_SUBJECT;

  const kind = isAdSubjectKind(row.subjectKind) ? row.subjectKind : "unspecified";
  return {
    kind,
    // ONLY A SHOPIFY SUBJECT CARRIES A PRODUCT REFERENCE. A row that changed
    // kind without clearing it would otherwise keep pointing at a product the
    // merchant is no longer advertising.
    shopifyProductRef: kind === "shopify_product" ? nonEmpty(row.shopifyProductRef) : null,
    label: kind === "custom_product" || kind === "service" ? nonEmpty(row.subjectLabel) : null,
  };
}

function nonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

export interface SubjectProblem {
  field: "shopifyProductRef" | "subjectLabel";
  message: string;
}

/**
 * THE SELECTED PRODUCTS ARE THE SUBJECT.
 *
 * A merchant chooses products in the format panel, which writes CARDS — it has
 * no separate "which product is this ad about" control, because the selection
 * already answers that. So on a save that carries cards, the first of them IS
 * the subject: for a single-image ad that is its only product, and for a
 * carousel it is the card Meta shows first.
 *
 * THIS EXISTS BECAUSE THE TWO COULD DISAGREE, AND DID. The editor sends the
 * subject it loaded with and the cards the merchant just picked, so a fresh ad
 * sent `shopify_product` with a NULL product reference the moment anything was
 * selected — and `validateSubject` refused the whole save with "choose which
 * product this ad is for" while a product was plainly selected on screen.
 * Deriving it here, before the subject is validated, is what makes the two
 * halves of one decision agree.
 *
 * The card's reference has already been checked against this workspace's
 * catalogue by the caller, so nothing unverified is promoted (invariant 3).
 */
export function subjectForSave(
  input: { subjectKind: string; shopifyProductRef: string | null; subjectLabel: string | null },
  cards: readonly { shopifyProductRef: string }[],
): AdSubject {
  if (cards.length > 0) {
    return subjectFromRow({
      subjectKind: "shopify_product",
      shopifyProductRef: cards[0].shopifyProductRef,
      // The label belongs to a custom product or a service; a Shopify ad reads
      // its name from the product row, so carrying one would be a second title.
      subjectLabel: null,
    });
  }
  return subjectFromRow(input);
}

/**
 * Is this subject storable?
 *
 * REFUSES RATHER THAN REPAIRING. A `shopify_product` with no product chosen is
 * a half-made decision, and storing it would leave the generator reading a kind
 * it cannot act on — it would silently fall back to the derived subject and the
 * merchant would never learn their choice had not taken.
 *
 * A blank LABEL is not a problem: "custom product" with no name is a real
 * state, and it still tells the generator this is a product rather than a
 * service, which is more than `unspecified` says.
 */
export function validateSubject(subject: AdSubject): SubjectProblem[] {
  const problems: SubjectProblem[] = [];
  if (subject.kind === "shopify_product" && !subject.shopifyProductRef) {
    problems.push({
      field: "shopifyProductRef",
      message: "Choose which product this ad is for, or pick a different option.",
    });
  }
  return problems;
}

/** The product fields a subject needs from a stored row. Structural. */
export interface SubjectProductRow {
  _id: string;
  title: string;
  description?: string | null;
  priceMinMicros?: number | null;
  priceMaxMicros?: number | null;
  currencyCode?: string | null;
  productUrl?: string | null;
}

export interface SubjectGrounding {
  /** What the copy should be about. Null means "derive it as before". */
  subject: string | null;
  /**
   * Facts the grounding checker may trace a claim to.
   *
   * THESE ARE THE MERCHANT'S OWN LISTINGS, read from their own store under an
   * authorization they granted — the same standing as the crawl's extracted
   * products, which already feed this pool. Nothing here is invented: every
   * sentence restates a field Shopify returned.
   */
  productFacts: string[];
}

/**
 * Turn a chosen subject into a subject line and facts for the creative brief.
 *
 * RETURNS NULL WHEN THERE IS NOTHING TO ADD, which is what keeps the existing
 * paths byte-identical: `unspecified`, and a labelled kind with no label, both
 * leave the brief exactly as it was.
 */
export function subjectGrounding(
  subject: AdSubject,
  product: SubjectProductRow | null,
): SubjectGrounding | null {
  if (subject.kind === "shopify_product") {
    // THE REFERENCE WITHOUT THE ROW ADDS NOTHING. A product deleted from the
    // store between the selection and the generation must not become a subject
    // built from an id — that would be a claim about an item nobody can read.
    if (!product) return null;

    const facts: string[] = [`${product.title} is a product this shop sells.`];

    const description = product.description?.trim();
    if (description) {
      // The merchant's own description, as the store states it. Trimmed to a
      // sentence's worth so one long listing cannot crowd out every other fact.
      facts.push(`${product.title}: ${description.slice(0, 400)}`);
    }

    const price = priceSentence(product);
    if (price) facts.push(price);

    return { subject: product.title, productFacts: facts };
  }

  if (subject.kind === "custom_product" || subject.kind === "service") {
    if (!subject.label) return null;
    return {
      subject: subject.label,
      // A LABEL IS NOT A FACT. It is what the ad is ABOUT; it says nothing the
      // grounding checker may trace a specific claim to, and treating it as
      // evidence would let a merchant's own headline license itself.
      productFacts: [],
    };
  }

  return null;
}

/**
 * WHAT A CAROUSEL IS ABOUT: EVERY SELECTED PRODUCT, NOT JUST THE FIRST.
 *
 * The shared primary text runs above all the cards, so it has to be true of the
 * set. Grounding it on the subject alone — which is the FIRST card — gave the
 * model one product's facts and a shop's niche, and anything it then said about
 * the rest traced to nothing: either blocked by `checkGrounding`, or true only
 * of card one and wrong above the others.
 *
 * Every fact here is `subjectGrounding`'s own output, product by product, so
 * there is ONE implementation of what a product contributes and nothing is
 * invented — each sentence restates a field Shopify returned. The titles in the
 * subject line are the merchant's own, read from their catalogue.
 *
 * RETURNS NULL WHEN NOT ONE PRODUCT RESOLVES. A carousel whose products have all
 * left the catalogue has nothing to write from, and the caller refuses rather
 * than falling back to the shop's niche — which would be exactly the generic copy
 * this exists to prevent.
 */
export function carouselGrounding(
  products: readonly (SubjectProductRow | null)[],
): SubjectGrounding | null {
  const facts: string[] = [];
  const titles: string[] = [];

  for (const product of products) {
    // A CARD WHOSE PRODUCT IS GONE IS SKIPPED, NOT GUESSED AT. The others still
    // ground the copy; the missing one simply contributes nothing.
    if (!product) continue;
    const one = subjectGrounding(
      { kind: "shopify_product", shopifyProductRef: product._id, label: null },
      product,
    );
    if (!one) continue;
    titles.push(product.title);
    // EVERY FACT, NOT A SAMPLE. A first version kept two per card and dropped
    // the PRICE, which is the fact copy is most likely to state — and a claim
    // with no fact behind it is one `checkGrounding` blocks, so trimming here
    // would show up as the generator refusing its own true sentences. The total
    // needs no cap of its own: `subjectGrounding` gives at most three short
    // facts per product and `CAROUSEL_MAX_CARDS` already bounds the cards.
    facts.push(...one.productFacts);
  }

  if (titles.length === 0) return null;

  return {
    // NAMES THE SET, so the model writes one line above all of them rather than
    // an ad for whichever product happened to be first.
    subject:
      titles.length === 1
        ? titles[0]
        : `a carousel of ${titles.length} products from this shop: ${titles.join(", ")}`,
    productFacts: facts,
  };
}

/**
 * The price, as a sentence, or null.
 *
 * NO CURRENCY SYMBOL IS INVENTED — the same rule `buildStoreGrounding` follows.
 * The code is stated when the store gave one, and omitted when it did not.
 */
function priceSentence(product: SubjectProductRow): string | null {
  const min = product.priceMinMicros;
  const max = product.priceMaxMicros;
  if (typeof min !== "number") return null;

  const currency = product.currencyCode ? `${product.currencyCode} ` : "";
  const low = formatMicros(min);

  if (typeof max === "number" && max !== min) {
    return `${product.title} is listed from ${currency}${low} to ${currency}${formatMicros(max)}.`;
  }
  return `${product.title} is listed at ${currency}${low}.`;
}

function formatMicros(micros: number): string {
  const whole = Math.floor(micros / 1_000_000);
  const fraction = Math.round((micros % 1_000_000) / 10_000);
  return fraction === 0 ? String(whole) : `${whole}.${String(fraction).padStart(2, "0")}`;
}
