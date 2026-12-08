// PURE MODULE — no imports at all, so the arithmetic below is directly
// assertable from a test, a route or a client component.
//
// ─────────────────────────────────────────────────────────────────────────────
// META PLACEMENT SIZES, AND WHICH GENERATION RATIO TO ASK FOR.
//
// PORTED FROM `google-adsPilot/lib/images/aspect-ratios.ts`, WHOSE HEADER
// RECORDS THE BUG THIS SHAPE EXISTS TO PREVENT: `generate.ts` there hard-coded
// three ratios behind a comment claiming they were all the model offered. They
// were not — and the stale assumption sent both portrait crops to a 2:3 source,
// letterboxing 15–17% of the frame. 9:16 had been available the whole time.
//
// Two lessons are carried over, and they are the whole reason this is a file:
//
//   1. **The ratio is COMPUTED from the placement's own dimensions**, never a
//      hand-written suffix switch — so a placement added later cannot silently
//      inherit a badly-matched ratio the way 9x16 did.
//   2. **Distance is measured on a LOG scale.** A linear comparison is biased
//      toward landscape (0.5→1.0 is 0.5 while 1.0→2.0 is 1.0), which would make
//      portrait crops systematically worse-matched. Portrait is exactly what
//      Meta uses.
//
// WHAT IS DELIBERATELY NOT HERE: any cover/contain decision, letterbox
// arithmetic or crop tolerance. Those exist in the reference because it
// POST-PROCESSES a generated image with `sharp`. **This project does no image
// processing at all** — `sharp` is not installed, nothing resizes, pads or
// crops, and the image is used at whatever size the model returned. So a
// tolerance constant here would be configuration for code that does not exist,
// which `next.config.ts`'s own comment calls out as how a project acquires
// settings nobody can explain. It arrives with the processing, if that ever does.
// ─────────────────────────────────────────────────────────────────────────────

export interface MetaPlacement {
  value: string;
  label: string;
  width: number;
  height: number;
  /** Where this size is what Meta actually renders. */
  where: string;
}

/**
 * The placements this project generates for.
 *
 * `feed_square` is the default because it is the only shape that renders
 * without cropping in every Meta placement this project can create — and
 * because 6c builds a single-image link ad, which is a feed unit.
 */
export const META_PLACEMENTS: readonly MetaPlacement[] = [
  {
    value: "feed_square",
    label: "Feed (square)",
    width: 1080,
    height: 1080,
    where: "Facebook and Instagram feed",
  },
  {
    value: "feed_portrait",
    label: "Feed (portrait)",
    width: 1080,
    height: 1350,
    where: "Instagram feed, where portrait takes more of the screen",
  },
  {
    value: "story",
    label: "Story / Reel",
    width: 1080,
    height: 1920,
    where: "Facebook and Instagram Stories and Reels",
  },
] as const;

export type MetaPlacementValue = (typeof META_PLACEMENTS)[number]["value"];

export const DEFAULT_META_PLACEMENT = "feed_square";

export function findPlacement(value: string): MetaPlacement | null {
  return META_PLACEMENTS.find((placement) => placement.value === value) ?? null;
}

/**
 * The aspect ratios the pinned image model accepts.
 *
 * A CLOSED LIST WITH A SOURCE, not a guess: sending a ratio the model does not
 * support is the failure the reference's comment described, and inventing one
 * here would repeat it. If the pinned model changes, this list changes with it —
 * see `lib/images/replicate.ts`, which pins the model by name.
 */
export const IMAGE_MODEL_RATIOS = [
  { value: "1:1", ratio: 1 },
  { value: "3:2", ratio: 3 / 2 },
  { value: "2:3", ratio: 2 / 3 },
  { value: "4:3", ratio: 4 / 3 },
  { value: "3:4", ratio: 3 / 4 },
  { value: "16:9", ratio: 16 / 9 },
  { value: "9:16", ratio: 9 / 16 },
] as const;

export type ImageAspectRatio = (typeof IMAGE_MODEL_RATIOS)[number]["value"];

/**
 * Distance between two aspect ratios, on a log scale. See the header for why
 * log rather than a plain difference.
 */
export function ratioDistance(a: number, b: number): number {
  return Math.abs(Math.log(a / b));
}

/** The supported generation ratio closest to a target width × height. */
export function aspectRatioFor(width: number, height: number): ImageAspectRatio {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new RangeError(
      "A placement's width and height must both be positive numbers before a generation " +
        "ratio can be chosen. Guessing one would ask the model for the wrong shape.",
    );
  }
  const target = width / height;
  return IMAGE_MODEL_RATIOS.reduce((best, candidate) =>
    ratioDistance(candidate.ratio, target) < ratioDistance(best.ratio, target)
      ? candidate
      : best,
  ).value;
}

/** The generation ratio for a named placement. Refuses an unknown name. */
export function aspectRatioForPlacement(placementValue: string): ImageAspectRatio {
  const placement = findPlacement(placementValue);
  if (!placement) {
    throw new RangeError(
      `"${placementValue}" is not a Meta placement this app generates for, so it will not ` +
        "guess a size. Pick one from the list.",
    );
  }
  return aspectRatioFor(placement.width, placement.height);
}

/**
 * How much of the target frame a generated source would NOT fill, as a
 * fraction — the number the reference's defect was actually reported in ("it
 * took some space not covered with image").
 *
 * Reported, never acted on: nothing here crops or pads. It exists so the app
 * can TELL a merchant that a generated image is not exactly their placement's
 * shape, which is the honest thing to do when it cannot fix it.
 */
export function unfilledFraction(sourceRatio: number, width: number, height: number): number {
  const target = width / height;
  return sourceRatio > target ? 1 - target / sourceRatio : 1 - sourceRatio / target;
}

/** The ratio value as a number, for `unfilledFraction`. */
export function ratioValue(aspectRatio: ImageAspectRatio): number {
  const found = IMAGE_MODEL_RATIOS.find((candidate) => candidate.value === aspectRatio);
  if (!found) throw new RangeError(`Unknown aspect ratio "${aspectRatio}".`);
  return found.ratio;
}
