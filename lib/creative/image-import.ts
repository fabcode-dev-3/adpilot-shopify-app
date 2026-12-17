import { checkPublicHttpUrl } from "../security/url";
import { SUPPORTED_IMAGE_TYPES, MAX_IMAGE_BYTES } from "../meta-ads/ad-media";

// ─────────────────────────────────────────────────────────────────────────────
// COPY AN IMAGE THIS APP ALREADY HOLDS A URL FOR INTO THIS WORKSPACE'S ASSETS.
//
// Its one caller today is the Shopify product-image route: a merchant picks one
// of the photographs on the product their ad is about, and those bytes become an
// ordinary `creative_assets` row — same S3 key shape, same `markAssetReady`,
// same upload to Meta, same `image_hash`. There is no second media system here
// and nothing new is persisted; this module only turns a URL into bytes that
// have been checked.
//
// ── THE URL IS NEVER THE CALLER'S WORD FOR IT ──
//
// The route resolves the product from the AD'S OWN stored `shopifyProductRef`
// and matches the requested URL against that row's images before this function
// is ever called. So what arrives here has already been proved to be one of the
// merchant's own product images — and it is STILL put through
// `checkPublicHttpUrl`, because a value that reached our database from Shopify
// months ago is not a value this process has validated, and the thing on the
// other end of it is an outbound request made by our server.
//
// ── REDIRECTS ARE REFUSED, NOT FOLLOWED ──
//
// `checkPublicHttpUrl` resolves the host and refuses private addresses, and a
// followed redirect would land somewhere it never checked. The project's own
// rule is that a URL is re-validated after EVERY redirect; Node's `fetch` gives
// no hook to do that between hops, so the honest option is `redirect: "error"`
// — one request, to the host that was checked, or a stated refusal. A CDN that
// answers with a redirect is a case a merchant can route around by attaching the
// image by hand, which is a great deal better than an SSRF this app cannot see.
//
// ── EVERY LIMIT HERE IS THE MEDIA LAYER'S OWN ──
//
// `SUPPORTED_IMAGE_TYPES` and `MAX_IMAGE_BYTES` are imported from
// `lib/meta-ads/ad-media.ts` rather than restated, so the formats an import
// accepts and the formats the ad checker warns about cannot drift apart. The one
// difference is direction: `checkAdMedia` WARNS about a wrong type on an image
// that already exists, and this REFUSES to create one — because a refusal here
// costs a merchant nothing but a second click, and the alternative is a stored
// asset that every later screen has to apologise for.
// ─────────────────────────────────────────────────────────────────────────────

/** How long the one outbound request may take. */
export const IMAGE_IMPORT_TIMEOUT_MS = 15_000;

export type ImageImportFailureCode =
  | "url_refused"
  | "unreachable"
  | "not_found"
  | "unsupported_type"
  | "too_large"
  | "empty";

export interface ImageImportSuccess {
  ok: true;
  bytes: Uint8Array;
  /** One of `SUPPORTED_IMAGE_TYPES`, as the server stated it. */
  contentType: string;
  byteSize: number;
}

export interface ImageImportFailure {
  ok: false;
  code: ImageImportFailureCode;
  /** Safe to show a merchant: says what happened and what is unchanged. */
  message: string;
}

export type ImageImportResult = ImageImportSuccess | ImageImportFailure;

/**
 * Injected so every branch is reachable without a network — including the
 * refusals, which are the ones worth being able to test.
 *
 * `checkUrl` is a port for the same reason `fetch` is: the real one performs DNS
 * resolution, so a test that used it would need a resolver and a public name to
 * exercise the happy path. **Its default is the real guard**, and a static scan
 * asserts so — a port that could quietly default to "allow everything" would be
 * an SSRF one refactor away.
 */
export interface ImageImportPorts {
  fetch: typeof globalThis.fetch;
  checkUrl: typeof checkPublicHttpUrl;
}

const defaultPorts: ImageImportPorts = {
  fetch: (...args) => globalThis.fetch(...args),
  checkUrl: checkPublicHttpUrl,
};

/**
 * `"image/jpeg; charset=binary"` → `"image/jpeg"`. A media type carries
 * parameters and a comparison against the whole header would refuse a perfectly
 * ordinary response.
 */
export function baseContentType(header: string | null): string | null {
  if (!header) return null;
  const base = header.split(";")[0]?.trim().toLowerCase();
  return base && base.length > 0 ? base : null;
}

export async function importImageFromUrl(
  url: string,
  ports: ImageImportPorts = defaultPorts,
): Promise<ImageImportResult> {
  // 1. THE OUTBOUND REQUEST IS GUARDED BEFORE IT IS MADE. Shape, scheme, port,
  //    then DNS and every address the host resolves to (§3.7).
  const safe = await ports.checkUrl(url);
  if (!safe.ok) {
    return {
      ok: false,
      code: "url_refused",
      message:
        "This image is not at an address AutoAds AI can fetch, so nothing was copied and your " +
        `ad is unchanged. ${safe.message}`,
    };
  }

  let response: Response;
  try {
    response = await ports.fetch(safe.url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(IMAGE_IMPORT_TIMEOUT_MS),
      headers: { Accept: SUPPORTED_IMAGE_TYPES.join(", ") },
    });
  } catch {
    // The reason is deliberately not carried: a fetch error can hold the URL
    // and the resolved address, and this message is shown to a person.
    return {
      ok: false,
      code: "unreachable",
      message:
        "That image could not be downloaded from your store — it may have moved, or the " +
        "request may have been redirected. Nothing was copied and your ad is unchanged.",
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      code: "not_found",
      message:
        "Your store did not return that image. It may have been removed since the last " +
        "product sync — syncing again will refresh the list. Your ad is unchanged.",
    };
  }

  const contentType = baseContentType(response.headers.get("content-type"));
  if (!contentType || !SUPPORTED_IMAGE_TYPES.includes(contentType)) {
    return {
      ok: false,
      code: "unsupported_type",
      message:
        `AutoAds AI sends JPEG and PNG images to Meta, and this one is ${contentType ?? "of an " +
          "unstated type"}. Nothing was copied and your ad is unchanged.`,
    };
  }

  // 2. THE DECLARED LENGTH IS CHECKED FIRST, so an oversized image is refused
  //    before its bytes are read into this process — and then AGAIN below,
  //    because `content-length` is a claim the server makes about itself.
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
    return { ok: false, code: "too_large", message: tooLargeMessage() };
  }

  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch {
    return {
      ok: false,
      code: "unreachable",
      message:
        "That image could not be read from your store. Nothing was copied and your ad is " +
        "unchanged.",
    };
  }

  if (bytes.byteLength === 0) {
    return {
      ok: false,
      code: "empty",
      message:
        "That image came back empty, so there was nothing to copy. Your ad is unchanged.",
    };
  }
  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    return { ok: false, code: "too_large", message: tooLargeMessage() };
  }

  return { ok: true, bytes, contentType, byteSize: bytes.byteLength };
}

function tooLargeMessage(): string {
  return (
    `That image is larger than the ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MB AutoAds AI ` +
    "will copy, so nothing was copied and your ad is unchanged."
  );
}
