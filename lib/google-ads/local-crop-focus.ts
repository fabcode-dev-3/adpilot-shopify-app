import type { CropGravity } from "../storage/cloudinary";
import type { LocalImageRole } from "./local-campaign";
import { frameTooSmall, initialFrame, outputSize } from "./local-crop";

// ─────────────────────────────────────────────────────────────────────────────
// NEW (Phase 7) — THE CROP FOCUS, option A (CLAUDE.md §1 and §9). PURE.
//
// The SaaS cropper let the merchant drag a frame on a `<canvas>`. Polaris has no canvas,
// so Cloudinary crops on its side: the frame is ALWAYS the largest frame of the role's
// exact ratio (`initialFrame`, the SaaS cropper's starting frame), exported at the SaaS's
// own size (`outputSize`), and the merchant chooses WHERE it sits with a focus. The
// geometry, the minimum sizes and the refusals are the SaaS's (`local-crop.ts`); only the
// positioning control changed. The server still re-checks every saved image with
// `localImageProblem` through `storeLocalImage`.
// ─────────────────────────────────────────────────────────────────────────────

export const CROP_FOCUS_VALUES = ["center", "top", "bottom", "left", "right", "auto"] as const;
export type CropFocus = (typeof CROP_FOCUS_VALUES)[number];

export const CROP_FOCUS_OPTIONS: readonly { value: CropFocus; label: string }[] = [
  { value: "center", label: "Centre" },
  { value: "top", label: "Top" },
  { value: "bottom", label: "Bottom" },
  { value: "left", label: "Left" },
  { value: "right", label: "Right" },
  { value: "auto", label: "Automatic (keep the most important part)" },
];

/** Focus → Cloudinary gravity. A closed map: nothing typed by a person reaches Cloudinary. */
export const CROP_FOCUS_GRAVITY: Readonly<Record<CropFocus, CropGravity>> = {
  center: "center",
  top: "north",
  bottom: "south",
  left: "west",
  right: "east",
  auto: "auto",
};

export function isCropFocus(value: unknown): value is CropFocus {
  return typeof value === "string" && (CROP_FOCUS_VALUES as readonly string[]).includes(value);
}

/**
 * The crop for an image of this size: the exported size, and why it is too small for
 * Google (or null). Same functions the SaaS cropper used, applied to its starting frame.
 */
export function cropPlan(
  imageWidth: number,
  imageHeight: number,
  role: LocalImageRole,
): { width: number; height: number; tooSmall: string | null } {
  const frame = initialFrame(imageWidth, imageHeight, role);
  const size = outputSize(frame, role);
  return { ...size, tooSmall: frameTooSmall(frame, role) };
}

/** The logo keeps transparency (PNG); photos are JPEG — what the SaaS canvas exported. */
export function cropOutput(role: LocalImageRole): { format: "jpg" | "png"; contentType: "image/jpeg" | "image/png" } {
  return role === "logo" ? { format: "png", contentType: "image/png" } : { format: "jpg", contentType: "image/jpeg" };
}

/**
 * The largest original accepted for cropping. Cloudinary's own per-image upload limit on
 * its smaller plans; the SAVED crop is still held to Google's 5,120 KB.
 */
export const CROP_SOURCE_MAX_BYTES = 10 * 1024 * 1024;

/** Where an original waits for the merchant's approval, under the workspace prefix. */
export const CROP_STAGING_FOLDER = "crop-staging";

const STAGING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A staging id is a server-made UUID and nothing else. */
export function isStagingId(value: unknown): value is string {
  return typeof value === "string" && STAGING_ID.test(value);
}
