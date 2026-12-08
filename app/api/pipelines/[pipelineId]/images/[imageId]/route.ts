// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/images/[imageId]/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3/S6): `authorizeLocalImages` now takes the REQUEST (it runs
// `requireWorkspace(request)` first — the verified session token, never a URL id), and `params`
// no longer carries a workspace `id`. Validation, refusals, repos and messages are the SaaS's.
import { NextResponse } from "next/server";
import { authorizeLocalImages } from "@/lib/google-ads/local-images-auth";
import { deleteGoogleImage } from "@/lib/db/repo/google-images";
import { deleteWorkspaceObject, isStorageConfigured } from "@/lib/storage/cloudinary";

// Remove one image from a Local store visits draft: the row first (so nothing
// can launch it), then its stored bytes, best-effort — the workspace cascade
// removes the folder anyway.

export async function DELETE(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string; imageId: string }> },
) {
  const { pipelineId, imageId } = await ctx.params;
  const auth = await authorizeLocalImages(request, pipelineId, { mutate: true });
  if (!auth.ok) return auth.response;

  const removed = await deleteGoogleImage(auth.workspaceId, pipelineId, imageId);
  if (!removed) return NextResponse.json({ error: "That image could not be found." }, { status: 404 });

  if (isStorageConfigured()) {
    try {
      await deleteWorkspaceObject(removed.storageKey);
    } catch {
      // Not logged with its body: the key names a merchant's workspace.
    }
  }
  return NextResponse.json({ removed: true });
}
