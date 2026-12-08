import { consumeRateLimit } from "../queue/rate-limit";
import { redisRateLimitStore } from "../queue/rate-limit-redis";
import { reserveWorkspaceCost, releaseWorkspaceCost } from "../queue/cost";
import { mongoCostLedger } from "../db/repo/usage";
import type { AiResult } from "../ai/anthropic";
import { ratioValue } from "../creative/placements";
import type { ImageAspectRatio } from "../creative/placements";

// ─────────────────────────────────────────────────────────────────────────────
// THE ONLY MODULE THAT CALLS REPLICATE. One door, metered, per workspace.
//
// Same order as every other transport in this project: rate limit → cost
// reservation → request → release-if-unsent. Nothing logs.
//
// ── NO SDK (D21 again), AND NO `sharp` ──
//
// The `replicate` package is not installed. A prediction is one POST, and with
// `Prefer: wait` it returns the finished output on the same request — so this
// needs neither the SDK nor a polling loop. The reference imports the SDK
// alongside `sharp` and the AWS SDK in one 858-line module, and its own
// `aspect-ratios.ts` header records the cost: *"it lived in generate.ts, which
// statically imports sharp, the AWS SDK and Mongoose — so no test could load
// it, and a wrong ratio was only discoverable by paying for a generation."*
//
// **This project does no image processing.** Nothing resizes, crops, pads or
// re-encodes; the bytes Replicate returns are the bytes stored and the bytes
// Meta receives. That is why `lib/creative/placements.ts` carries no
// cover/contain tolerance, and it is stated here because the absence is a
// decision rather than an oversight.
//
// ── THE OUTPUT IS FETCHED, AND THAT FETCH IS NOT AN SSRF HOLE ──
//
// Replicate returns a URL for the generated file, so getting bytes means one
// more request. `assertPublicHttpUrl` is NOT the right guard for it: that
// validator exists for MERCHANT-SUPPLIED urls (§3.7), and this URL comes from
// the provider we just called. It is checked against an allow-list of
// Replicate's own delivery hosts instead — a stricter test than "is public", and
// the one that actually matters here, since the risk is a provider response
// steering a server-side fetch somewhere else entirely.
//
// ── SIZE IS BOUNDED BEFORE THE BODY IS READ ──
//
// A generated image is a few hundred kilobytes. The cap refuses anything
// implausible rather than streaming it into memory and then into S3.
// ─────────────────────────────────────────────────────────────────────────────

const REPLICATE_HOST = "https://api.replicate.com";

/**
 * The model, pinned by name. Replicate resolves the version.
 *
 * `black-forest-labs/flux-schnell` is the reference project's own text-free
 * scenic path — the one it uses when there is no product photograph to work
 * from, which is this project's only case today (there is no product catalog
 * and no image upload). The text-baked `gpt-image-2` path is deliberately not
 * ported: nothing in this project renders copy into pixels (see
 * `lib/creative/brief.ts`'s image-prompt header).
 */
export const IMAGE_MODEL = "black-forest-labs/flux-schnell";

/**
 * THE IMAGE-TO-IMAGE MODEL, used when the card has a product photograph.
 *
 * ── THIS IS THE REFERENCE'S OWN PROVIDER SPLIT, PORTED ──
 *
 * `adpilot/lib/images/generate.ts` picks between exactly two models and the
 * rule is the presence of a product photo: `generateWithKontext` sends
 * `flux-kontext-pro` with `input_image: productImageUrl`, and
 * `generateTextOnly` falls back to `flux-schnell`. That split is the whole
 * reason its pictures look like the merchant's actual product — Kontext is an
 * image EDITOR, so it re-stages the real photograph rather than drawing
 * something from a description of it.
 *
 * Without it, a text-only model given "a framed canvas of a lotus" invents a
 * lotus. It is a plausible picture of a product the shop does not sell, which
 * for an ad is a misrepresentation rather than a style miss — and it is what
 * this project was doing for every generation.
 *
 * `output_format` follows the reference too: PNG on the edit path (it is
 * re-rendering a photograph and PNG is what that path returns), JPG on the
 * text-only path, which is unchanged.
 */
export const IMAGE_EDIT_MODEL = "black-forest-labs/flux-kontext-pro";

/**
 * The ratios `flux-kontext-pro` accepts.
 *
 * The reference restricts its Flux ratios to the set BOTH models support and
 * records the one that bites: **4:5 is not offered by Kontext**, so its
 * portrait crop asks for `3:4` instead. This project reaches the same answer
 * from the other end — `aspectRatioForPlacement` already maps Meta's 1080×1350
 * portrait to `3:4` because that is the nearest ratio it models — so all three
 * ad-image slots (1:1, 3:4, 9:16) are natively supported and nothing is
 * remapped in practice. The fallback exists for a caller outside those slots.
 */
export const KONTEXT_ASPECT_RATIOS: readonly ImageAspectRatio[] = ["1:1", "3:4", "9:16", "16:9"];

/**
 * The nearest ratio Kontext accepts. Returns its argument untouched when the
 * ratio is already supported, which is every ad-image slot.
 */
export function kontextAspectRatioFor(aspectRatio: ImageAspectRatio): ImageAspectRatio {
  if (KONTEXT_ASPECT_RATIOS.includes(aspectRatio)) return aspectRatio;
  const wanted = ratioValue(aspectRatio);
  return KONTEXT_ASPECT_RATIOS.reduce((best, candidate) =>
    Math.abs(ratioValue(candidate) - wanted) < Math.abs(ratioValue(best) - wanted)
      ? candidate
      : best,
  );
}

/**
 * Is this a product photo we may hand to the provider?
 *
 * **HTTPS ONLY, AND NEVER ONE OF OUR OWN ASSET PATHS.** A product photo is a
 * public Shopify CDN URL, which Replicate can fetch. This project's own
 * generated bytes are served by an AUTHENTICATED route (D56) — handing one of
 * those to a third party would be asking it to fetch something it cannot read,
 * and a relative path would not be fetchable at all. So the conditioning image
 * is only ever the store's own public photograph.
 */
export function isConditionableImageUrl(value: string | null | undefined): value is string {
  if (typeof value !== "string" || value.trim().length === 0) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Replicate's own delivery hosts. Nothing else is fetched.
 *
 * The third entry is REPLICATE'S Cloudflare R2 account, not R2 as a whole:
 * measured 2026-12-02, a `flux-schnell` prediction returned its output at
 * `https://ai-gateway-outputs.0d37909e38d3e99c29fa2cd343ac421a.r2.cloudflarestorage.com/provider-outputs/…`
 * instead of `replicate.delivery`. Refusing it made every generation read as
 * "a response this app could not read". Allowing all of
 * `r2.cloudflarestorage.com` would let a response steer the fetch to ANY R2
 * bucket on the internet; the account id keeps it to Replicate's own.
 */
export const ALLOWED_OUTPUT_HOSTS: readonly string[] = [
  "replicate.delivery",
  "pbxt.replicate.delivery",
  "0d37909e38d3e99c29fa2cd343ac421a.r2.cloudflarestorage.com",
];

export const REPLICATE_REQUEST_TIMEOUT_MS = 120_000;
export const OUTPUT_FETCH_TIMEOUT_MS = 30_000;
export const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

export interface GeneratedImage {
  bytes: Uint8Array;
  contentType: string;
  /** The ratio we ASKED for. Never a claim about the pixels we got back. */
  aspectRatio: ImageAspectRatio;
}

// RE-EXPORTED so every existing importer is unchanged. It lives in its own pure
// file because a server component asking this question must not pull the queue
// stack — and `ioredis` behind it — into its module graph.
export { isImageGenerationConfigured } from "./image-generation-config";

const NOT_CONFIGURED_MESSAGE =
  "Image generation is not configured on this deployment, so nothing was generated and " +
  "nothing was charged.";

const UNREADABLE =
  "The image service returned a response this app could not read, so no image was saved.";

/**
 * Generate one image. Returns bytes, or a stated refusal.
 *
 * There is no exported "run any model" function, for D43's reason: a generic
 * escape hatch makes the model, the input schema and the metering the caller's
 * judgement, and the first caller to get it wrong bills a video generation as
 * one image.
 */
export async function generateImage(options: {
  workspaceId: string;
  prompt: string;
  aspectRatio: ImageAspectRatio;
  /**
   * The card's own product photograph, when it has one.
   *
   * ITS PRESENCE CHOOSES THE MODEL — see `IMAGE_EDIT_MODEL`. This is the
   * reference's rule, and it is what makes a generated picture show the
   * merchant's actual product instead of an invented one.
   */
  productImageUrl?: string | null;
}): Promise<AiResult<GeneratedImage>> {
  const token = (process.env.REPLICATE_API_TOKEN ?? "").trim();
  if (token.length === 0) {
    return { ok: false, code: "not_configured", message: NOT_CONFIGURED_MESSAGE, retryable: false };
  }

  // ── 1. the per-workspace rate limit ─────────────────────────────────────
  const limit = await consumeRateLimit(redisRateLimitStore, {
    workspaceId: options.workspaceId,
    resource: "replicate_generation",
  });
  if (!limit.allowed) {
    return {
      ok: false,
      code: "rate_limited_locally",
      message: limit.message,
      retryable: true,
      retryAfterMs: limit.retryAfterMs,
    };
  }

  // ── 2. the per-workspace cost reservation ───────────────────────────────
  const reservation = await reserveWorkspaceCost(mongoCostLedger, {
    workspaceId: options.workspaceId,
    provider: "replicate",
    units: 1,
  });
  if (!reservation.allowed) {
    return { ok: false, code: "cost_ceiling", message: reservation.message, retryable: false };
  }

  let spent = false;

  try {
    // ── THE PRODUCT PHOTO CHOOSES THE MODEL (the reference's own rule) ────
    const conditioning = isConditionableImageUrl(options.productImageUrl)
      ? options.productImageUrl
      : null;
    const model = conditioning ? IMAGE_EDIT_MODEL : IMAGE_MODEL;
    const askedRatio = conditioning
      ? kontextAspectRatioFor(options.aspectRatio)
      : options.aspectRatio;

    const input = conditioning
      ? {
          prompt: options.prompt,
          // The merchant's own photograph, re-staged rather than described.
          input_image: conditioning,
          aspect_ratio: askedRatio,
          output_format: "png",
        }
      : {
          prompt: options.prompt,
          aspect_ratio: askedRatio,
          output_format: "jpg",
          num_outputs: 1,
          disable_safety_checker: false,
        };

    let response: Response;
    try {
      spent = true;
      response = await fetch(`${REPLICATE_HOST}/v1/models/${model}/predictions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          // Finishes the prediction on this request, so no polling loop and no
          // job that has to survive one.
          prefer: "wait",
        },
        body: JSON.stringify({ input }),
        signal: AbortSignal.timeout(REPLICATE_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const timedOut = err instanceof Error && /timeout|abort/i.test(err.name);
      return {
        ok: false,
        code: timedOut ? "timeout" : "network",
        message:
          "The image service could not be reached, so no image was generated. Nothing " +
          "about your ad has changed. Try again shortly.",
        retryable: true,
      };
    }

    if (!response.ok) {
      await response.text().catch(() => "");
      const retryable = response.status === 429 || response.status >= 500;
      return {
        ok: false,
        code: "http",
        message: retryable
          ? "The image service is busy or unavailable right now, so no image was generated."
          : "The image service refused this request, so no image was generated.",
        retryable,
      };
    }

    let outputUrl: string;
    try {
      outputUrl = firstOutputUrl(await response.json());
    } catch {
      return { ok: false, code: "malformed_response", message: UNREADABLE, retryable: true };
    }

    // The ratio we ASKED FOR — which on the edit path may be Kontext's nearest.
    return fetchOutput(outputUrl, askedRatio);
  } finally {
    if (!spent) {
      await releaseWorkspaceCost(mongoCostLedger, {
        workspaceId: options.workspaceId,
        provider: "replicate",
        units: 1,
      }).catch(() => undefined);
    }
  }
}

/**
 * The one output URL, from a prediction payload.
 *
 * REFUSES A HOST OUTSIDE THE ALLOW-LIST. See the header: the risk this closes
 * is a provider response steering a server-side fetch, and "is it a public
 * https address" would not close it.
 */
export function firstOutputUrl(payload: unknown): string {
  const output = (payload as { output?: unknown } | null)?.output;
  const candidate = Array.isArray(output) ? output[0] : output;
  if (typeof candidate !== "string" || candidate.length === 0) {
    throw new Error("no output url");
  }
  assertAllowedOutputUrl(candidate);
  return candidate;
}

export function assertAllowedOutputUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("output url is not a url");
  }
  if (url.protocol !== "https:") throw new Error("output url is not https");
  const host = url.hostname.toLowerCase();
  const allowed = ALLOWED_OUTPUT_HOSTS.some(
    (candidate) => host === candidate || host.endsWith(`.${candidate}`),
  );
  if (!allowed) throw new Error("output url host is not an allowed delivery host");
  return url;
}

async function fetchOutput(
  outputUrl: string,
  aspectRatio: ImageAspectRatio,
): Promise<AiResult<GeneratedImage>> {
  let response: Response;
  try {
    response = await fetch(outputUrl, { signal: AbortSignal.timeout(OUTPUT_FETCH_TIMEOUT_MS) });
  } catch {
    return {
      ok: false,
      code: "network",
      message:
        "The generated image could not be downloaded, so nothing was saved. The generation " +
        "itself has already been counted against this workspace's usage.",
      retryable: true,
    };
  }

  if (!response.ok) {
    return { ok: false, code: "http", message: UNREADABLE, retryable: true };
  }

  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      code: "malformed_response",
      message: "The generated image was larger than this app will store, so it was discarded.",
      retryable: false,
    };
  }

  const buffer = new Uint8Array(await response.arrayBuffer());
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      code: "malformed_response",
      message: "The generated image was empty or too large, so it was discarded.",
      retryable: false,
    };
  }

  const contentType = normalizeImageType(response.headers.get("content-type"));
  if (contentType === null) {
    return {
      ok: false,
      code: "malformed_response",
      message: "The image service returned a file type this app does not store.",
      retryable: false,
    };
  }

  return { ok: true, value: { bytes: buffer, contentType, aspectRatio } };
}

/**
 * The image types this project stores. AN ALLOW-LIST, because the stored object
 * is later served back to a browser: an unexpected `Content-Type` on a
 * merchant-visible URL is how a stored file becomes an executed script.
 */
export const STORABLE_IMAGE_TYPES: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

export function normalizeImageType(header: string | null): string | null {
  const value = (header ?? "").split(";")[0].trim().toLowerCase();
  return value in STORABLE_IMAGE_TYPES ? value : null;
}

export function extensionForImageType(contentType: string): string {
  const extension = STORABLE_IMAGE_TYPES[contentType.toLowerCase()];
  if (!extension) throw new Error(`Unsupported image type "${contentType}".`);
  return extension;
}
