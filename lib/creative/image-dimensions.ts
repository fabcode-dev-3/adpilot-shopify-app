// ─────────────────────────────────────────────────────────────────────────────
// HOW BIG AN IMAGE ACTUALLY IS. **PURE — no I/O, no dependency, no decoding.**
//
// ── WHY THIS EXISTS, AND WHY IT IS NOT `sharp` ──
//
// Phase 4A could store a merchant's own product photograph but could say nothing
// about its shape, so `checkAdMedia` emitted a standing "AutoAds AI does not know
// this image's shape" and the placement rules simply did not apply to it. The
// shape is knowable: it is in the first few dozen bytes of the file.
//
// D55 still stands — there is NO image processing in this project, no resize, no
// crop, no re-encode, and `sharp` is deliberately not a dependency. Reading a
// header is not processing: nothing is decoded, no pixel is touched, and the
// bytes are never modified. The whole of it is two well-specified integers in a
// file this app already holds.
//
// ── ONLY THE TWO FORMATS THIS APP SENDS ──
//
// `SUPPORTED_IMAGE_TYPES` is JPEG and PNG, and the import refuses anything else
// before the bytes are stored, so those are the only two headers that can ever
// reach here. Anything unrecognised returns NULL and the caller falls back to
// saying it does not know — which is exactly what it said before, so a format
// this cannot read is no worse off than it was.
//
// ── EVERY READ IS BOUNDS-CHECKED, AND A TRUNCATED FILE IS NULL ──
//
// These bytes came off a merchant's storefront CDN. A malformed or deliberately
// hostile header must produce `null`, never an exception and never a number read
// from beyond the buffer — this runs inside a request handler, and a throw here
// would fail an import that had otherwise succeeded.
// ─────────────────────────────────────────────────────────────────────────────

export interface ImageDimensions {
  width: number;
  height: number;
}

/** `\x89PNG\r\n\x1a\n` — the 8-byte signature every PNG opens with. */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * The JPEG frame headers that carry a size.
 *
 * Every SOF marker in `C0–CF` states the frame's dimensions in the same place —
 * EXCEPT `C4` (define Huffman table), `C8` (reserved) and `CC` (define
 * arithmetic coding), which are not frames at all. Reading one of those three as
 * a frame yields two numbers from the middle of a table, which is worse than
 * reading nothing.
 */
function isStartOfFrame(marker: number): boolean {
  if (marker < 0xc0 || marker > 0xcf) return false;
  return marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

/** Markers that stand alone — no length field follows them. */
function isStandalone(marker: number): boolean {
  // SOI, EOI, TEM, and the eight restart markers.
  return marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7);
}

function readUint16(bytes: Uint8Array, offset: number): number | null {
  if (offset + 1 >= bytes.length) return null;
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readUint32(bytes: Uint8Array, offset: number): number | null {
  if (offset + 3 >= bytes.length) return null;
  // `>>> 0` keeps it unsigned: a width with its top bit set would otherwise
  // come back negative and be rejected as nonsense by the caller.
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function startsWithPngSignature(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_SIGNATURE.length) return false;
  return PNG_SIGNATURE.every((byte, index) => bytes[index] === byte);
}

/**
 * PNG: the IHDR chunk is REQUIRED to be first, and its width and height are at
 * fixed offsets 16 and 20. A PNG whose first chunk is something else is
 * malformed, and this reports it as unreadable rather than hunting for one.
 */
function pngDimensions(bytes: Uint8Array): ImageDimensions | null {
  // 8 signature + 4 length + 4 type + 8 dimensions.
  if (bytes.length < 24) return null;
  const type = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (type !== "IHDR") return null;

  const width = readUint32(bytes, 16);
  const height = readUint32(bytes, 20);
  return usable(width, height);
}

/**
 * JPEG: walk the marker segments to the first frame header.
 *
 * There is no fixed offset here — an ordinary photograph carries EXIF, ICC and
 * comment segments of arbitrary size before the frame, which is exactly why the
 * dimensions cannot simply be read from a constant position.
 */
function jpegDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;

  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return null;

    // A marker may be preceded by any number of 0xFF fill bytes.
    let marker = bytes[offset + 1];
    while (marker === 0xff && offset + 2 < bytes.length) {
      offset += 1;
      marker = bytes[offset + 1];
    }

    if (marker === 0xd9) return null; // end of image, no frame found
    if (isStandalone(marker)) {
      offset += 2;
      continue;
    }

    const length = readUint16(bytes, offset + 2);
    // A segment length counts its own two bytes, so anything under 2 is
    // malformed — and treating it as 0 would loop on the same offset forever.
    if (length === null || length < 2) return null;

    if (isStartOfFrame(marker)) {
      // [marker 2][length 2][precision 1][height 2][width 2]
      const height = readUint16(bytes, offset + 5);
      const width = readUint16(bytes, offset + 7);
      return usable(width, height);
    }

    offset += 2 + length;
  }

  return null;
}

/** A dimension of zero is not a small image; it is an unreadable one. */
function usable(width: number | null, height: number | null): ImageDimensions | null {
  if (width === null || height === null) return null;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)) return null;
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

/**
 * The pixel dimensions of a JPEG or PNG, or NULL when they cannot be read.
 *
 * NULL IS A FIRST-CLASS ANSWER and the caller must handle it: an unrecognised
 * format, a truncated download and a hostile header all land here, and every one
 * of them means "this app does not know the shape" rather than a failure worth
 * refusing an import over.
 */
export function readImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length === 0) return null;
  if (startsWithPngSignature(bytes)) return pngDimensions(bytes);
  return jpegDimensions(bytes);
}
