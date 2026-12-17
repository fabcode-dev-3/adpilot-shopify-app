import { LOCAL_IMAGE_SPECS, type LocalImageRole } from "./local-campaign";

// ─────────────────────────────────────────────────────────────────────────────
// THE CROP FRAME'S GEOMETRY. PURE — the browser component only draws it.
//
// All coordinates are in the SOURCE image's natural pixels. The frame always
// has the role's exact ratio; the merchant moves it and changes its size, and
// the output is drawn from exactly that rectangle. Nothing here reaches
// storage: the server re-checks the uploaded result with `localImageProblem`.
// ─────────────────────────────────────────────────────────────────────────────

export interface CropFrame {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The longest edge AutoAds AI exports, to stay well under Google's 5,120 KB. */
export const CROP_MAX_EDGE = 2400;

/** The largest frame of the role's ratio that fits the image, centred. */
export function initialFrame(imageWidth: number, imageHeight: number, role: LocalImageRole): CropFrame {
  const ratio = LOCAL_IMAGE_SPECS[role].ratio;
  let width = imageWidth;
  let height = width / ratio;
  if (height > imageHeight) {
    height = imageHeight;
    width = height * ratio;
  }
  return { x: (imageWidth - width) / 2, y: (imageHeight - height) / 2, width, height };
}

/** A frame scaled about its centre to `scale` of the largest, kept inside the image. */
export function scaledFrame(
  imageWidth: number,
  imageHeight: number,
  role: LocalImageRole,
  current: CropFrame,
  scale: number,
): CropFrame {
  const largest = initialFrame(imageWidth, imageHeight, role);
  const s = Math.min(1, Math.max(0.2, scale));
  const width = largest.width * s;
  const height = largest.height * s;
  const centreX = current.x + current.width / 2;
  const centreY = current.y + current.height / 2;
  return clampFrame(imageWidth, imageHeight, { x: centreX - width / 2, y: centreY - height / 2, width, height });
}

/** Keep the frame inside the image. Size is unchanged. */
export function clampFrame(imageWidth: number, imageHeight: number, frame: CropFrame): CropFrame {
  return {
    ...frame,
    x: Math.min(Math.max(0, frame.x), Math.max(0, imageWidth - frame.width)),
    y: Math.min(Math.max(0, frame.y), Math.max(0, imageHeight - frame.height)),
  };
}

/**
 * The exported size for a frame: the frame's own pixels (no upscaling), capped
 * at CROP_MAX_EDGE, with the height DERIVED from the width so the ratio is
 * exact to within a pixel.
 */
export function outputSize(frame: CropFrame, role: LocalImageRole): { width: number; height: number } {
  const ratio = LOCAL_IMAGE_SPECS[role].ratio;
  const width = Math.floor(Math.min(frame.width, CROP_MAX_EDGE, CROP_MAX_EDGE * ratio));
  return { width, height: Math.round(width / ratio) };
}

/** Why this frame would be too small for Google, or null. */
export function frameTooSmall(frame: CropFrame, role: LocalImageRole): string | null {
  const spec = LOCAL_IMAGE_SPECS[role];
  const size = outputSize(frame, role);
  if (size.width < spec.minWidth || size.height < spec.minHeight) {
    return (
      `This crop is ${size.width}×${size.height}; Google needs at least ${spec.minWidth}×${spec.minHeight}. ` +
      "Make the frame larger, or use a bigger image."
    );
  }
  return null;
}
