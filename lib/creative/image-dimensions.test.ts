import { test } from "node:test";
import assert from "node:assert/strict";

import { readImageDimensions } from "./image-dimensions";

// ─────────────────────────────────────────────────────────────────────────────
// READING A SHAPE OUT OF A FILE HEADER.
//
// The headers below are BUILT BYTE BY BYTE rather than loaded from fixtures, so
// each test says exactly which bytes it is claiming something about — and so a
// malformed case can be constructed precisely, which is the half that matters:
// these bytes arrive from a merchant's storefront CDN, and every malformed one
// must produce `null` rather than an exception or a number read past the end of
// the buffer.
// ─────────────────────────────────────────────────────────────────────────────

function png(width: number, height: number, over: Partial<{ type: string }> = {}): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // chunk length (13), then the chunk type
  bytes.set([0x00, 0x00, 0x00, 0x0d], 8);
  const type = over.type ?? "IHDR";
  bytes.set([...type].map((c) => c.charCodeAt(0)), 12);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
}

/** A JPEG with `segments` of padding before the frame header. */
function jpeg(
  width: number,
  height: number,
  options: { marker?: number; preamble?: { marker: number; size: number }[] } = {},
): Uint8Array {
  const preamble = options.preamble ?? [];
  const parts: number[] = [0xff, 0xd8];

  for (const segment of preamble) {
    const length = segment.size + 2;
    parts.push(0xff, segment.marker, (length >> 8) & 0xff, length & 0xff);
    for (let i = 0; i < segment.size; i += 1) parts.push(0x00);
  }

  // [marker][length 2][precision 1][height 2][width 2][components 1]
  parts.push(
    0xff,
    options.marker ?? 0xc0,
    0x00,
    0x0b,
    0x08,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x03,
  );
  return new Uint8Array(parts);
}

// ── PNG ─────────────────────────────────────────────────────────────────────

test("A PNG'S DIMENSIONS COME FROM ITS IHDR CHUNK", () => {
  assert.deepEqual(readImageDimensions(png(1200, 800)), { width: 1200, height: 800 });
  assert.deepEqual(readImageDimensions(png(1080, 1920)), { width: 1080, height: 1920 });
  assert.deepEqual(readImageDimensions(png(1, 1)), { width: 1, height: 1 });
});

test("a very large PNG dimension is read UNSIGNED, not as a negative", () => {
  // 3_000_000_000 has its top bit set; a signed read would come back negative
  // and be thrown away as nonsense.
  const huge = readImageDimensions(png(3_000_000_000, 10));
  assert.deepEqual(huge, { width: 3_000_000_000, height: 10 });
});

test("a PNG whose first chunk is NOT IHDR is unreadable, not guessed at", () => {
  assert.equal(readImageDimensions(png(100, 100, { type: "sRGB" })), null);
});

test("a TRUNCATED PNG returns null rather than reading past the buffer", () => {
  const full = png(1200, 800);
  for (const length of [0, 8, 12, 16, 20, 23]) {
    assert.equal(readImageDimensions(full.slice(0, length)), null, `truncated to ${length}`);
  }
});

// ── JPEG ────────────────────────────────────────────────────────────────────

test("A JPEG'S DIMENSIONS COME FROM ITS FRAME HEADER — height first, then width", () => {
  // The order is the trap: SOF states height BEFORE width, so a transposed read
  // turns every landscape photo into a portrait one and every placement check
  // with it.
  assert.deepEqual(readImageDimensions(jpeg(1200, 800)), { width: 1200, height: 800 });
  assert.deepEqual(readImageDimensions(jpeg(800, 1200)), { width: 800, height: 1200 });
});

test("THE FRAME IS FOUND PAST EXIF, ICC AND COMMENT SEGMENTS", () => {
  // An ordinary phone photograph carries kilobytes of metadata first, which is
  // exactly why there is no fixed offset to read.
  const withMetadata = jpeg(1600, 1200, {
    preamble: [
      { marker: 0xe1, size: 2000 }, // EXIF
      { marker: 0xe2, size: 500 }, // ICC
      { marker: 0xfe, size: 40 }, // comment
      { marker: 0xdb, size: 65 }, // quantisation table
    ],
  });
  assert.deepEqual(readImageDimensions(withMetadata), { width: 1600, height: 1200 });
});

test("every SOF variant that carries a size is read, and the three that do not are skipped", () => {
  // Progressive JPEGs are SOF2 and are extremely common from a CDN.
  for (const marker of [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]) {
    assert.deepEqual(
      readImageDimensions(jpeg(640, 480, { marker })),
      { width: 640, height: 480 },
      `SOF marker ${marker.toString(16)}`,
    );
  }

  // C4 (Huffman table), C8 (reserved) and CC (arithmetic coding) are NOT
  // frames. Reading one as a frame yields two numbers from inside a table.
  for (const marker of [0xc4, 0xc8, 0xcc]) {
    assert.equal(
      readImageDimensions(jpeg(640, 480, { marker })),
      null,
      `marker ${marker.toString(16)} is not a frame`,
    );
  }
});

test("fill bytes before a marker do not derail the walk", () => {
  const bytes = jpeg(300, 200);
  // Insert two 0xFF fill bytes ahead of the frame marker, which is legal.
  const padded = new Uint8Array(bytes.length + 2);
  padded.set(bytes.slice(0, 2), 0);
  padded.set([0xff, 0xff], 2);
  padded.set(bytes.slice(2), 4);
  assert.deepEqual(readImageDimensions(padded), { width: 300, height: 200 });
});

test("A MALFORMED JPEG TERMINATES rather than looping or throwing", () => {
  const cases: Uint8Array[] = [
    new Uint8Array([0xff, 0xd8]), // nothing after the start
    new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), // a segment with no length
    new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00]), // length 0 — would loop forever
    new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01]), // length 1 — same
    new Uint8Array([0xff, 0xd8, 0x00, 0x01, 0x02]), // not a marker at all
    new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), // end of image, no frame
    new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b]), // frame header cut short
  ];
  for (const bytes of cases) {
    assert.equal(readImageDimensions(bytes), null, [...bytes].join(","));
  }
});

test("A DIMENSION OF ZERO IS UNREADABLE, not a zero-sized image", () => {
  assert.equal(readImageDimensions(png(0, 500)), null);
  assert.equal(readImageDimensions(png(500, 0)), null);
  assert.equal(readImageDimensions(jpeg(0, 0)), null);
});

// ── anything else ───────────────────────────────────────────────────────────

test("A FORMAT THIS APP DOES NOT STORE READS AS UNKNOWN, never as an error", () => {
  const notImages: Uint8Array[] = [
    new Uint8Array(0),
    new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]), // GIF89a
    new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]), // WEBP
    new Uint8Array([0x3c, 0x73, 0x76, 0x67]), // <svg
    new Uint8Array([0x25, 0x50, 0x44, 0x46]), // %PDF
    new Uint8Array(64).fill(0xff), // all padding
  ];
  for (const bytes of notImages) {
    assert.equal(readImageDimensions(bytes), null);
  }
});

test("a hostile header cannot throw — the whole point of running this in a handler", () => {
  // Random bytes, repeatedly: the function must be total over its input.
  for (let seed = 0; seed < 200; seed += 1) {
    const bytes = new Uint8Array(32);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = (seed * 31 + i * 17) % 256;
    // Force the JPEG path for half of them, which is the one that walks.
    if (seed % 2 === 0) bytes.set([0xff, 0xd8], 0);
    assert.doesNotThrow(() => readImageDimensions(bytes));
  }
});
