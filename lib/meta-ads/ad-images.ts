import { META_PLACEMENTS, type MetaPlacementValue } from "../creative/placements";

// ─────────────────────────────────────────────────────────────────────────────
// THE AD'S PICTURES. **PURE — no I/O, no clock, no database.**
//
// ── ONE LOGICAL IMAGE, THREE RATIOS ──
//
// Meta shows the same ad in three shapes: the square feed, the portrait feed,
// and Stories/Reels. A merchant makes ONE creative decision and it has to hold
// in all three — so the thing they approve is the whole set, never one shape of
// it. `MetaAdImage` is that set; the bytes for each ratio are ordinary
// `creative_assets` rows pointed at by it.
//
// ── THE RATIOS ARE THE PLACEMENTS THIS PROJECT ALREADY MODELS ──
//
// `feed_square` / `feed_portrait` / `story` are 1080×1080, 1080×1350 and
// 1080×1920 — exactly 1:1, 4:5 and 9:16. So there is no second list of shapes
// here: a slot IS a placement, and `aspectRatioForPlacement` stays the one
// function that says what shape a placement wants.
//
// ── NOTHING IS CROPPED, AND THAT IS THE ARCHITECTURE, NOT A SHORTCUT ──
//
// D55: this project does no image processing, has no `sharp`, and uses the bytes
// as they came back. Three ratios are therefore three GENERATIONS, each asked of
// the provider at its own ratio — not one render sliced three ways. An upload is
// stored exactly as the merchant gave it, one file per slot they choose to fill,
// so a design they made is never re-framed by us. That is also why a slot can be
// EMPTY: filling it would mean inventing pixels, and saying "this shape is not
// provided" is the honest alternative.
//
// ── A PRODUCT PHOTO IS NOT ONE OF THESE ROWS ──
//
// The merchant's own product photo is already recorded — `AdCard.imageUrl`, the
// photo that card shows, validated against the `ShopifyProduct` row on the ad's
// own save. A second place to store it would be a second answer to the same
// question. So a scope with no approved `MetaAdImage` falls back to its card's
// product photo, and that fallback IS the "Using product photo" state.
// ─────────────────────────────────────────────────────────────────────────────

/** A ratio slot. One per placement this project models, and nothing else. */
export interface AdImageSlot {
  placement: MetaPlacementValue;
  /** "1:1" — the ratio itself, as a label. */
  label: string;
  /** "Feed", "Portrait Feed", "Stories • Reels" — where it actually appears. */
  sublabel: string;
  /** "1080×1080" — the pixels asked for. */
  size: string;
}

/**
 * The tab wording, which is about WHERE an image runs rather than its maths.
 *
 * DECLARED ABOVE THE LIST THAT READS IT. `AD_IMAGE_SLOTS` is a module-scope
 * `.map`, so a `const` below it is still in the temporal dead zone when that map
 * runs — which throws at IMPORT, before any test or page can start.
 */
const SUBLABELS: Record<string, string> = {
  feed_square: "Feed",
  feed_portrait: "Portrait Feed",
  story: "Stories • Reels",
};

/**
 * The three slots, in the order the tabs render.
 *
 * DERIVED FROM `META_PLACEMENTS`, never re-listed: the dimensions are already
 * stated once there, and a second copy would be a second answer about what
 * shape Stories is. A placement added there appears here with no edit.
 */
export const AD_IMAGE_SLOTS: readonly AdImageSlot[] = META_PLACEMENTS.map((placement) => ({
  placement: placement.value,
  label: ratioLabel(placement.width, placement.height),
  sublabel: SUBLABELS[placement.value] ?? placement.label,
  size: `${placement.width}×${placement.height}`,
}));

/** "1080×1350" → "4:5". Reduced, so the label is the ratio and not the pixels. */
function ratioLabel(width: number, height: number): string {
  const divisor = gcd(width, height);
  return `${width / divisor}:${height / divisor}`;
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

export function isAdImagePlacement(value: unknown): value is MetaPlacementValue {
  return AD_IMAGE_SLOTS.some((slot) => slot.placement === value);
}

export function slotFor(placement: string): AdImageSlot | null {
  return AD_IMAGE_SLOTS.find((slot) => slot.placement === placement) ?? null;
}

// ── what a scope's image resolves to ────────────────────────────────────────

/**
 * How a logical image got here. `product_photo` is the store's own photo,
 * COPIED into this app when the merchant chose it — the one form of a product
 * photo the launch can actually send (it needs stored bytes, not a Shopify URL).
 */
export const AD_IMAGE_SOURCE_VALUES = ["generated", "upload", "product_photo"] as const;

/**
 * THE IMAGE TYPES AN AD IMAGE MAY BE, and the types the launch will send — one
 * list, so an image the upload accepts is never one the launch then refuses.
 */
export const AD_IMAGE_SENDABLE_TYPES: readonly string[] = ["image/jpeg", "image/png", "image/webp"];
export type AdImageSource = (typeof AD_IMAGE_SOURCE_VALUES)[number];

/** One stored ratio of a logical image. */
export interface AdImageRatioView {
  placement: MetaPlacementValue;
  assetId: string;
  status: string;
  /** Null until the bytes are stored — a queued or failed ratio has none. */
  contentPath: string | null;
  failureCode: string | null;
  /**
   * The file's MEASURED pixels, when something measured them.
   *
   * The `creative_assets` row has carried these all along; they were simply
   * never surfaced. They are the ACTUAL size of the bytes a merchant uploaded,
   * which is not the same claim as `AdImageSlot.size` — that is the size this
   * shape ASKS for. Showing the asked-for size next to someone else's file
   * would be stating a dimension nobody measured, so a slot reports whichever
   * it genuinely has and says which one it is.
   *
   * Optional because a queued or failed ratio has no bytes to measure.
   */
  width?: number | null;
  height?: number | null;
}

/** One logical image: a version a merchant can approve, redo or delete. */
export interface AdImageView {
  id: string;
  source: AdImageSource;
  /** For `product_photo`: the exact store photo it was copied from. */
  sourceImageUrl?: string | null;
  approved: boolean;
  createdAt: string;
  ratios: AdImageRatioView[];
}

/**
 * ONE SCOPE — a single-image ad, or one card of a carousel.
 *
 * A carousel needs an image PER CARD, because each card is its own product and
 * Meta shows its own picture. A single-image ad has exactly one scope. Modelling
 * both as "scopes" is what lets readiness, precedence and the UI be written once
 * rather than branching on the format everywhere.
 */
export interface AdImageScope {
  /** A `ShopifyProduct._id`, or null for an ad with no product cards at all. */
  productRef: string | null;
  /** The product's own title, for the card heading. Null when it is gone. */
  productTitle: string | null;
  /** Every photo this product has, for the picker. Empty when it has none. */
  productImages: readonly string[];
  /** The photo this card is set to show, from `AdCard.imageUrl`. */
  chosenProductImage: string | null;
  /** Versions a merchant has generated or uploaded for this scope. */
  images: readonly AdImageView[];
}

export type AdImageResolution =
  | { kind: "approved"; imageId: string; source: AdImageSource }
  | { kind: "product_photo"; url: string }
  | { kind: "none" };

/**
 * WHAT THIS SCOPE'S AD WOULD ACTUALLY USE, decided in one place.
 *
 * The order is the whole rule, and it is the same one the reference reached:
 *
 *   1. AN APPROVED IMAGE WINS. Approving is the merchant saying "use this", and
 *      an explicit choice must never be silently overridden by a photo.
 *   2. OTHERWISE THE PRODUCT'S OWN PHOTO. A shop with photographs of its own
 *      products does not have to generate anything to run an ad, which is why
 *      the checklist can read 10 of 10 with nothing generated.
 *   3. OTHERWISE NOTHING, stated as nothing — never a placeholder.
 *
 * An APPROVED image with no stored ratios still wins: it is a merchant's
 * decision, and reporting it as "no image" would contradict the badge on screen.
 * Whether its ratios are usable is `adImageProblems`'s question, not this one.
 */
export function resolveScopeImage(scope: AdImageScope): AdImageResolution {
  const approved = scope.images.find((image) => image.approved);
  if (approved) {
    return { kind: "approved", imageId: approved.id, source: approved.source };
  }
  if (scope.chosenProductImage) {
    return { kind: "product_photo", url: scope.chosenProductImage };
  }
  // NO EXPLICIT PICK IS STILL A PHOTO. A card that has never been touched shows
  // the product's first image, which is what the ad would send — so readiness
  // must read it the same way rather than calling an untouched card empty.
  const first = scope.productImages[0];
  if (first) return { kind: "product_photo", url: first };
  return { kind: "none" };
}

/**
 * True when this scope has an image the launch can SEND.
 *
 * Only an approved image counts — generated, uploaded, or a product photo the
 * merchant chose and this app copied in (`product_photo`). A product photo that
 * is merely SHOWN (`resolveScopeImage` → `product_photo`, the store's URL) is
 * NOT ready: the launch sends stored bytes, never a Shopify URL, and a checklist
 * reading "10 of 10" over photos the launch cannot send is exactly how a merchant
 * came to be told Ready and then refused. `resolveScopeImage` still returns it,
 * so the screen can show the photo and offer "Use this product photo".
 */
export function isScopeReady(scope: AdImageScope): boolean {
  return resolveScopeImage(scope).kind === "approved";
}

export interface AdImageReadiness {
  ready: number;
  total: number;
  /** Every scope that has no image at all, by product title. */
  missing: string[];
  /** Nothing can run without a picture in every scope. */
  complete: boolean;
}

/**
 * HOW MANY SCOPES HAVE AN IMAGE — the "N of N products have an image" line.
 *
 * A carousel cannot proceed until every card has one, because Meta shows every
 * card: one missing picture is one blank card in a live ad, not a degraded
 * version of the same ad.
 */
export function adImageReadiness(scopes: readonly AdImageScope[]): AdImageReadiness {
  const ready = scopes.filter(isScopeReady);
  return {
    ready: ready.length,
    total: scopes.length,
    missing: scopes
      .filter((scope) => !isScopeReady(scope))
      .map((scope) => scope.productTitle ?? "This ad"),
    // AN AD WITH NO SCOPES IS NOT COMPLETE. A carousel whose products have all
    // left the catalogue has nothing to show, and reporting "0 of 0, done" would
    // be the emptiest possible all-clear.
    complete: scopes.length > 0 && ready.length === scopes.length,
  };
}

/**
 * What is wrong with an approved image, as warnings.
 *
 * NEVER BLOCKING, for the reason D61 already records: this project has never
 * made a live Meta ad call, so "Meta needs this shape" is a claim it has not
 * earned. A missing ratio is stated — the ad simply will not run in that
 * placement — and a failed one is stated as failed, so a merchant can redo it.
 */
export function adImageProblems(image: AdImageView): string[] {
  const problems: string[] = [];
  const stored = image.ratios.filter((ratio) => ratio.contentPath !== null);
  if (stored.length === 0) {
    problems.push("None of this image's shapes have been made yet.");
    return problems;
  }
  for (const slot of AD_IMAGE_SLOTS) {
    const ratio = image.ratios.find((entry) => entry.placement === slot.placement);
    if (!ratio) {
      problems.push(`No ${slot.label} version — this ad would not run in ${slot.sublabel}.`);
    } else if (ratio.status === "failed") {
      problems.push(`The ${slot.label} version could not be made. Redo it, or upload one.`);
    }
  }
  return problems;
}
