import {
  createImportedCreativeAsset,
  findCreativeAssetsByIds,
  markAssetFailed,
  markAssetReady,
} from "../db/repo/creative";
import {
  approveAdImage,
  attachAdImageRatio,
  createAdImage,
  listAdImages,
  unapproveAdImage,
} from "../db/repo/meta-ad-images";
import { importImageFromUrl } from "../creative/image-import";
import { putCreativeAsset } from "../creative/asset-storage";
import { readImageDimensions } from "../creative/image-dimensions";
import { workspaceFingerprint } from "../queue/keys";

// ─────────────────────────────────────────────────────────────────────────────
// "USE THIS PRODUCT PHOTO" — MAKE IT SOMETHING THE LAUNCH CAN SEND.
//
// ── THE ROOT CAUSE THIS FIXES ──
//
// Choosing a product photo on the Ad images step wrote only the Shopify URL
// onto the card (`card.imageUrl`). The launch sends only an APPROVED ad image
// backed by STORED bytes — Meta is uploaded bytes, never handed a store's URL —
// so a product-photo card was always refused at launch, however clearly the
// screen showed it as the card's picture.
//
// ── WHAT CHOOSING DOES NOW ──
//
// The photo is COPIED in, by the same steps the older product-image route
// already used — `importImageFromUrl` (SSRF-checked, type- and size-limited),
// `putCreativeAsset`, `readImageDimensions`, `markAssetReady` — and recorded as
// a `product_photo` ad image for THIS card, then made the card's image. Choosing
// IS the decision, so there is no separate Approve step; the launch resolver
// then finds it exactly as it finds an approved upload.
//
// Choosing the same photo again reuses the stored copy rather than importing it
// twice. A photo that cannot be copied is REFUSED with the reason, and nothing
// about the card changes — so the launch blocker stays, and says why.
// ─────────────────────────────────────────────────────────────────────────────

/** The slot a product photo fills — the shape a carousel card renders at. */
export const PRODUCT_PHOTO_PLACEMENT = "feed_square";

export interface ProductPhotoPorts {
  importImage: typeof importImageFromUrl;
  store: typeof putCreativeAsset;
}

export function defaultProductPhotoPorts(): ProductPhotoPorts {
  return { importImage: importImageFromUrl, store: putCreativeAsset };
}

export type ProductPhotoSelection =
  | { ok: true; adImageId: string; assetId: string; reused: boolean; width: number | null; height: number | null }
  | { ok: false; status: number; message: string };

export async function selectProductPhoto(
  input: {
    workspaceId: string;
    metaPipelineId: string;
    /** The card's product. Its OWN row, read workspace-scoped by the caller. */
    product: { _id: string; images: readonly { url: string }[] };
    imageUrl: string;
    userId: string | null;
  },
  ports: ProductPhotoPorts = defaultProductPhotoPorts(),
): Promise<ProductPhotoSelection> {
  // THE URL MUST BE ONE OF THIS PRODUCT'S OWN PHOTOS — an exact match against
  // the stored row. Nothing is fetched that the catalogue did not name.
  const imageUrl = input.product.images.find((image) => image.url === input.imageUrl)?.url;
  if (!imageUrl) {
    return {
      ok: false,
      status: 400,
      message:
        "That image is not one of this product's photos. It may have changed since the last " +
        "sync — sync your store again to refresh them.",
    };
  }

  const scopeRef = input.product._id;

  // ── ALREADY COPIED? Reuse it — a second import would store the same bytes twice.
  const images = (await listAdImages(input.workspaceId, input.metaPipelineId)).filter(
    (image) => image.source === "product_photo" && (image.shopifyProductRef ?? null) === scopeRef,
  );
  const assets = await findCreativeAssetsByIds(
    input.workspaceId,
    input.metaPipelineId,
    images.flatMap((image) => (image.ratios ?? []).map((ratio) => ratio.assetId)),
  );
  const assetById = new Map(assets.map((asset) => [asset._id, asset]));
  for (const image of images) {
    const asset = assetById.get(image.ratios?.[0]?.assetId ?? "");
    if (
      asset &&
      asset.sourceImageUrl === imageUrl &&
      (asset.status === "ready" || asset.status === "attached") &&
      asset.s3Key
    ) {
      await approveAdImage(input.workspaceId, input.metaPipelineId, image._id);
      return {
        ok: true,
        adImageId: image._id,
        assetId: asset._id,
        reused: true,
        width: asset.width ?? null,
        height: asset.height ?? null,
      };
    }
  }

  // ── COPY IT IN — the older product-image route's own steps ──────────────
  let asset: Awaited<ReturnType<typeof createImportedCreativeAsset>>;
  try {
    asset = await createImportedCreativeAsset(input.workspaceId, {
      metaPipelineId: input.metaPipelineId,
      sourceProductId: scopeRef,
      sourceImageUrl: imageUrl,
      // Workspace hashed IN (§3.6.3): two workspaces holding the same store's
      // photo never share a fingerprint.
      briefFingerprint: workspaceFingerprint(input.workspaceId, [
        "shopify_product_image",
        scopeRef,
        imageUrl,
      ]),
      requestedByUserId: input.userId,
    });
  } catch {
    return {
      ok: false,
      status: 500,
      message: "That product photo could not be prepared, so nothing was copied and the card is unchanged.",
    };
  }

  const imported = await ports.importImage(imageUrl);
  if (!imported.ok) {
    await markAssetFailed(input.workspaceId, asset._id, "generation_failed").catch(() => undefined);
    // The importer's own sentence — why THIS photo cannot be used.
    return { ok: false, status: 502, message: imported.message };
  }

  let stored: { key: string; byteSize: number };
  try {
    stored = await ports.store({
      workspaceId: input.workspaceId,
      assetId: asset._id,
      bytes: imported.bytes,
      contentType: imported.contentType,
    });
  } catch {
    await markAssetFailed(input.workspaceId, asset._id, "generation_failed").catch(() => undefined);
    return {
      ok: false,
      status: 502,
      message: "That photo was downloaded but could not be saved, so the card is unchanged. Trying again is safe.",
    };
  }

  // MEASURED FROM THE FILE'S OWN HEADER; `null` when it cannot be read — never
  // a guess at the slot's size.
  const dimensions = readImageDimensions(imported.bytes);
  const ready = await markAssetReady(input.workspaceId, asset._id, {
    s3Key: stored.key,
    contentType: imported.contentType,
    byteSize: stored.byteSize,
    width: dimensions?.width ?? null,
    height: dimensions?.height ?? null,
  });
  if (!ready) {
    return {
      ok: false,
      status: 500,
      message: "That photo was copied but could not be recorded, so the card is unchanged.",
    };
  }

  const adImage = await createAdImage(input.workspaceId, {
    metaPipelineId: input.metaPipelineId,
    shopifyProductRef: scopeRef,
    source: "product_photo",
    requestedByUserId: input.userId,
  });
  await attachAdImageRatio(input.workspaceId, adImage._id, PRODUCT_PHOTO_PLACEMENT, asset._id);
  // CHOOSING IS THE DECISION. The same approval an upload gets, applied here —
  // so the launch resolver reads it by the one rule it already has.
  await approveAdImage(input.workspaceId, input.metaPipelineId, adImage._id);

  return {
    ok: true,
    adImageId: adImage._id,
    assetId: asset._id,
    reused: false,
    width: dimensions?.width ?? null,
    height: dimensions?.height ?? null,
  };
}

/**
 * The card's product photo is no longer chosen. Its stored copy is kept (a
 * re-choose reuses it) but stops being the card's image — so the launch blocks
 * again until something is chosen, which is the truth.
 */
export async function releaseProductPhoto(input: {
  workspaceId: string;
  metaPipelineId: string;
  productRef: string;
}): Promise<void> {
  const images = await listAdImages(input.workspaceId, input.metaPipelineId);
  for (const image of images) {
    if (
      image.source === "product_photo" &&
      (image.shopifyProductRef ?? null) === input.productRef &&
      image.approvedAt !== null
    ) {
      await unapproveAdImage(input.workspaceId, image._id);
    }
  }
}
