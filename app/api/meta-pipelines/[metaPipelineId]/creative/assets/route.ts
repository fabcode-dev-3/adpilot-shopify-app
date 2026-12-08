// Ported from the SaaS `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/creative/assets/route.ts` (Phase 8).
// Changed only where the conversion forces it:
//   · S3/S6: `currentUserId()` + `assertWorkspaceAccess(userId, id)` become
//     `requireWorkspace(request)` as the first statement; the workspace is the session's, `id` is
//     its own `_id` (never a URL segment) and the actor id is the Shopify staff `sub`.
//   · Links: each asset's `contentPath` is `/api/creative-assets/{assetId}/content` (no workspace
//     segment, S3). The client fetches it with the session token (App Bridge adds it to `fetch`).
// Validation, refusals, repos, statuses and messages are the SaaS's unchanged.
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import {
  listCreativeAssets,
  findCreativeAsset,
  markAssetAttached,
  selectCreativeAsset,
  clearSelectedCreativeAsset,
} from "@/lib/db/repo/creative";
import { findMetaConnection } from "@/lib/db/repo/connections";
import { recordMetaChange } from "@/lib/db/repo/meta-campaigns";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { toPublicMetaConnection } from "@/lib/workspace/serialize";
import { describeMetaConnection } from "@/lib/workspace/meta-connection-state";
import { uploadMetaAdImage } from "@/lib/meta-ads/api";
import { readCreativeAsset, creativeAssetKey } from "@/lib/creative/asset-storage";
import { extensionForImageType } from "@/lib/images/replicate";
import { serializeDocs, serializeDoc } from "@/lib/db/serialize";

// ─────────────────────────────────────────────────────────────────────────────
// GENERATED IMAGES: list them, or choose one for this ad.
//
// GET MAKES NO GRAPH CALL and returns METADATA ONLY — never bytes and never a
// URL to bytes. The pixels are served by
// `/api/creative-assets/:assetId/content`, which re-checks
// workspace access on every request.
//
// ── CHOOSING AN IMAGE IS THE ONE PLACE 6d MUTATES A MERCHANT'S ACCOUNT ──
//
// It uploads the bytes to their Meta ad account and stores the returned
// `image_hash`. The order is the D1 discipline applied to a different kind of
// platform fact:
//
//   1. read the row (`{ _id, workspaceId }`) and RE-DERIVE the S3 key from it,
//      so no key from a request ever reaches storage;
//   2. read the bytes;
//   3. upload to Meta — metered as a WRITE (D43), through the credential
//      boundary, which is the only thing that decrypts a token;
//   4. **only then** write `metaImageHash` and mark the row `attached`;
//   5. change-log it, because an `AdImage` on a merchant's account is a
//      mutation of that account and belongs in the 24-month record.
//
// A failure at step 3 leaves the row `ready` and unselected — nothing local
// claims a Meta object that does not exist.
//
// The upload is done HERE rather than at the end of the generation job on
// purpose: attaching something to a merchant's ad account is an explicit user
// action, not the tail of a background task they may never see.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ metaPipelineId: string }> };

const selectSchema = z.object({
  assetId: z.string().trim().min(1).max(100),
});

export async function GET(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const { metaPipelineId } = await ctx.params;

  const pipeline = await findMetaPipeline(workspace._id, metaPipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This Meta ad build was not found." }, { status: 404 });
  }

  const assets = await listCreativeAssets(workspace._id, metaPipelineId);

  return NextResponse.json({
    assets: serializeDocs(assets).map((asset) => ({
      ...asset,
      // WHERE TO FETCH THE PIXELS, as a path on this app — never a bucket URL
      // and never a signed link. Only a `ready` or `attached` row has bytes.
      contentPath:
        asset.status === "ready" || asset.status === "attached"
          ? `/api/creative-assets/${asset.id}/content`
          : null,
    })),
    note:
      "An image is attached to your Meta ad account only when you choose it. Nothing here " +
      "is public: the pixels are served through this app to you alone.",
  });
}

/**
 * TAKE THE IMAGE OFF THIS AD. Nothing is deleted and nothing reaches Meta.
 *
 * `selectedAt` is the only thing that makes an asset the one the ad will send,
 * so clearing it is exactly "this ad has no image" — the row, its bytes and
 * Meta's own copy all stay where they are, and choosing it again costs no second
 * upload. It is deliberately NOT a delete: a merchant removing an image to try
 * another one has not asked for the first to be destroyed, and this app cannot
 * remove Meta's copy from here anyway, so a route that claimed to would be
 * lying about what it did.
 */
export async function DELETE(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const { metaPipelineId } = await ctx.params;

  const pipeline = await findMetaPipeline(workspace._id, metaPipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This Meta ad build was not found." }, { status: 404 });
  }

  const cleared = await clearSelectedCreativeAsset(workspace._id, metaPipelineId);

  return NextResponse.json({
    cleared,
    message:
      cleared > 0
        ? "This ad no longer has an image. The picture itself is kept — choose it again " +
          "whenever you want it back."
        : "This ad had no image, so nothing changed.",
  });
}

export async function POST(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const userId = auth.session.staffUserId;
  const { metaPipelineId } = await ctx.params;

  const pipeline = await findMetaPipeline(workspace._id, metaPipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This Meta ad build was not found." }, { status: 404 });
  }

  const parsed = selectSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Name the image to use." }, { status: 400 });
  }

  const asset = await findCreativeAsset(workspace._id, parsed.data.assetId);
  if (!asset || asset.metaPipelineId !== metaPipelineId) {
    return NextResponse.json({ error: "That image was not found." }, { status: 404 });
  }

  if (asset.status === "queued") {
    return NextResponse.json(
      { error: "This image is still being generated. Try again once it is ready." },
      { status: 409 },
    );
  }
  if (asset.status === "failed" || !asset.s3Key || !asset.contentType) {
    return NextResponse.json(
      {
        error:
          "This image was not generated successfully, so there is nothing to attach. " +
          "Generate another one.",
      },
      { status: 409 },
    );
  }

  // ── already uploaded: select it, and do NOT pay for a second upload ─────
  if (asset.status === "attached" && asset.metaImageHash) {
    const selected = await selectCreativeAsset(workspace._id, metaPipelineId, asset._id);
    return NextResponse.json({
      asset: selected ? serializeDoc(selected) : null,
      message: "This image is now the one this ad will use. It was already uploaded to Meta.",
    });
  }

  // ── the connection gate, with the same sentence the picker renders ──────
  const connection = await findMetaConnection(workspace._id);
  const view = describeMetaConnection(connection ? toPublicMetaConnection(connection) : null);
  if (!view.campaigns.available || !connection?.adAccountId) {
    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "creative.generation_refused",
      outcome: "refused",
      platform: "meta",
      detail: { metaPipelineId, assetId: asset._id, reason: "connection", state: view.state },
    });
    return NextResponse.json(
      {
        error:
          view.campaigns.reason ??
          "This workspace needs a connected Meta ad account before an image can be uploaded.",
      },
      { status: 409 },
    );
  }

  // The key is RE-DERIVED from the row, never taken from the request — and it
  // is compared with the stored one, so a row whose key does not match what
  // this code would build is refused rather than read.
  const expectedKey = creativeAssetKey(workspace._id, asset._id, asset.contentType);
  if (asset.s3Key !== expectedKey) {
    return NextResponse.json(
      { error: "This image's stored location is not one this app recognises." },
      { status: 409 },
    );
  }

  let bytes: Uint8Array;
  try {
    bytes = await readCreativeAsset(expectedKey);
  } catch {
    return NextResponse.json(
      {
        error:
          "The image file could not be read, so nothing was uploaded to Meta and your ad " +
          "is unchanged.",
      },
      { status: 502 },
    );
  }

  const uploaded = await uploadMetaAdImage({
    workspaceId: workspace._id,
    adAccountId: connection.adAccountId,
    bytes,
    filename: `${asset._id}.${extensionForImageType(asset.contentType)}`,
  });

  if (!uploaded.ok) {
    await recordMetaChange(workspace._id, {
      metaPipelineId,
      kind: "creative_image_uploaded",
      outcome: "failed",
      errorCode: uploaded.classified.code,
      actorUserId: userId,
      detail: { assetId: asset._id },
    });
    return NextResponse.json({ error: uploaded.message }, { status: 502 });
  }

  const confirmedAt = new Date();
  const attached = await markAssetAttached(
    workspace._id,
    asset._id,
    uploaded.value.hash,
    confirmedAt,
  );
  const selected = await selectCreativeAsset(workspace._id, metaPipelineId, asset._id);

  await recordMetaChange(workspace._id, {
    metaPipelineId,
    kind: "creative_image_uploaded",
    outcome: "applied",
    metaResourceId: uploaded.value.hash,
    actorUserId: userId,
    detail: { assetId: asset._id, byteSize: asset.byteSize },
  });

  await appendAuditLog({
    workspaceId: workspace._id,
    userId,
    action: "creative.image_attached",
    outcome: "success",
    platform: "meta",
    detail: {
      metaPipelineId,
      assetId: asset._id,
      // The hash is a platform resource id, not a secret (§3.5.2).
      metaImageHash: uploaded.value.hash,
      byteSize: asset.byteSize,
    },
  });

  return NextResponse.json({
    asset: serializeDoc(selected ?? attached ?? asset),
    message:
      "This image is uploaded to your Meta ad account and is the one this ad will use. " +
      "Nothing is live yet — the ad is still PAUSED until you launch it.",
  });
}
