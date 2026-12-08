// Ported from the SaaS `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/creative/product-image/route.ts` (Phase 8).
// Changed only where the conversion forces it:
//   · S3/S6: `currentUserId()` + `assertWorkspaceAccess(userId, id)` become
//     `requireWorkspace(request)` as the first statement; the workspace is the session's, `id` is
//     its own `_id` (never a URL segment) and the actor id is the Shopify staff `sub`.
//   · Links: `contentPath` is `/api/creative-assets/{assetId}/content` (no workspace segment, S3).
// Validation, refusals, repos, statuses and messages are the SaaS's unchanged.
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import { findMetaAdPlan } from "@/lib/db/repo/meta-ad-plans";
import { findShopifyProductForWorkspace } from "@/lib/db/repo/shopify-products";
import {
  createImportedCreativeAsset,
  markAssetFailed,
  markAssetReady,
} from "@/lib/db/repo/creative";
import { subjectFromRow } from "@/lib/shopify/ad-subject";
import { importImageFromUrl } from "@/lib/creative/image-import";
import { readImageDimensions } from "@/lib/creative/image-dimensions";
import { putCreativeAsset } from "@/lib/creative/asset-storage";
import { workspaceFingerprint } from "@/lib/queue/keys";
import { serializeDoc } from "@/lib/db/serialize";

// ─────────────────────────────────────────────────────────────────────────────
// COPY ONE OF THE SELECTED PRODUCT'S OWN PHOTOGRAPHS INTO THIS AD'S IMAGES.
//
// ── WHAT THIS ROUTE IS NOT ──
//
// It is not a second media system, and it does not attach anything to the
// merchant's Meta account. It produces exactly what a generation produces — one
// `creative_assets` row with its bytes in this workspace's own S3 prefix — and
// then stops. Choosing it is still `POST …/creative/assets`, which is still the
// only thing that uploads to Meta and records an `image_hash` (D59: the app
// proposes, a person selects).
//
// ── THE CLIENT NAMES AN IMAGE; IT DOES NOT NAME A PRODUCT ──
//
// The product comes from the AD'S OWN STORED SUBJECT (`shopifyProductRef`), read
// back through `findShopifyProductForWorkspace(workspaceId, …)`. A request
// cannot say which product it is about, cannot supply a title or a price, and
// cannot supply a URL that is not already on that row: the one field it sends is
// matched against the row's stored images and refused if it is not one of them.
// So the worst a forged body can do is name an image the merchant's own product
// does not have, and be told so.
//
// That is also why a STALE reference is a stated refusal rather than an empty
// list — a product deleted from Shopify since the last sync has no row, and
// "sync again" is a thing a merchant can act on.
//
// ── THE ROW EXISTS BEFORE THE BYTES DO ──
//
// `queued` → store the bytes → `markAssetReady`, which is the SAME lifecycle and
// the same two repository functions the generation job uses. A failure between
// them leaves a `failed` row carrying a classified code, not a `ready` row
// pointing at an empty key — "the bytes are stored BEFORE the row claims they
// exist", unchanged from Step 6d.
//
// NO SHOPIFY CREDENTIAL IS INVOLVED. A product image URL is public on the
// merchant's storefront CDN; this route holds no token, calls no Admin API and
// consumes none of the store's API budget.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ metaPipelineId: string }> };

const importSchema = z.object({
  /** Must be one of the stored product's own image URLs. Verified below. */
  imageUrl: z.string().trim().min(1).max(2000),
});

export async function POST(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const userId = auth.session.staffUserId;
  const { metaPipelineId } = await ctx.params;

  const pipeline = await findMetaPipeline(workspace._id, metaPipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This Meta campaign was not found." }, { status: 404 });
  }

  const parsed = importSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Name the product image to use." }, { status: 400 });
  }

  // ── the product is the AD'S, never the request's ────────────────────────
  const adRow = await findMetaAdPlan(workspace._id, metaPipelineId);
  const subject = subjectFromRow(adRow);
  if (subject.kind !== "shopify_product" || !subject.shopifyProductRef) {
    return NextResponse.json(
      {
        error:
          "This ad is not about a Shopify product yet. Choose the product it advertises " +
          "first, then its photos can be used here.",
      },
      { status: 409 },
    );
  }

  const product = await findShopifyProductForWorkspace(
    workspace._id,
    subject.shopifyProductRef,
  );
  if (!product) {
    return NextResponse.json(
      {
        error:
          "The product this ad is about is no longer in your synced catalogue, so its " +
          "photos cannot be read. Sync your store again, or choose another product.",
      },
      { status: 409 },
    );
  }

  // THE ONE FIELD THE CLIENT SENT, MATCHED AGAINST THE ROW. An exact match, not
  // a host check or a prefix: the set of usable URLs is small, known, and ours.
  const imageUrl = product.images.find((image) => image.url === parsed.data.imageUrl)?.url;
  if (!imageUrl) {
    return NextResponse.json(
      {
        error:
          "That image is not one of this product's photos. It may have changed since the " +
          "last sync — sync your store again to refresh them.",
      },
      { status: 400 },
    );
  }

  // ── EVERY WRITE BELOW IS HANDLED, AND THAT IS THE FIX ───────────────────
  //
  // These calls used to run bare, so anything they threw became a 500 with an
  // EMPTY BODY: the merchant pressed "Use this image", nothing happened, and
  // nothing on screen or in the response said why. This project has already
  // recorded that a 500 with an empty body is its own defect, on the relaunch
  // route, for the same reason.
  //
  // The failure that provoked it is worth naming, because it is not a bug in
  // this route: a dev server started before `placement`, `aspectRatio` and
  // `model` became nullable still holds the OLD compiled model on mongoose's
  // singleton — models are cached across Next's HMR — and that model rejects
  // the nulls an imported photo legitimately has. The same request succeeds
  // against a freshly started server. The schema contract is pinned by test so
  // a re-tightening is caught, and the route now FAILS LEGIBLY whatever the
  // cause, rather than silently.
  //
  // Nothing is logged: a creative route may not log at all, and the sentence
  // the merchant reads is the thing that actually matters here.
  let asset: Awaited<ReturnType<typeof createImportedCreativeAsset>>;
  try {
    asset = await createImportedCreativeAsset(workspace._id, {
      metaPipelineId,
      sourceProductId: product._id,
      sourceImageUrl: imageUrl,
      // Provenance with the workspace hashed IN (§3.6.3), so two workspaces
      // holding the same store's photo never share a fingerprint.
      briefFingerprint: workspaceFingerprint(workspace._id, [
        "shopify_product_image",
        product._id,
        imageUrl,
      ]),
      requestedByUserId: userId,
    });
  } catch {
    return NextResponse.json(
      {
        error:
          "That product photo could not be prepared, so nothing was copied and your ad is " +
          "unchanged. If this keeps happening, the app is running against an out-of-date " +
          "copy of its own data model and needs restarting.",
      },
      { status: 500 },
    );
  }

  const imported = await importImageFromUrl(imageUrl);
  if (!imported.ok) {
    // A bookkeeping failure must not replace the reason the merchant needs.
    await markAssetFailed(workspace._id, asset._id, "generation_failed").catch(() => undefined);
    return NextResponse.json({ error: imported.message }, { status: 502 });
  }

  let stored: { key: string; byteSize: number };
  try {
    stored = await putCreativeAsset({
      workspaceId: workspace._id,
      assetId: asset._id,
      bytes: imported.bytes,
      contentType: imported.contentType,
    });
  } catch {
    await markAssetFailed(workspace._id, asset._id, "generation_failed").catch(() => undefined);
    return NextResponse.json(
      {
        error:
          "That image was downloaded but could not be saved, so it is not available to " +
          "this ad. Your ad is unchanged. Trying again is safe.",
      },
      { status: 502 },
    );
  }

  // THE SHAPE IS READ FROM THE FILE'S OWN HEADER, and a header this app cannot
  // read is `null` rather than an error: the photo is already stored and the ad
  // is fine without a measurement — `checkAdMedia` simply says the shape is
  // unknown, which is what it said for every imported image before 4B.
  const dimensions = readImageDimensions(imported.bytes);

  // THE BYTES ARE ALREADY STORED BY THIS POINT, so a failure here is not "the
  // photo could not be copied" — it is "it was copied and this app could not
  // record it", and the merchant is told that rather than a guess.
  let ready: Awaited<ReturnType<typeof markAssetReady>> = null;
  try {
    ready = await markAssetReady(workspace._id, asset._id, {
      s3Key: stored.key,
      contentType: imported.contentType,
      byteSize: stored.byteSize,
      width: dimensions?.width ?? null,
      height: dimensions?.height ?? null,
    });
  } catch {
    ready = null;
  }

  if (!ready) {
    return NextResponse.json(
      {
        error:
          "That photo was copied but could not be recorded, so it is not available to this " +
          "ad yet. Your ad is unchanged.",
      },
      { status: 500 },
    );
  }

  return NextResponse.json({
    asset: serializeDoc(ready),
    // The same shape the asset list returns, so the panel renders it identically.
    contentPath: `/api/creative-assets/${asset._id}/content`,
    message:
      "This photo is now one of this ad's images. Nothing has reached Meta yet — choosing " +
      "it is what uploads it to your ad account.",
  });
}
