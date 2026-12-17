import {
  META_VERTICAL_POSITIONS,
  countPlacements,
  positionsFieldFor,
  type MetaPlacementSpec,
} from "./placements";
import { ratioValue, type ImageAspectRatio } from "../creative/placements";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT AN IMAGE HAS TO BE FOR THIS AD. **PURE — no network, no storage read.**
//
// Step 6d generates an image and records its ratio, its content type and its
// byte size; Step 6f let a merchant choose the placements it will be shown in.
// Until now nothing compared the two — 6f could only emit a standing
// `vertical_asset` note saying Stories and Reels are 9:16, with no way to know
// whether the attached image actually was.
//
// ── EVERY FINDING HERE IS A WARNING. NOTHING BLOCKS. ──
//
// D61's reasoning, unchanged and now applied to the whole media surface: **this
// project has never made a live Meta ad call (V8)**, so "Meta will refuse a
// 2 MB PNG" and "Meta will refuse a square image in Reels" are claims it has
// not verified. Refusing would block a launch on our own guess about someone
// else's API. Saying nothing would let a merchant discover a letterboxed ad
// from their own dashboard. So each one is stated, says plainly what it is
// based on, and blocks nothing — and when V8 clears, THIS is the file that
// changes.
//
// The single exception is an image whose bytes were never stored: that is not a
// judgement about Meta, it is this app knowing its own row is incomplete.
//
// ── CAROUSEL AND DYNAMIC CREATIVE ARE NOT MODELLED, AND THAT IS A REFUSAL ──
//
// The reference resolves three ad formats from how many PRODUCTS a merchant
// ticked: one card is a single image, two or more is a carousel, and Dynamic
// Creative feeds Meta every headline at once. All three need a products model —
// each card carries its own headline, description, image and link. **This
// project has no `Product` collection, no product picker and one headline**, so
// there is nothing to build a second card out of. Offering the format and then
// sending one card would be the same class of failure D47 refuses: a setting
// accepted by Meta that quietly does something other than what it says.
//
// `SINGLE_IMAGE_ONLY` is the sentence that says so, and it blames this app.
// ─────────────────────────────────────────────────────────────────────────────

/** The formats Meta accepts for a single-image link ad, as this app sends them. */
export const SUPPORTED_IMAGE_TYPES: readonly string[] = ["image/jpeg", "image/png"];

/**
 * A generous ceiling, and generous ON PURPOSE.
 *
 * Meta documents about 30 MB for an ad image. This is not enforced as a
 * refusal (see the header) and exists to catch a row that is obviously wrong —
 * a 200 MB "image" is a bug in this app's own pipeline, not a merchant's
 * choice.
 */
export const MAX_IMAGE_BYTES = 30 * 1024 * 1024;

/** Meta's published minimum for a feed image, and a warning rather than a gate. */
export const MIN_IMAGE_BYTES = 1024;

/**
 * ── WHAT THIS NOTE SAYS NOW, AND WHY IT CHANGED ──
 *
 * It used to refuse carousels too, and the reason it gave was accurate: a
 * carousel needs a product catalogue with a headline, an image and a link per
 * card, and this project had no products model, no picker and one headline.
 * Phases 2–4 built all three, so that sentence stopped being true and the
 * format shipped. The refusal was not overridden — its premise expired.
 *
 * DYNAMIC CREATIVE IS STILL REFUSED, and still for a stated reason of our own:
 * it hands Meta every headline and primary text and lets it test combinations,
 * which needs an ad-level variant model this project has not designed. Offering
 * it and sending only the first would be exactly the failure D47 refuses — a
 * setting Meta accepts that quietly does something other than what it says.
 */
export const SINGLE_IMAGE_ONLY =
  "AutoAds AI builds single-image and carousel ads. Dynamic Creative needs a variant model " +
  "this app does not have yet — this is a limitation here, not something your Meta " +
  "account is missing.";

/** The image as the `creative_assets` row records it. No bytes, ever. */
export interface AdMediaInput {
  /** `queued` | `ready` | `attached` | `failed`, from the asset row. */
  status: string;
  /** The ratio it was GENERATED at, e.g. `"1:1"`. Null for an imported photo. */
  aspectRatio: string | null;
  /**
   * The pixels it actually has, read from the file's own header when the bytes
   * were stored. Null when nothing measured them.
   */
  width: number | null;
  height: number | null;
  contentType: string | null;
  byteSize: number | null;
  /** Meta's hash, present only once the image has been uploaded to the account. */
  metaImageHash: string | null;
}

interface ResolvedShape {
  /** width ÷ height, the same scale `ratioValue` produces. */
  value: number;
  /** How to say it to a merchant. */
  label: string;
  /** True when this came from the pixels rather than from a request. */
  measured: boolean;
}

/**
 * WHAT SHAPE THIS IMAGE IS, AND HOW WELL WE KNOW IT.
 *
 * The measurement wins when there is one: it is the file's own header, where the
 * asked-for ratio is a request the generator may have rounded. The asked-for
 * ratio is the fallback, which is what a generated image has always had. Neither
 * is available for an old imported row, and that is what `unknown_ratio` is for.
 *
 * A measured shape is described in PIXELS (`1200 × 800`) rather than reduced to
 * a ratio: a 3:2 photograph is not one of the handful of ratios this app models,
 * and rounding it to the nearest one would put a shape on screen the image does
 * not have.
 */
function resolveShape(media: AdMediaInput): ResolvedShape | null {
  const { width, height } = media;
  if (
    typeof width === "number" &&
    typeof height === "number" &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    return { value: width / height, label: `${width} × ${height}`, measured: true };
  }

  const asked = media.aspectRatio ? safeRatioValue(media.aspectRatio) : null;
  if (asked === null || !(asked > 0)) return null;
  return { value: asked, label: media.aspectRatio as string, measured: false };
}

export type AdMediaWarningKind =
  | "no_image"
  | "not_uploaded"
  | "unsupported_type"
  | "suspicious_size"
  | "unknown_ratio"
  | "vertical_mismatch"
  | "square_in_feed";

export interface AdMediaWarning {
  kind: AdMediaWarningKind;
  message: string;
}

export interface AdMediaVerdict {
  /** Every one of these is advisory. See the header. */
  warnings: AdMediaWarning[];
  /** True when an uploaded image will actually reach the ad. */
  willSendImage: boolean;
}

/**
 * Check the chosen image against the ad set's placements.
 *
 * `placements` comes from the AD SET (Step 6f), which is the level that decides
 * where an ad may appear — so this is the one place the two halves of the
 * creative meet, and it is why the check lives at the Ad and not on the asset.
 */
export function checkAdMedia(
  media: AdMediaInput | null,
  placements: MetaPlacementSpec | null | undefined,
): AdMediaVerdict {
  const warnings: AdMediaWarning[] = [];

  if (!media) {
    return {
      warnings: [
        {
          kind: "no_image",
          message:
            "This ad has no image. Meta usually needs one for a single-image ad, and this " +
            "app cannot confirm whether yours will be accepted without one. It will still " +
            "be sent.",
        },
      ],
      willSendImage: false,
    };
  }

  const hash = (media.metaImageHash ?? "").trim();
  const willSendImage = hash.length > 0;

  // NOT A JUDGEMENT ABOUT META — this app knowing its own row is incomplete.
  // An image that was chosen but never uploaded carries no hash, so the ad
  // would be sent without it whatever the row looks like on screen.
  if (!willSendImage) {
    warnings.push({
      kind: "not_uploaded",
      message:
        media.status === "ready"
          ? "This image has not been uploaded to your Meta ad account yet, so the ad would " +
            "be sent without it. Select it again to upload."
          : "This image is not ready yet, so the ad would be sent without it.",
    });
  }

  if (media.contentType && !SUPPORTED_IMAGE_TYPES.includes(media.contentType)) {
    warnings.push({
      kind: "unsupported_type",
      message:
        `This image is ${media.contentType}. AutoAds AI sends JPEG and PNG; anything else may ` +
        "be refused by Meta, and this app cannot confirm it either way.",
    });
  }

  if (typeof media.byteSize === "number") {
    if (media.byteSize > MAX_IMAGE_BYTES) {
      warnings.push({
        kind: "suspicious_size",
        message:
          `This image is ${formatBytes(media.byteSize)}, which is larger than Meta's ` +
          "documented limit for an ad image. It may be refused.",
      });
    } else if (media.byteSize < MIN_IMAGE_BYTES) {
      warnings.push({
        kind: "suspicious_size",
        message:
          `This image is only ${formatBytes(media.byteSize)}, which is too small to be a ` +
          "usable ad image. Something went wrong generating it.",
      });
    }
  }

  // ── the placement fit ───────────────────────────────────────────────────
  //
  // The reason this check exists at all: 6f could say "these placements include
  // Stories and Reels" and 6d could say "this image is 1:1", and nobody could
  // put the two sentences together.
  const shape = resolveShape(media);

  // ── A SHAPE NOBODY RECORDED IS SAID OUT LOUD, not quietly skipped ────────
  //
  // This fires only when there is genuinely nothing to go on: no measurement in
  // the row and no ratio the image was asked for. Since Phase 4B an imported
  // photograph is measured when its bytes are stored, so the ordinary case is
  // now a REAL shape and the two checks below apply to it — but a header this
  // app cannot read still lands here, and saying nothing would read as "checked
  // and fine", the fabricated all-clear this project keeps refusing.
  if (shape === null && willSendImage) {
    warnings.push({
      kind: "unknown_ratio",
      message:
        "AutoAds AI could not read this image's shape from the file, so it cannot check it " +
        `against the placements chosen on the ad set — those suit a ${suggestedAspectRatio(placements)} ` +
        "image. Meta will scale or crop anything else to fit.",
    });
  }

  if (shape !== null && willSendImage) {
    const surfaces = placementSurfaces(placements);

    if (surfaces.vertical && shape.value > 0.75) {
      warnings.push({
        kind: "vertical_mismatch",
        message:
          `This image is ${shape.label}, and the placements chosen on the ad set ` +
          "include Stories or Reels, which are 9:16. It will be shown letterboxed there. " +
          "A 9:16 image would fill the screen.",
      });
    }
    if (surfaces.feedOnly && shape.value < 0.75) {
      warnings.push({
        kind: "square_in_feed",
        message:
          `This image is ${shape.label}, a vertical shape, and the placements chosen ` +
          "on the ad set are feed only. A square or 4:5 image uses more of a feed slot.",
      });
    }
  }

  return { warnings, willSendImage };
}

/** Which shapes the chosen placements actually need. */
export function placementSurfaces(placements: MetaPlacementSpec | null | undefined): {
  vertical: boolean;
  feedOnly: boolean;
} {
  // Automatic placements CAN serve Stories and Reels, so a vertical surface is
  // in play — the same reading `validatePlacements` already takes.
  if (!placements || placements.mode === "advantage") {
    return { vertical: true, feedOnly: false };
  }

  const positions: string[] = [];
  for (const platform of ["facebook", "instagram", "messenger", "audience_network"]) {
    const field = positionsFieldFor(platform);
    if (field) positions.push(...(placements[field] ?? []));
  }

  const vertical = positions.some((position) => META_VERTICAL_POSITIONS.has(position));
  return {
    vertical,
    // "Feed only" is a POSITIVE statement and needs positions to be true of:
    // an empty manual selection is an unfinished ad set, not a feed-only one.
    feedOnly: !vertical && countPlacements(placements) > 0,
  };
}

/**
 * The ratio a merchant should generate at for these placements.
 *
 * Returned so the Ad screen can hand it to the existing image generator rather
 * than making somebody read the warning and work it out.
 */
export function suggestedAspectRatio(
  placements: MetaPlacementSpec | null | undefined,
): ImageAspectRatio {
  const surfaces = placementSurfaces(placements);
  if (surfaces.feedOnly) return "1:1";

  // THREE CASES, AND THE MIDDLE ONE IS THE INTERESTING ONE.
  //
  //   feed only            → 1:1, which uses the whole feed slot
  //   explicitly vertical  → 9:16, which fills a Story edge to edge
  //   automatic (mixed)    → 3:4, the closest shape this app GENERATES to the
  //                          4:5 Meta itself recommends for mixed delivery.
  //
  // 9:16 would be wrong for the mixed case: it fills a Story and is heavily
  // letterboxed in a feed, and automatic placements serve both. The ratio is
  // picked from `IMAGE_MODEL_RATIOS` rather than from Meta's guidance directly,
  // because it is handed to the image generator and a ratio it cannot produce
  // is a recommendation nobody can act on.
  if (placements && placements.mode === "manual" && surfaces.vertical) return "9:16";
  return "3:4";
}

/** `"1:1"` → 1. Returns null for anything this app does not model. */
function safeRatioValue(aspectRatio: string): number | null {
  try {
    return ratioValue(aspectRatio as ImageAspectRatio);
  } catch {
    return null;
  }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}
