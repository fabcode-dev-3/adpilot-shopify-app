import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  importImageFromUrl,
  baseContentType,
  IMAGE_IMPORT_TIMEOUT_MS,
  type ImageImportPorts,
} from "./image-import";
import { SUPPORTED_IMAGE_TYPES, MAX_IMAGE_BYTES } from "../meta-ads/ad-media";

// ─────────────────────────────────────────────────────────────────────────────
// COPYING A PRODUCT PHOTO IN — every branch, and no network.
//
// The URL guard and `fetch` are both injected, so the interesting halves are
// reachable: what happens when the address is refused, when the store redirects,
// when it answers with something that is not an image, and when it answers with
// something enormous. The success path is the least interesting test here.
//
// THE PROPERTY THIS FILE EXISTS FOR: a refusal changes nothing and says so, and
// no refusal carries the URL, the address it resolved to, or the store's own
// error text back to a merchant.
// ─────────────────────────────────────────────────────────────────────────────

const URL_OK = "https://cdn.example.com/products/lamp.jpg";

function ports(over: Partial<ImageImportPorts> = {}): ImageImportPorts {
  return {
    checkUrl: async (raw: string) => ({
      ok: true as const,
      url: raw,
      host: "cdn.example.com",
      addresses: ["93.184.216.34"],
    }),
    fetch: async () =>
      new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      }),
    ...over,
  };
}

test("A PRODUCT PHOTO IS COPIED, with the type and size the store actually sent", async () => {
  const result = await importImageFromUrl(URL_OK, ports());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.contentType, "image/jpeg");
  assert.equal(result.byteSize, 4);
  assert.deepEqual([...result.bytes], [1, 2, 3, 4]);
});

test("THE URL GOES THROUGH THE SSRF GUARD BEFORE ANY REQUEST IS MADE", async () => {
  // The URL came from our own database, which is not the same as this process
  // having checked it: the thing on the other end is an outbound request made
  // by our server.
  let fetched = false;
  const result = await importImageFromUrl(
    "https://internal.example.com/x.jpg",
    ports({
      checkUrl: async () => ({
        ok: false as const,
        code: "resolves_to_blocked_address" as const,
        message: "That host resolves to a private address.",
      }),
      fetch: async () => {
        fetched = true;
        return new Response(null, { status: 200 });
      },
    }),
  );

  assert.equal(fetched, false, "the guard must run BEFORE the request");
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "url_refused");
  assert.match(result.message, /unchanged/);
});

test("A REDIRECT IS REFUSED RATHER THAN FOLLOWED", async () => {
  // A followed redirect lands somewhere the guard never resolved, which is the
  // SSRF the guard exists to stop. `redirect: "error"` makes node throw.
  let sawRedirectMode: string | undefined;
  const result = await importImageFromUrl(
    URL_OK,
    ports({
      fetch: async (_input, init) => {
        sawRedirectMode = (init as RequestInit | undefined)?.redirect;
        throw new TypeError("unexpected redirect");
      },
    }),
  );

  assert.equal(sawRedirectMode, "error");
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "unreachable");
});

test("the one request carries a timeout, so a slow store cannot hold the handler open", async () => {
  let signal: AbortSignal | null | undefined;
  await importImageFromUrl(
    URL_OK,
    ports({
      fetch: async (_input, init) => {
        signal = (init as RequestInit | undefined)?.signal as AbortSignal | undefined;
        return new Response(new Uint8Array([1]), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      },
    }),
  );
  assert.ok(signal instanceof AbortSignal, "no abort signal was passed");
  assert.ok(IMAGE_IMPORT_TIMEOUT_MS > 0 && IMAGE_IMPORT_TIMEOUT_MS <= 30_000);
});

test("a store that does not return the image is a STATED refusal, not an empty asset", async () => {
  for (const status of [403, 404, 410, 500]) {
    const result = await importImageFromUrl(
      URL_OK,
      ports({ fetch: async () => new Response("nope", { status }) }),
    );
    assert.equal(result.ok, false, `status ${status} must be refused`);
    if (result.ok) return;
    assert.equal(result.code, "not_found");
    // It names the recoverable cause rather than diagnosing the store.
    assert.match(result.message, /sync/i);
  }
});

test("ONLY THE FORMATS THE AD LAYER SENDS ARE ACCEPTED, and the list is not restated", async () => {
  // The import refuses what `checkAdMedia` would only warn about, because a
  // refusal here costs one click and the alternative is a stored asset every
  // later screen has to apologise for.
  for (const type of ["image/gif", "image/webp", "text/html", "application/json", ""]) {
    const result = await importImageFromUrl(
      URL_OK,
      ports({
        fetch: async () =>
          new Response(new Uint8Array([1, 2]), {
            status: 200,
            headers: type ? { "content-type": type } : {},
          }),
      }),
    );
    assert.equal(result.ok, false, `${type || "(absent)"} must be refused`);
    if (result.ok) return;
    assert.equal(result.code, "unsupported_type");
  }

  for (const type of SUPPORTED_IMAGE_TYPES) {
    const result = await importImageFromUrl(
      URL_OK,
      ports({
        fetch: async () =>
          new Response(new Uint8Array([1, 2]), {
            status: 200,
            headers: { "content-type": type },
          }),
      }),
    );
    assert.equal(result.ok, true, `${type} must be accepted`);
  }
});

test("a media type with parameters is read by its base type", () => {
  assert.equal(baseContentType("image/jpeg; charset=binary"), "image/jpeg");
  assert.equal(baseContentType("IMAGE/PNG"), "image/png");
  assert.equal(baseContentType("  image/jpeg  "), "image/jpeg");
  assert.equal(baseContentType(null), null);
  assert.equal(baseContentType(""), null);
});

test("AN OVERSIZED IMAGE IS REFUSED ON ITS DECLARED LENGTH, BEFORE ITS BYTES ARE READ", async () => {
  let read = false;
  const result = await importImageFromUrl(
    URL_OK,
    ports({
      fetch: async () => {
        const response = new Response(new Uint8Array([1]), {
          status: 200,
          headers: {
            "content-type": "image/jpeg",
            "content-length": String(MAX_IMAGE_BYTES + 1),
          },
        });
        const original = response.arrayBuffer.bind(response);
        response.arrayBuffer = async () => {
          read = true;
          return original();
        };
        return response;
      },
    }),
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "too_large");
  assert.equal(read, false, "an oversized body must not be read into memory");
});

test("A LYING `content-length` DOES NOT GET THROUGH — the real length is checked too", async () => {
  const result = await importImageFromUrl(
    URL_OK,
    ports({
      fetch: async () =>
        new Response(new Uint8Array(MAX_IMAGE_BYTES + 10), {
          status: 200,
          // Understated on purpose: the header is a claim the server makes
          // about itself, so it cannot be the only check.
          headers: { "content-type": "image/jpeg", "content-length": "10" },
        }),
    }),
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "too_large");
});

test("an empty body is refused rather than stored as a zero-byte image", async () => {
  const result = await importImageFromUrl(
    URL_OK,
    ports({
      fetch: async () =>
        new Response(new Uint8Array([]), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
    }),
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "empty");
});

test("NO REFUSAL LEAKS THE URL, THE RESOLVED ADDRESS OR THE STORE'S OWN ERROR TEXT", async () => {
  const secretish = "https://cdn.example.com/private/token-9f3a2b/lamp.jpg";
  const failures = [
    await importImageFromUrl(
      secretish,
      ports({
        checkUrl: async () => ({
          ok: false as const,
          code: "host_not_public" as const,
          message: "That host is not publicly reachable.",
        }),
      }),
    ),
    await importImageFromUrl(
      secretish,
      ports({
        fetch: async () => {
          throw new Error(`connect ECONNREFUSED 10.0.0.5 for ${secretish}`);
        },
      }),
    ),
    await importImageFromUrl(
      secretish,
      ports({
        fetch: async () =>
          new Response("<html>Shopify internal error id 8842</html>", { status: 500 }),
      }),
    ),
  ];

  for (const failure of failures) {
    assert.equal(failure.ok, false);
    if (failure.ok) continue;
    assert.doesNotMatch(failure.message, /token-9f3a2b/);
    assert.doesNotMatch(failure.message, /10\.0\.0\.5|ECONNREFUSED/);
    assert.doesNotMatch(failure.message, /8842|<html>/);
    // And every one of them says the ad did not change.
    assert.match(failure.message, /unchanged/);
  }
});

// ── the guard cannot be quietly removed ─────────────────────────────────────

test("THE URL PORT DEFAULTS TO THE REAL SSRF GUARD", () => {
  // A port that could default to "allow everything" would put an SSRF one
  // refactor away, and no unit test would notice — every one of them injects.
  const SOURCE = readFileSync(join(import.meta.dirname, "image-import.ts"), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    " ",
  );
  assert.match(SOURCE, /checkUrl:\s*checkPublicHttpUrl/);
  assert.match(SOURCE, /import \{ checkPublicHttpUrl \} from "\.\.\/security\/url"/);
  // The limits come from the media layer, not from a second copy here.
  assert.match(SOURCE, /from "\.\.\/meta-ads\/ad-media"/);
  assert.doesNotMatch(SOURCE, /const MAX_[A-Z_]*BYTES\s*=/);
  assert.doesNotMatch(SOURCE, /"image\/jpeg"|"image\/png"/);
});
