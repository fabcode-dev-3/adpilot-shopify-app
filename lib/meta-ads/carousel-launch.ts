import { listAdImages } from "../db/repo/meta-ad-images";
import { findCreativeAssetsByIds, markAssetAttached } from "../db/repo/creative";
import { findShopifyProductForWorkspace } from "../db/repo/shopify-products";
import { readCreativeAsset } from "../creative/asset-storage";
import { uploadMetaAdImage } from "./api";
import { extensionForImageType } from "../images/replicate";
import {
  resolveCarouselCards,
  resolveImageHash,
  type CarouselResolutionPorts,
  type StoredCardForLaunch,
} from "./carousel-cards";
import type { AdCard } from "./ad-format";
import type { CarouselResolution } from "./carousel-cards";

// ─────────────────────────────────────────────────────────────────────────────
// THE DEFAULT `resolveCards` PORT — the reads, joined to the pure resolver.
//
// Everything workspace-scoped: the products, the images and the assets are all
// read with `{ _id, workspaceId }`, so a card can only ever resolve to this
// tenant's own material. The DECISIONS all live in `carousel-cards.ts`, which is
// pure and fixture-driven; this file is the plumbing.
//
// THE PICTURE A CARD SENDS IS THE ONE THE AD IMAGES STEP RESOLVED — an approved
// image for that card, and its feed-square shape, because that is what Meta uses
// for a carousel card. A card falling back to its product photo has no stored
// bytes of its own, and is refused by name rather than sent as something else.
// ─────────────────────────────────────────────────────────────────────────────

/** The shape Meta renders a carousel card at. */
const CARD_PLACEMENT = "feed_square";

/**
 * A placeholder hash for a picture that WOULD be uploaded at launch. Only ever
 * produced in `dryRun`, which builds a plan to judge readiness and never sends it.
 */
export const DRY_RUN_IMAGE_HASH = "__dry_run_pending_upload__";

/**
 * The resolver's ports. In `dryRun` — the readiness check — nothing is read
 * back and nothing reaches Meta: every rule about WHETHER a picture can be sent
 * still runs, and only the upload itself is skipped.
 */
function resolutionPorts(input: {
  workspaceId: string;
  adAccountId: string;
  dryRun?: boolean;
}): CarouselResolutionPorts {
  if (input.dryRun) {
    return {
      readAsset: async () => new Uint8Array(0),
      uploadImage: async () => ({ ok: true, hash: DRY_RUN_IMAGE_HASH }),
      recordHash: async () => {},
    };
  }
  return {
    readAsset: (key) => readCreativeAsset(key),
    uploadImage: async ({ assetId, bytes, contentType }) => {
      const result = await uploadMetaAdImage({
        workspaceId: input.workspaceId,
        adAccountId: input.adAccountId,
        bytes,
        // OUR OWN ASSET ID, never a provider- or merchant-supplied name.
        filename: `${assetId}.${extensionForImageType(contentType ?? "image/jpeg")}`,
      });
      if (!result.ok) {
        return { ok: false, message: result.message };
      }
      return { ok: true, hash: result.value.hash };
    },
    recordHash: async (assetId, hash) => {
      // The same transition the single-image attach makes, so an asset that has
      // reached Meta says so in one vocabulary whichever path put it there.
      await markAssetAttached(input.workspaceId, assetId, hash, new Date());
    },
  };
}

/** The approved image's asset for one scope (a card, or the ad's own `null` slot). */
async function loadScopeAssets(workspaceId: string, metaPipelineId: string) {
  const adImages = await listAdImages(workspaceId, metaPipelineId);
  // BY ID, not the newest-50 list: an approved image must never fall out of view
  // because newer ones were generated after it.
  const assets = await findCreativeAssetsByIds(
    workspaceId,
    metaPipelineId,
    adImages.flatMap((image) => (image.ratios ?? []).map((ratio) => ratio.assetId)),
  );
  const assetById = new Map(assets.map((asset) => [asset._id, asset]));
  return (ref: string | null): StoredCardForLaunch["asset"] => {
    const approved = adImages.find(
      (image) => (image.shopifyProductRef ?? null) === ref && image.approvedAt !== null,
    );
    const ratio =
      approved?.ratios.find((entry) => entry.placement === CARD_PLACEMENT) ??
      approved?.ratios[0] ??
      null;
    const asset = ratio ? (assetById.get(ratio.assetId) ?? null) : null;
    return asset
      ? {
          id: asset._id,
          metaImageHash: asset.metaImageHash ?? null,
          s3Key: asset.s3Key ?? null,
          contentType: asset.contentType ?? null,
          status: asset.status ?? null,
        }
      : null;
  };
}

export async function resolveCarouselCardsForLaunch(input: {
  workspaceId: string;
  metaPipelineId: string;
  adAccountId: string;
  cards: readonly AdCard[];
  /** Judge sendability without reading bytes or uploading. */
  dryRun?: boolean;
}): Promise<CarouselResolution> {
  const assetFor = await loadScopeAssets(input.workspaceId, input.metaPipelineId);

  const stored: StoredCardForLaunch[] = [];
  for (const card of input.cards) {
    const product = await findShopifyProductForWorkspace(
      input.workspaceId,
      card.shopifyProductRef,
    );

    stored.push({
      shopifyProductRef: card.shopifyProductRef,
      headline: card.headline,
      description: card.description,
      productUrl: product?.productUrl ?? null,
      productTitle: product?.title ?? null,
      asset: assetFor(card.shopifyProductRef),
      // What the Ad images screen would be SHOWING for a card with no approved
      // image: the card's chosen photo, or the product's first.
      productPhotoOnly: Boolean(card.imageUrl || (product?.images?.length ?? 0) > 0),
    });
  }

  return resolveCarouselCards(stored, resolutionPorts(input));
}

/**
 * THE SINGLE-IMAGE AD'S PICTURE, by the carousel's own rule.
 *
 * The Ad images step approves an image for the ad's own slot (`null`), and that
 * is what the screen and the preview show. Before this, the launch read only
 * the legacy "selected" creative asset — which nothing in the current flow sets
 * — so an approved image was never sent. `source: "none"` means no image is
 * approved there, and the caller keeps the legacy selection as its fallback.
 */
export async function resolveSingleImageForLaunch(input: {
  workspaceId: string;
  metaPipelineId: string;
  adAccountId: string;
  /**
   * The Ad images scope this ad's picture lives under: its one product's ref
   * when it advertises a product, `null` (the ad's own slot) otherwise — the
   * same keying `loadAdImagesView` uses, so the launch reads the scope the
   * screen showed.
   */
  scopeRef: string | null;
  dryRun?: boolean;
}): Promise<
  | { ok: true; hash: string | null; source: "approved" | "product_photo" | "none" }
  | { ok: false; problems: string[] }
> {
  const asset = (await loadScopeAssets(input.workspaceId, input.metaPipelineId))(input.scopeRef);
  if (!asset) {
    // The screen would be SHOWING the product's photo here — say so, so the
    // caller can refuse with the reason rather than "no image".
    const product = input.scopeRef
      ? await findShopifyProductForWorkspace(input.workspaceId, input.scopeRef)
      : null;
    return {
      ok: true,
      hash: null,
      source: (product?.images?.length ?? 0) > 0 ? "product_photo" : "none",
    };
  }
  const problems: string[] = [];
  const hash = await resolveImageHash({ asset }, "The ad's image", resolutionPorts(input), (m) =>
    problems.push(m),
  );
  return hash ? { ok: true, hash, source: "approved" } : { ok: false, problems };
}
