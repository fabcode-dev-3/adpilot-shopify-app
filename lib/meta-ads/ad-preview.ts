import { resolveScopeImage, type AdImageScope } from "./ad-images";
import type { MetaPlacementValue } from "../creative/placements";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT THE AD WILL LOOK LIKE. **PURE — no I/O, no clock, no database.**
//
// ── IT IS A MOCKUP, NOT META'S OWN RENDER ──
//
// Every pixel here is drawn from THIS app's stored state: the copy the merchant
// saved, the picture each card resolved to, the button they chose and the link
// the product row holds. No Graph call is made to build it, which is why opening
// the screen costs nothing — and why the preview is honest about being ours: it
// is what we are about to SEND, not what Meta will show.
//
// ── ONE PLACEMENT CAN BORROW ANOTHER'S PICTURE, AND IT SAYS SO ──
//
// Reels and Stories are both 9:16, so they legitimately share one asset. A
// placement with no asset of its own falls back to the feed's and is marked
// `exact: false`, so the screen can label the substitution rather than implying
// a 1:1 image was made for Stories. An unlabelled stand-in is how a merchant
// launches believing they have artwork they do not have.
//
// ── THE CARDS ARE THE ORDER META WILL SHOW ──
//
// A carousel's preview cards are the ad's own cards, in the array's order, each
// with the picture, headline, description and LINK that card would send. So the
// strip a merchant swipes is the `child_attachments` list, not an illustration
// of one.
// ─────────────────────────────────────────────────────────────────────────────

/** A tab on the preview. Four, because Reels and Stories are shown separately. */
export interface PreviewPlacement {
  value: string;
  label: string;
  /** The stored placement whose asset this tab renders. */
  slot: MetaPlacementValue;
  ratio: string;
  /** A phone-shaped, full-bleed mockup rather than a feed post. */
  vertical: boolean;
}

export const PREVIEW_PLACEMENTS: readonly PreviewPlacement[] = [
  { value: "facebook_feed", label: "Facebook Feed", slot: "feed_square", ratio: "1:1", vertical: false },
  { value: "instagram_feed", label: "Instagram Feed", slot: "feed_portrait", ratio: "4:5", vertical: false },
  { value: "stories", label: "Stories", slot: "story", ratio: "9:16", vertical: true },
  // REELS AND STORIES SHARE ONE ASSET, and that is a fact about Meta rather
  // than a shortcut: both are 9:16 full-screen vertical.
  { value: "reels", label: "Reels", slot: "story", ratio: "9:16", vertical: true },
];

export function findPreviewPlacement(value: string): PreviewPlacement | null {
  return PREVIEW_PLACEMENTS.find((placement) => placement.value === value) ?? null;
}

/** One picture, and whether it is the asset that shape actually has. */
export interface PreviewImage {
  /** An app-served path for a stored asset, or the product's own photo URL. */
  url: string | null;
  /** False when another shape's picture is standing in for this one. */
  exact: boolean;
  /** True when this is the merchant's product photo rather than a made image. */
  productPhoto: boolean;
}

export interface PreviewCard {
  productRef: string | null;
  productTitle: string | null;
  headline: string;
  description: string;
  /** Read from the product row. Null when it has no public link. */
  link: string | null;
  /** Per placement, because a card's picture differs by shape. */
  images: Record<string, PreviewImage>;
}

export interface AdPreview {
  format: string;
  isCarousel: boolean;
  /** The Page the ad runs as. Null when none is connected. */
  pageName: string | null;
  primaryText: string;
  /** The ad-level pair. A carousel sends neither — the cards carry their own. */
  headline: string;
  description: string;
  callToAction: string;
  /** Where the button goes. The campaign's landing page. */
  linkUrl: string;
  cards: PreviewCard[];
  /** Every shape that has no asset of its own, by label. */
  substituted: string[];
}

export interface PreviewScopeInput extends AdImageScope {
  /** The card's own words, from the ad. Empty on a single-image ad. */
  headline: string;
  description: string;
  /** The product row's own link. Never built from a handle. */
  productUrl: string | null;
}

/**
 * Build the whole preview from stored state.
 *
 * `contentPathFor` turns one asset id into the path its bytes are served from —
 * the caller supplies it, so this module never names a route and never a bucket.
 */
export function buildAdPreview(input: {
  format: string;
  pageName: string | null;
  primaryText: string;
  headline: string;
  description: string;
  callToAction: string;
  linkUrl: string;
  scopes: readonly PreviewScopeInput[];
  contentPathFor: (assetId: string) => string | null;
}): AdPreview {
  const substituted = new Set<string>();

  const cards = input.scopes.map((scope) => {
    const resolution = resolveScopeImage(scope);
    const approved = scope.images.find((image) => image.approved);

    const images: Record<string, PreviewImage> = {};
    for (const placement of PREVIEW_PLACEMENTS) {
      images[placement.value] = pictureFor({
        placement,
        resolution,
        approvedRatios: approved?.ratios ?? [],
        contentPathFor: input.contentPathFor,
        onSubstitute: () => substituted.add(`${placement.label} (${placement.ratio})`),
      });
    }

    return {
      productRef: scope.productRef,
      productTitle: scope.productTitle,
      headline: scope.headline,
      description: scope.description,
      link: scope.productUrl,
      images,
    };
  });

  return {
    format: input.format,
    isCarousel: input.format === "carousel",
    pageName: input.pageName,
    primaryText: input.primaryText,
    headline: input.headline,
    description: input.description,
    callToAction: input.callToAction,
    linkUrl: input.linkUrl,
    cards,
    substituted: [...substituted],
  };
}

function pictureFor(input: {
  placement: PreviewPlacement;
  resolution: ReturnType<typeof resolveScopeImage>;
  approvedRatios: readonly { placement: string; assetId: string; contentPath: string | null }[];
  contentPathFor: (assetId: string) => string | null;
  onSubstitute: () => void;
}): PreviewImage {
  // A PRODUCT PHOTO IS ONE PICTURE FOR EVERY SHAPE. The store has one
  // photograph, not three, and saying it is "exact" for the square and a
  // substitute for Stories would be a distinction the merchant cannot act on —
  // there is no other photo to choose.
  if (input.resolution.kind === "product_photo") {
    return { url: input.resolution.url, exact: true, productPhoto: true };
  }
  if (input.resolution.kind === "none") {
    return { url: null, exact: false, productPhoto: false };
  }

  const own = input.approvedRatios.find(
    (ratio) => ratio.placement === input.placement.slot && ratio.contentPath,
  );
  if (own) {
    return {
      url: own.contentPath ?? input.contentPathFor(own.assetId),
      exact: true,
      productPhoto: false,
    };
  }

  // NO ASSET FOR THIS SHAPE. Another one stands in so the layout is not empty,
  // and the substitution is REPORTED rather than drawn silently.
  const fallback = input.approvedRatios.find((ratio) => ratio.contentPath);
  if (!fallback) return { url: null, exact: false, productPhoto: false };
  input.onSubstitute();
  return {
    url: fallback.contentPath ?? input.contentPathFor(fallback.assetId),
    exact: false,
    productPhoto: false,
  };
}

// ── the gate ────────────────────────────────────────────────────────────────

export type PreviewGate =
  | { ok: true }
  | { ok: false; reason: string; fixHref: "ad" | "ad-images" | "review" };

/**
 * MAY THIS AD BE PREVIEWED YET?
 *
 * The preview is what the launch would send, so it is only meaningful once
 * there is something to send and once this app's own check has read it. The
 * order is the order of the flow, and each refusal names the step that fixes it
 * rather than saying "not ready".
 *
 * A STALE REVIEW IS NOT A PASSED ONE. The verdict describes text that has since
 * changed, so it says nothing about what would be sent now — which is exactly
 * what a preview claims to show.
 */
export function previewGate(input: {
  adWritten: boolean;
  imagesReady: boolean;
  reviewCurrent: boolean;
  reviewStatus: string;
}): PreviewGate {
  if (!input.adWritten) {
    return {
      ok: false,
      reason: "There is no ad to preview yet — write the words first.",
      fixHref: "ad",
    };
  }
  if (!input.imagesReady) {
    return {
      ok: false,
      reason:
        "Every product in this ad needs a picture before it can be previewed — a preview " +
        "with a blank card is not what would run.",
      fixHref: "ad-images",
    };
  }
  if (!input.reviewCurrent) {
    return {
      ok: false,
      reason:
        "AutoAds AI has not checked this wording yet, or the wording has changed since it " +
        "did. Run the review, then come back.",
      fixHref: "review",
    };
  }
  // `needs_revision` BLOCKS; `manual_review` and `unknown` do not.
  //
  // The review's own rule, unchanged: only the deterministic half produces
  // blocking findings, and a reviewer's note is advice. A verdict that found
  // something blocking is the one thing that must not reach a preview presented
  // as "what will be sent".
  if (input.reviewStatus === "needs_revision") {
    return {
      ok: false,
      reason:
        "The review found something that needs fixing before this ad is sent. Fix it, " +
        "re-check, then preview.",
      fixHref: "review",
    };
  }
  return { ok: true };
}

// ── the launch gate the SERVER enforces ─────────────────────────────────────

export type LaunchReviewGate =
  | { ok: true }
  | { ok: false; code: "review_missing" | "review_stale" | "review_blocking"; reason: string };

/**
 * MAY THIS AD BE SENT TO META YET — as far as AutoAds AI's own review is concerned?
 *
 * ── WHY THIS IS NOT `previewGate` ──
 *
 * `previewGate` decides what a SCREEN renders, and a screen is not a gate: a
 * `POST` to the launch route reaches the queue without any page having been
 * loaded. So the same rule is stated once, here, and applied by the route —
 * where it is a refusal rather than a layout.
 *
 * ── THREE STATES, AND ONLY ONE OF THEM PASSES ──
 *
 *   unreviewed → refused. Not because the ad is bad, but because nothing has
 *                read it, and this step exists precisely so something does.
 *   stale      → refused. A verdict about text that has since changed is not a
 *                verdict about what would be sent, and `passed` is the reading
 *                a merchant would take from it.
 *   current    → passes, unless the review found something BLOCKING.
 *
 * ── A WARNING NEVER BLOCKS, AND NEITHER DOES A REVIEWER'S NOTE ──
 *
 * The review's own rule, unchanged and deliberately not re-derived here: only
 * the deterministic half produces blocking findings, so `manual_review` (the
 * written reviewer could not run, or left notes) and `unknown` both pass. A
 * model's opinion is advice, and a human may always override advice about their
 * own words. `needs_revision` is the one status that means a deterministic
 * check refused, and that is the one this stops.
 *
 * IT SAYS NOTHING ABOUT META. Meta reviews an ad after it is submitted; this is
 * AutoAds AI refusing to submit something its own checks refused.
 */
export function launchReviewGate(input: {
  /** `unreviewed` | `current` | `stale`. */
  reviewFreshness: string;
  /** `unknown` | `passed` | `needs_revision` | `manual_review`. */
  reviewStatus: string;
}): LaunchReviewGate {
  if (input.reviewFreshness === "unreviewed") {
    return {
      ok: false,
      code: "review_missing",
      reason:
        "AutoAds AI has not checked this ad's wording yet. Run the review on the Review step, " +
        "then launch. Nothing has been created on Meta.",
    };
  }
  if (input.reviewFreshness !== "current") {
    return {
      ok: false,
      code: "review_stale",
      reason:
        "This ad has been edited since it was last reviewed, so the stored result describes " +
        "text that is no longer here. Run the review again, then launch. Nothing has been " +
        "created on Meta.",
    };
  }
  if (input.reviewStatus === "needs_revision") {
    return {
      ok: false,
      code: "review_blocking",
      reason:
        "The review found something that needs fixing before this ad is sent. Fix it and " +
        "re-check on the Review step. Nothing has been created on Meta.",
    };
  }
  return { ok: true };
}

// ── the requirements list ───────────────────────────────────────────────────

/** The step that owns a requirement, so a failed one can link to its fix. */
export type LaunchArea = "connection" | "campaign" | "ad_set" | "ad" | "ad_images" | "review";

export interface LaunchRequirement {
  /** Which step fixes it. Presentation only — no gate reads it. */
  area: LaunchArea;
  label: string;
  /** False is a REFUSAL when `blocking`; otherwise it is a note. */
  passed: boolean;
  detail: string;
  /** Only a blocking failure stops the launch. */
  blocking: boolean;
}

/**
 * WHAT THIS CAMPAIGN STILL NEEDS — from stored state, and nothing else.
 *
 * ── IT IS NOT THE LAUNCH GATE, IT IS WHAT THE GATE WILL SAY ──
 *
 * The real gate is the server: `checkMetaLaunch` asks Meta to validate the
 * campaign and the creative, and the launch route refuses on its own terms. This
 * list is what a merchant can see and act on BEFORE spending that check — every
 * row is a stored fact, so opening the screen costs nothing.
 *
 * ── A MISSING PICTURE IS BLOCKING, AND STAYS BLOCKING ──
 *
 * Meta shows every carousel card. One card with no picture is one blank card in
 * a live ad, so it is a refusal here and a refusal in the resolver — never a
 * card quietly dropped, and never another card's picture standing in for it.
 *
 * ── THE REVIEW IS ADVISORY, DELIBERATELY ──
 *
 * The same rule the review itself follows: a reviewer's note is advice, and only
 * a blocking finding stops an ad. It is listed so it is visible, and it does not
 * gate — a human may always override what a model thought.
 */
export function launchRequirements(input: {
  format: string;
  cardCount: number;
  imagesReady: boolean;
  imagesMissing: readonly string[];
  cardsMissingHeadline: readonly string[];
  primaryText: string;
  headline: string;
  hasPage: boolean;
  hasAdAccount: boolean;
  adSetConfigured: boolean;
  countries: readonly string[];
  budgetDailyMicros: number;
  reviewCurrent: boolean;
  reviewStatus: string;
}): LaunchRequirement[] {
  const carousel = input.format === "carousel";
  const rows: LaunchRequirement[] = [];

  rows.push({
    area: "connection",
    label: "Facebook Page",
    passed: input.hasPage,
    detail: input.hasPage
      ? "Page selected"
      : "No Page selected — a Meta ad runs from a Page.",
    blocking: true,
  });

  rows.push({
    area: "connection",
    label: "Meta ad account",
    passed: input.hasAdAccount,
    detail: input.hasAdAccount ? "Ad account selected" : "No ad account selected.",
    blocking: true,
  });

  rows.push({
    area: "ad_set",
    label: "Audience",
    passed: input.countries.length > 0,
    detail:
      input.countries.length > 0
        ? `${input.adSetConfigured ? "Your ad set" : "AutoAds AI defaults"} — ${input.countries.join(", ")}`
        : "No market set, so Meta would have nowhere to show this.",
    blocking: true,
  });

  rows.push({
    area: "campaign",
    label: "Budget",
    passed: input.budgetDailyMicros > 0,
    detail:
      input.budgetDailyMicros > 0
        ? "A daily budget is set on the campaign."
        : "No daily budget set.",
    blocking: true,
  });

  rows.push({
    area: "ad",
    label: "Primary text",
    passed: input.primaryText.trim().length > 0,
    detail:
      input.primaryText.trim().length > 0 ? "Written" : "The ad has no primary text.",
    blocking: true,
  });

  // A CAROUSEL TAKES ITS HEADLINE FROM EACH CARD, so the ad-level one is not
  // required there — and requiring it would demand a field nothing sends.
  rows.push(
    carousel
      ? {
          area: "ad",
          label: "Card headlines",
          passed: input.cardsMissingHeadline.length === 0,
          detail:
            input.cardsMissingHeadline.length === 0
              ? `All ${input.cardCount} cards have a headline`
              : `${input.cardsMissingHeadline.length} of ${input.cardCount} cards need a headline: ${input.cardsMissingHeadline.join(", ")}`,
          blocking: true,
        }
      : {
          area: "ad",
          label: "Headline",
          passed: input.headline.trim().length > 0,
          detail: input.headline.trim().length > 0 ? "Written" : "The ad has no headline.",
          blocking: true,
        },
  );

  rows.push({
    area: "ad_images",
    label: carousel ? "Product images" : "Ad image",
    passed: input.imagesReady,
    detail: input.imagesReady
      ? carousel
        ? `All ${input.cardCount} products have an image`
        : "An image is attached"
      : `${input.imagesMissing.length} still needs an image: ${input.imagesMissing.join(", ")}`,
    blocking: true,
  });

  rows.push({
    area: "review",
    label: "AutoAds AI review",
    passed: input.reviewCurrent && input.reviewStatus !== "needs_revision",
    detail: !input.reviewCurrent
      ? "Not checked since the wording last changed."
      : input.reviewStatus === "needs_revision"
        ? "The review found something that needs fixing."
        : input.reviewStatus === "passed"
          ? "No blocking issues found"
          : "Checked — a reviewer left notes worth reading.",
    // ADVISORY. Only the review's own blocking findings stop an ad, and the
    // preview gate already refuses those before this screen renders.
    blocking: false,
  });

  return rows;
}

export function blockingRequirements(rows: readonly LaunchRequirement[]): LaunchRequirement[] {
  return rows.filter((row) => row.blocking && !row.passed);
}
