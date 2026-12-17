import { putCreativeAsset } from "../creative/asset-storage";
import { readImageDimensions } from "../creative/image-dimensions";
import { importImageFromUrl } from "../creative/image-import";
import { generateImage } from "../images/replicate";
import { listGoogleImages, recordGoogleImage } from "../db/repo/google-images";
import { listShopifyProducts } from "../db/repo/shopify-products";
import { loadStoreContext } from "../store/knowledge";
import {
  LOCAL_AI_ASPECT,
  LOCAL_IMAGE_SPECS,
  buildLocalImagePrompt,
  imageRolesFor,
  localImageProblem,
  sourceAllowedFor,
  type LocalImageRole,
  type LocalImageSource,
} from "./local-campaign";

// ─────────────────────────────────────────────────────────────────────────────
// LOCAL STORE VISITS IMAGES — the server half (Phase 2, 2026-12-02).
//
// ONE WRITE PATH. Whatever the source, the merchant crops in the browser and the
// RESULT is uploaded through `storeLocalImage`, which re-reads the real pixel
// size from the bytes (never the client's claim), re-checks it with the same
// `localImageProblem` the launch refuses with, stores the bytes, and only then
// writes the row. AI images and Shopify photos are handed to the browser for
// cropping and are NOT stored until the merchant confirms a crop.
// ─────────────────────────────────────────────────────────────────────────────

/** What the cropper exports. Google also accepts GIF; the crop never makes one. */
export const LOCAL_UPLOAD_TYPES = ["image/jpeg", "image/png"] as const;

export type LocalImageResult<T> = { ok: true; value: T } | { ok: false; status: number; message: string };

export async function storeLocalImage(input: {
  workspaceId: string;
  pipelineId: string;
  /** The draft's campaign type — it decides which images it takes. */
  campaignType: string;
  role: LocalImageRole;
  source: LocalImageSource;
  sourceImageUrl: string | null;
  bytes: Uint8Array;
  contentType: string;
  userId: string | null;
}): Promise<LocalImageResult<{ id: string }>> {
  const spec = LOCAL_IMAGE_SPECS[input.role];
  if (!imageRolesFor(input.campaignType).includes(input.role)) {
    return { ok: false, status: 400, message: `This campaign does not take a ${spec.label.toLowerCase()}.` };
  }
  if (!sourceAllowedFor(input.role, input.source)) {
    return {
      ok: false,
      status: 400,
      message: "The logo must be your own uploaded logo — AutoAds AI does not use an AI or product image as a logo.",
    };
  }
  if (!(LOCAL_UPLOAD_TYPES as readonly string[]).includes(input.contentType)) {
    return { ok: false, status: 400, message: "Upload a JPEG or PNG image." };
  }

  // The REAL size, read from the bytes. A client could claim any size.
  const dimensions = readImageDimensions(input.bytes);
  const problem = localImageProblem(input.role, {
    width: dimensions?.width ?? 0,
    height: dimensions?.height ?? 0,
    byteSize: input.bytes.byteLength,
    contentType: input.contentType,
  });
  if (problem || !dimensions) {
    return { ok: false, status: 400, message: problem ?? "The image's size could not be read." };
  }

  // A Shopify photo must be one of THIS workspace's own product images.
  if (input.source === "product_photo") {
    const owned = await isWorkspaceProductPhoto(input.workspaceId, input.sourceImageUrl);
    if (!owned) {
      return { ok: false, status: 400, message: "That photo is not one of this business's synced Shopify products." };
    }
  }

  const existing = await listGoogleImages(input.workspaceId, input.pipelineId);
  if (existing.filter((row) => row.role === input.role).length >= spec.max) {
    return {
      ok: false,
      status: 409,
      message: `This campaign already has ${spec.max} ${spec.label.toLowerCase()}s, Google's limit. Remove one first.`,
    };
  }

  // Bytes FIRST, then the row: a row never claims an image that was not stored.
  const id = crypto.randomUUID();
  const stored = await putCreativeAsset({
    workspaceId: input.workspaceId,
    assetId: id,
    bytes: input.bytes,
    contentType: input.contentType,
  });
  await recordGoogleImage(input.workspaceId, {
    id,
    pipelineId: input.pipelineId,
    role: input.role,
    source: input.source,
    sourceImageUrl: input.source === "product_photo" ? input.sourceImageUrl : null,
    storageKey: stored.key,
    contentType: input.contentType,
    byteSize: stored.byteSize,
    width: dimensions.width,
    height: dimensions.height,
    createdByUserId: input.userId,
  });
  return { ok: true, value: { id } };
}

/** Exact match against the workspace's synced product images — never a prefix. */
export async function isWorkspaceProductPhoto(workspaceId: string, url: string | null): Promise<boolean> {
  if (!url) return false;
  const products = await listShopifyProducts(workspaceId, { limit: 1000 });
  return products.some((product) => (product.images ?? []).some((image) => image.url === url));
}

/** A product photo's bytes for the cropper. Ownership first, then the SSRF-guarded import. */
export async function fetchProductPhotoForCrop(
  workspaceId: string,
  url: string,
): Promise<LocalImageResult<{ bytes: Uint8Array; contentType: string }>> {
  if (!(await isWorkspaceProductPhoto(workspaceId, url))) {
    return { ok: false, status: 404, message: "That photo is not one of this business's synced Shopify products." };
  }
  const imported = await importImageFromUrl(url);
  if (!imported.ok) return { ok: false, status: 502, message: imported.message };
  return { ok: true, value: { bytes: imported.bytes, contentType: imported.contentType } };
}

/**
 * Generate a candidate image for the cropper. METERED (rate limit + cost
 * ceiling inside `generateImage`); NOT STORED — the merchant crops first.
 */
export async function generateLocalImageForCrop(input: {
  workspaceId: string;
  businessName: string | null;
  role: Exclude<LocalImageRole, "logo">;
}): Promise<LocalImageResult<{ bytes: Uint8Array; contentType: string }>> {
  const store = await loadStoreContext(input.workspaceId);
  const generated = await generateImage({
    workspaceId: input.workspaceId,
    prompt: buildLocalImagePrompt({ businessName: input.businessName, niche: store?.niche ?? null, role: input.role }),
    aspectRatio: LOCAL_AI_ASPECT[input.role],
  });
  if (!generated.ok) {
    return {
      ok: false,
      status: generated.code === "cost_ceiling" ? 402 : generated.code === "rate_limited_locally" ? 429 : 502,
      message: generated.message,
    };
  }
  return { ok: true, value: { bytes: generated.value.bytes, contentType: generated.value.contentType } };
}
