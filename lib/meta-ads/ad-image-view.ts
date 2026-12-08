import { listAdImages } from "../db/repo/meta-ad-images";
import { listCreativeAssets } from "../db/repo/creative";
import { findShopifyProductForWorkspace } from "../db/repo/shopify-products";
import { findMetaAdPlan } from "../db/repo/meta-ad-plans";
import { adFormatFromRow } from "./ad-format";
import {
  adImageReadiness,
  resolveScopeImage,
  type AdImageScope,
  type AdImageView,
  type AdImageSource,
} from "./ad-images";
import type { MetaPlacementValue } from "../creative/placements";

// ─────────────────────────────────────────────────────────────────────────────
// EVERYTHING THE AD IMAGES SCREEN RENDERS, ASSEMBLED ON THE SERVER.
//
// ── THE SCOPES COME FROM THE AD, NEVER FROM THE REQUEST ──
//
// Which products this screen shows is decided by the ad's own stored cards — the
// products the merchant selected on the Ad step. A single-image ad has one
// scope; a carousel has one per card, in the order Meta will show them. So the
// pictures and the ad can never disagree about what is being advertised, and a
// client cannot ask for a scope the ad does not have.
//
// ── EVERY PRODUCT IS READ WORKSPACE-SCOPED ──
//
// A card holds a `ShopifyProduct._id`, and every one of them is turned into a
// ROW here (invariant 3). The photos offered in the picker are that row's own
// images — this app never builds a Shopify URL and never trusts one from a
// client.
//
// ── PRECEDENCE IS DECIDED ONCE, HERE ──
//
// `resolveScopeImage` is pure and is the only thing that says what a scope's ad
// would use. The screen renders its answer; it does not re-derive one.
// ─────────────────────────────────────────────────────────────────────────────

export interface AdImagesPageView {
  format: string;
  scopes: AdImageScope[];
  readiness: ReturnType<typeof adImageReadiness>;
  /** What each scope resolves to, keyed by scope — for the badges. */
  resolution: Record<string, ReturnType<typeof resolveScopeImage>>;
}

/** The key a scope is addressed by. Null (the ad's own slot) needs a name. */
export function scopeKey(productRef: string | null): string {
  return productRef ?? "__ad__";
}

/**
 * Build the whole screen's data from stored state.
 *
 * NO PROVIDER CALL, NO GRAPH CALL, NO MODEL CALL. Every value is a row this
 * workspace already owns or a pure function over one — a page load never spends
 * (§3.6.5).
 */
export async function loadAdImagesView(
  workspaceId: string,
  metaPipelineId: string,
  /** Turns an asset id into the path its bytes are served from, or null. */
  contentPathFor: (assetId: string, status: string) => string | null,
): Promise<AdImagesPageView> {
  const adRow = await findMetaAdPlan(workspaceId, metaPipelineId);
  const format = adFormatFromRow(adRow);

  const [images, assets] = await Promise.all([
    listAdImages(workspaceId, metaPipelineId),
    listCreativeAssets(workspaceId, metaPipelineId),
  ]);
  const assetById = new Map(assets.map((asset) => [asset._id, asset]));

  // ONE READ PER CARD, workspace-scoped. A product that has left the catalogue
  // resolves to null and its scope says so rather than vanishing — the card is
  // still in the ad, and a merchant needs to see that it cannot be pictured.
  const products = await Promise.all(
    format.cards.map((card) => findShopifyProductForWorkspace(workspaceId, card.shopifyProductRef)),
  );

  const viewsFor = (productRef: string | null): AdImageView[] =>
    images
      .filter((image) => (image.shopifyProductRef ?? null) === productRef)
      .map((image) => ({
        id: image._id,
        source: image.source as AdImageSource,
        // The store photo a `product_photo` image was copied from, off its asset
        // — so the screen marks the photo that is actually in use.
        sourceImageUrl:
          assetById.get((image.ratios ?? [])[0]?.assetId ?? "")?.sourceImageUrl ?? null,
        approved: image.approvedAt !== null,
        createdAt: image.createdAt.toISOString(),
        ratios: (image.ratios ?? []).map((ratio) => {
          const asset = assetById.get(ratio.assetId);
          return {
            placement: ratio.placement as MetaPlacementValue,
            assetId: ratio.assetId,
            // A pointer whose asset row is gone reads as failed rather than as
            // ready-with-no-bytes, which would render a broken picture.
            status: asset?.status ?? "failed",
            contentPath: asset ? contentPathFor(asset._id, asset.status) : null,
            failureCode: asset?.lastErrorCode ?? null,
            // Surfaced, never derived: the asset row is already in hand here.
            width: asset?.width ?? null,
            height: asset?.height ?? null,
          };
        }),
      }));

  const scopes: AdImageScope[] =
    format.cards.length > 0
      ? format.cards.map((card, index) => {
          const product = products[index];
          return {
            productRef: card.shopifyProductRef,
            productTitle: product?.title ?? null,
            productImages: product ? product.images.map((image) => image.url) : [],
            // THE CARD'S OWN STORED CHOICE. Null means "the product's first
            // photo", which `resolveScopeImage` reads from the list above —
            // there is no second place this is recorded.
            chosenProductImage: card.imageUrl,
            images: viewsFor(card.shopifyProductRef),
          };
        })
      : [
          {
            // AN AD WITH NO CARDS still has one picture to make: a service or a
            // custom product advertises something, it just is not a catalogue
            // row. It has no product photo to fall back on, so its only paths
            // are generate and upload.
            productRef: null,
            productTitle: null,
            productImages: [],
            chosenProductImage: null,
            images: viewsFor(null),
          },
        ];

  const resolution: Record<string, ReturnType<typeof resolveScopeImage>> = {};
  for (const scope of scopes) {
    resolution[scopeKey(scope.productRef)] = resolveScopeImage(scope);
  }

  return {
    format: format.format,
    scopes,
    readiness: adImageReadiness(scopes),
    resolution,
  };
}

/**
 * Just the counts, for the flow rail on the OTHER screens.
 *
 * Reuses the one assembler rather than counting a second way, so the rail and
 * the Ad Images screen can never disagree about whether this step is done. It
 * passes no content paths because nothing here renders a picture.
 */
export async function loadAdImageReadiness(
  workspaceId: string,
  metaPipelineId: string,
): Promise<ReturnType<typeof adImageReadiness>> {
  const view = await loadAdImagesView(workspaceId, metaPipelineId, () => null);
  return view.readiness;
}

/**
 * Is this scope one the ad actually has?
 *
 * EVERY WRITE GOES THROUGH THIS. A request names a scope, and a scope is only
 * real if the ad's own cards contain it — otherwise a client could attach a
 * picture to a product the ad does not advertise, or to another tenant's id
 * (which would not be found here either, because the cards are read from this
 * workspace's own ad row).
 */
export async function assertScopeOfAd(
  workspaceId: string,
  metaPipelineId: string,
  productRef: string | null,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const format = adFormatFromRow(await findMetaAdPlan(workspaceId, metaPipelineId));

  if (format.cards.length === 0) {
    if (productRef === null) return { ok: true };
    return {
      ok: false,
      message:
        "This ad has no product cards, so there is no product to add a picture for. " +
        "Choose what the ad advertises on the Ad step first.",
    };
  }

  if (productRef === null) {
    return {
      ok: false,
      message: "Say which product this picture is for — this ad is built from products.",
    };
  }

  const known = format.cards.some((card) => card.shopifyProductRef === productRef);
  if (!known) {
    return {
      ok: false,
      message:
        "That product is not one of this ad's own products. Choose its products on the " +
        "Ad step, then add pictures here.",
    };
  }
  return { ok: true };
}
