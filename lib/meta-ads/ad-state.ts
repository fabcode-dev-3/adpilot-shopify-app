// ─────────────────────────────────────────────────────────────────────────────
// THE COMPLETE CURRENT AD STATE. **PURE — no I/O, no clock, no database.**
//
// ── WHY THE REVIEW NEEDS THIS AT ALL ──
//
// The review step rendered its verdict and nothing else, so a merchant was
// asked to approve wording with no way to see what they were approving. The
// campaign's objective, the audience, the placements, the products, the
// pictures, the button and the budget were each on a screen they had already
// left. "Check this before you submit it" is not a question anyone can answer
// from a list of findings alone.
//
// ── EVERY ROW IS A STORED FACT ──
//
// Nothing here reads a platform, calls a model or measures anything. Each value
// is a row this workspace already owns, so the screen costs nothing to open
// (§3.6.5) — and a value that is absent is reported as ABSENT rather than as a
// zero or a default. `missing` is what the screen draws the gap from; a blank
// market rendered as "—" and a market of "United Kingdom" must not look alike.
//
// ── IT DECIDES NOTHING ──
//
// No readiness, no gate and no verdict is computed here. `launchRequirements`
// says what is still needed and `previewGate` / `launchReviewGate` are the
// gates; this states what IS. Two modules answering "is this ready" is how the
// screen and the launch come to disagree.
//
// ── THE EDIT LINKS ARE PART OF THE DATA ──
//
// Each section names the step that owns its fields, so a merchant reading a
// finding about the audience is one click from the audience. The reference
// reaches the same conclusion in its own launch review, where every section
// carries its own Edit.
// ─────────────────────────────────────────────────────────────────────────────

import { resolveScopeImage, type AdImageScope } from "./ad-images";

/** One labelled fact. `missing` means nothing is stored, never "zero". */
export interface AdStateRow {
  label: string;
  value: string;
  /** A second line: where the value came from, or what is absent. */
  note?: string;
  missing?: boolean;
}

/** One group of facts, and the step that owns them. */
export interface AdStateSection {
  id: "campaign" | "audience" | "ad";
  title: string;
  description: string;
  /** A path segment under the campaign's own base. Empty = the campaign page. */
  editHref: string;
  editLabel: string;
  rows: AdStateRow[];
}

/** How a card's picture got there, in the words the Ad images step uses. */
export type AdStateImageSource = "generated" | "uploaded" | "product_photo" | "none";

export interface AdStateProduct {
  /** The exact Shopify product title, or the card's position when it is gone. */
  title: string;
  headline: string;
  description: string;
  /**
   * An APP-SERVED path, or the store's own photo URL. Never a bucket URL and
   * never one built from a handle — the caller resolves it from stored rows.
   */
  imageUrl: string | null;
  source: AdStateImageSource;
  /** The product row's own link. Null when it has no public page. */
  link: string | null;
}

export interface AdState {
  sections: AdStateSection[];
  products: AdStateProduct[];
  /** True for a carousel, so the screen can say "cards" rather than "product". */
  isCarousel: boolean;
}

const NOT_SET = "Not set";

/**
 * An instant, in FIXED UTC.
 *
 * `toLocaleString()` renders differently on the server and in the browser, and
 * this project has already shipped that hydration mismatch twice — once in the
 * Meta connection panel and once under a policy verdict. A stamp both renderers
 * produce identically is the only safe kind here.
 */
function utcStamp(value: Date | null): string | null {
  if (!value || Number.isNaN(value.getTime())) return null;
  return `${value.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function text(value: string): { value: string; missing: boolean } {
  const trimmed = value.trim();
  return trimmed.length > 0
    ? { value: trimmed, missing: false }
    : { value: NOT_SET, missing: true };
}

/** `OUTCOME_TRAFFIC` → `Outcome traffic`. The stored value, made readable. */
function humanise(value: string): string {
  const spaced = value.replace(/_/g, " ").trim().toLowerCase();
  return spaced.length > 0 ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : NOT_SET;
}

export function buildAdState(input: {
  campaignName: string;
  objective: string;
  /**
   * Already formatted, because money needs a currency this module does not
   * hold — and inventing a symbol is worse than the caller passing one.
   */
  budget: string;
  /** False when no daily budget is stored, so the row reads as absent. */
  hasBudget: boolean;
  landingPageUrl: string;
  /** Resolved market names. Empty is a REFUSAL to guess, not a default. */
  markets: readonly string[];
  ageMin: number;
  ageMax: number;
  genders: string;
  advantageAudience: boolean;
  /** The sentence `describePlacements` already writes. One implementation. */
  placements: string;
  startTime: Date | null;
  endTime: Date | null;
  /** False when nothing has been saved, so the defaults are labelled as ours. */
  adSetConfigured: boolean;
  format: string;
  primaryText: string;
  headline: string;
  description: string;
  callToAction: string;
  products: readonly AdStateProduct[];
}): AdState {
  const isCarousel = input.format === "carousel";
  const audienceSource = input.adSetConfigured ? "Your ad set" : "AutoAds AI defaults";

  const campaign: AdStateSection = {
    id: "campaign",
    title: "Campaign",
    description: "What this campaign is for, what it spends, and where it sends people.",
    editHref: "",
    editLabel: "Edit the campaign",
    rows: [
      { label: "Name", ...text(input.campaignName) },
      { label: "Objective", value: humanise(input.objective) },
      {
        label: "Daily budget",
        value: input.hasBudget ? input.budget : NOT_SET,
        missing: !input.hasBudget,
        note: input.hasBudget ? "Set on the campaign, spent by the ad set." : undefined,
      },
      { label: "Sends people to", ...text(input.landingPageUrl) },
    ],
  };

  const flight = utcStamp(input.startTime);
  const ends = utcStamp(input.endTime);

  const audience: AdStateSection = {
    id: "audience",
    title: "Ad set — who sees it, where, and when",
    description: "The audience, the placements and the schedule this ad would run on.",
    editHref: "ad-set",
    editLabel: "Edit the ad set",
    rows: [
      {
        label: "Markets",
        value: input.markets.length > 0 ? input.markets.join(", ") : NOT_SET,
        // NO MARKET IS A REAL REFUSAL, not a blank. The launch will not proceed
        // without one and never invents a country, so this must not read as a
        // field somebody left tidy.
        missing: input.markets.length === 0,
        note: input.markets.length > 0 ? audienceSource : "Meta would have nowhere to show this.",
      },
      { label: "Ages", value: `${input.ageMin}–${input.ageMax}`, note: audienceSource },
      { label: "Gender", value: input.genders === "all" ? "All" : humanise(input.genders) },
      {
        label: "Advantage+ audience",
        value: input.advantageAudience ? "On" : "Off",
        note: input.advantageAudience
          ? "Meta may look beyond the targeting above."
          : "Meta stays inside the targeting above.",
      },
      { label: "Placements", value: input.placements },
      {
        label: "Schedule",
        value: flight
          ? ends
            ? `${flight} → ${ends}`
            : `From ${flight}`
          : ends
            ? `Until ${ends}`
            : "Starts when you launch it",
        note: ends ? undefined : "No end date — it runs until you stop it.",
      },
    ],
  };

  const ad: AdStateSection = {
    id: "ad",
    title: "The ad",
    description: "The words, the button and the picture a person actually sees.",
    editHref: "ad",
    editLabel: "Edit the ad",
    rows: [
      {
        label: "Format",
        value: isCarousel
          ? `Carousel — ${input.products.length} card${input.products.length === 1 ? "" : "s"}`
          : "Single image",
      },
      { label: "Primary text", ...text(input.primaryText) },
      // A CAROUSEL SENDS NEITHER AD-LEVEL FIELD — each card carries its own, and
      // reporting an empty ad-level headline as missing would name a problem
      // that does not exist for this format.
      ...(isCarousel
        ? []
        : [
            { label: "Headline", ...text(input.headline) },
            { label: "Description", ...text(input.description) },
          ]),
      { label: "Button", value: humanise(input.callToAction) },
    ],
  };

  return { sections: [campaign, audience, ad], products: [...input.products], isCarousel };
}

/**
 * THE CARDS, WITH THE PICTURE EACH ONE WOULD ACTUALLY RUN.
 *
 * `resolveScopeImage` is the ONE place precedence is decided (an approved image
 * wins, then the product's own photo, then nothing), and this reads its answer
 * rather than re-deriving one — a second precedence rule is how the review
 * screen and the launch come to show different pictures.
 *
 * The bytes' path is produced by the caller, so this module never names a route
 * and never a bucket. A stored ratio with no bytes yet yields `null`, which the
 * screen draws as an absence rather than as a broken image.
 */
export function adStateProductsFromScopes(input: {
  scopes: readonly AdImageScope[];
  /** The ad's own cards, for each card's words. Empty on a single-image ad. */
  cards: readonly { shopifyProductRef: string | null; headline: string; description: string }[];
  /** The ad-level pair, used when a card carries none. */
  headline: string;
  description: string;
  /** Product row links, keyed by `ShopifyProduct._id`. Never built from a handle. */
  linkFor: (productRef: string) => string | null;
}): AdStateProduct[] {
  return input.scopes.map((scope, index) => {
    const resolution = resolveScopeImage(scope);
    const card = input.cards[index];

    let imageUrl: string | null = null;
    let source: AdStateImageSource = "none";

    if (resolution.kind === "approved") {
      const image = scope.images.find((entry) => entry.id === resolution.imageId);
      imageUrl = image?.ratios.find((ratio) => ratio.contentPath)?.contentPath ?? null;
      source =
        resolution.source === "upload"
          ? "uploaded"
          : resolution.source === "product_photo"
            ? "product_photo"
            : "generated";
    } else if (resolution.kind === "product_photo") {
      imageUrl = resolution.url;
      source = "product_photo";
    }

    return {
      // A CARD WHOSE PRODUCT IS GONE IS NAMED BY ITS POSITION, never given an
      // invented title — the merchant needs to know which card it is.
      title: scope.productTitle ?? `Card ${index + 1}`,
      headline: card?.headline ?? input.headline,
      description: card?.description ?? input.description,
      imageUrl,
      source,
      link: scope.productRef ? input.linkFor(scope.productRef) : null,
    };
  });
}

/** What to call a card's picture, so the source is never left to be guessed. */
export function imageSourceLabel(source: AdStateImageSource): string {
  switch (source) {
    case "generated":
      return "Generated";
    case "uploaded":
      return "Uploaded";
    case "product_photo":
      return "Product photo";
    default:
      return "No image";
  }
}
