// Ported from the SaaS `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad-images/upload/route.ts`
// (Phase 8). Changed only where the conversion forces it (S3/S6): it runs `requireWorkspace(request)`
// as the first statement (the verified session token, never a URL id), `params` no longer carries a
// workspace `id`, and audit/provenance user ids are the Shopify staff `sub`. Validation, refusals,
// repos, enqueue, audit, status codes and messages are the SaaS's.
import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { findMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import {
  createUploadedCreativeAsset,
  markAssetReady,
  markAssetFailed,
} from "@/lib/db/repo/creative";
import {
  createAdImage,
  findAdImage,
  attachAdImageRatio,
} from "@/lib/db/repo/meta-ad-images";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { putCreativeAsset } from "@/lib/creative/asset-storage";
import { workspaceFingerprint } from "@/lib/queue/keys";
import { aspectRatioForPlacement } from "@/lib/creative/placements";
import { AD_IMAGE_SENDABLE_TYPES, isAdImagePlacement, slotFor } from "@/lib/meta-ads/ad-images";
import { assertScopeOfAd } from "@/lib/meta-ads/ad-image-view";

// ─────────────────────────────────────────────────────────────────────────────
// THE MERCHANT'S OWN ARTWORK. **ONE SHAPE PER REQUEST, STORED AS GIVEN.**
//
// ── NOTHING IS CROPPED, RESIZED OR RE-ENCODED ──
//
// D55, and here it is also the product requirement: a design somebody made is
// not ours to re-frame. So the bytes are stored EXACTLY as they arrived, under
// this workspace's own prefix, and served through the authenticated route every
// other asset uses (D56). There is no `sharp` in this project and this path
// needs none — which is only true because a merchant uploads one file per SHAPE
// rather than one file we then cut three ways.
//
// ── ONE SHAPE PER REQUEST, ACCUMULATING ONTO ONE LOGICAL IMAGE ──
//
// A merchant may have a tighter 9:16 crop for Stories and a wider 1:1 for the
// feed. Each lands on the SAME `MetaAdImage` row, so the three tabs are one card
// and one approval — and a shape they never upload stays honestly empty instead
// of being invented from another.
//
// ── NO PUBLIC URL IS EVER CREATED ──
//
// The object is private. Nothing here returns a bucket URL, and nothing presigns
// one; the only way to the pixels is the workspace-scoped content route.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ metaPipelineId: string }> };

/** Meta's own accepted still formats. Anything else is refused, not converted. */
const ALLOWED_TYPES = AD_IMAGE_SENDABLE_TYPES;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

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

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json({ error: "That upload could not be read." }, { status: 400 });
  }

  const file = form.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "Choose an image to upload." }, { status: 400 });
  }
  if (!ALLOWED_TYPES.includes(file.type)) {
    return NextResponse.json(
      { error: "Use a JPEG, PNG or WebP image — this app does not convert other formats." },
      { status: 400 },
    );
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return NextResponse.json({ error: "That image is over 10MB." }, { status: 400 });
  }

  const placement = form.get("placement");
  if (typeof placement !== "string" || !isAdImagePlacement(placement)) {
    return NextResponse.json(
      { error: "Say which shape this picture is for." },
      { status: 400 },
    );
  }

  const productRaw = form.get("shopifyProductRef");
  const productRef =
    typeof productRaw === "string" && productRaw.trim().length > 0 ? productRaw.trim() : null;

  const scope = await assertScopeOfAd(workspace._id, metaPipelineId, productRef);
  if (!scope.ok) {
    return NextResponse.json({ error: scope.message }, { status: 400 });
  }

  // ── WHICH LOGICAL IMAGE THIS SHAPE JOINS ────────────────────────────────
  //
  // An explicit target accumulates onto the card already on screen, so a second
  // and third shape land on ONE card rather than making three. It is re-read
  // workspace-scoped and checked to be an upload for THIS scope — a client
  // cannot push its artwork onto a generated set, or onto another card.
  const targetRaw = form.get("adImageId");
  const targetId = typeof targetRaw === "string" && targetRaw.length > 0 ? targetRaw : null;

  let adImageId: string;
  if (targetId) {
    const existing = await findAdImage(workspace._id, targetId);
    if (
      !existing ||
      existing.metaPipelineId !== metaPipelineId ||
      (existing.shopifyProductRef ?? null) !== productRef ||
      existing.source !== "upload"
    ) {
      return NextResponse.json(
        { error: "That picture is no longer available. Upload it again." },
        { status: 404 },
      );
    }
    adImageId = existing._id;
  } else {
    const created = await createAdImage(workspace._id, {
      metaPipelineId,
      shopifyProductRef: productRef,
      source: "upload",
      requestedByUserId: userId,
    });
    adImageId = created._id;
  }

  // ── THE ROW BEFORE THE BYTES ────────────────────────────────────────────
  const asset = await createUploadedCreativeAsset(workspace._id, {
    metaPipelineId,
    placement,
    aspectRatio: aspectRatioForPlacement(placement),
    briefFingerprint: workspaceFingerprint(workspace._id, [
      "merchant_upload",
      metaPipelineId,
      productRef ?? "ad",
      placement,
    ]),
    requestedByUserId: userId,
  });

  let stored: { key: string; byteSize: number };
  try {
    stored = await putCreativeAsset({
      workspaceId: workspace._id,
      assetId: asset._id,
      bytes: new Uint8Array(await file.arrayBuffer()),
      contentType: file.type,
    });
  } catch {
    await markAssetFailed(workspace._id, asset._id, "generation_failed").catch(() => undefined);
    return NextResponse.json(
      {
        error:
          "That image could not be saved, so it is not attached to your ad. Nothing else " +
          "has changed — try again.",
      },
      { status: 500 },
    );
  }

  await markAssetReady(workspace._id, asset._id, {
    s3Key: stored.key,
    contentType: file.type,
    byteSize: stored.byteSize,
    // NOT MEASURED, AND SAID SO. This app does not read pixels out of a file,
    // so claiming the dimensions of the slot would be a measurement nobody made.
    // The SHAPE ASKED FOR is on the row as `aspectRatio`, which is the honest
    // half of it.
    width: null,
    height: null,
  });

  await attachAdImageRatio(workspace._id, adImageId, placement, asset._id);

  await appendAuditLog({
    workspaceId: workspace._id,
    userId,
    action: "creative.image_uploaded",
    outcome: "success",
    platform: "meta",
    detail: {
      metaPipelineId,
      adImageId,
      assetId: asset._id,
      shopifyProductRef: productRef,
      placement,
      byteSize: stored.byteSize,
    },
  });

  return NextResponse.json({
    adImageId,
    placement,
    assetId: asset._id,
    label: slotFor(placement)?.label ?? placement,
  });
}
