// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/images/[imageId]/content/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3/S6): `authorizeLocalImages` now takes the REQUEST (it runs
// `requireWorkspace(request)` first — the verified session token, never a URL id), and `params`
// no longer carries a workspace `id`. Validation, refusals, repos and messages are the SaaS's.
import { NextResponse } from "next/server";
import { authorizeLocalImages } from "@/lib/google-ads/local-images-auth";
import { findGoogleImage } from "@/lib/db/repo/google-images";
import { readCreativeAsset } from "@/lib/creative/asset-storage";

// The bytes of one stored image, to its owner only (D56): access is re-checked
// on every request, and the storage key comes from the row this workspace
// owns — never from the request.

export async function GET(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string; imageId: string }> },
) {
  const { pipelineId, imageId } = await ctx.params;
  const auth = await authorizeLocalImages(request, pipelineId, { mutate: false });
  if (!auth.ok) return auth.response;

  const row = await findGoogleImage(auth.workspaceId, pipelineId, imageId);
  if (!row) return NextResponse.json({ error: "That image could not be found." }, { status: 404 });

  let bytes: Uint8Array;
  try {
    bytes = await readCreativeAsset(row.storageKey);
  } catch {
    return NextResponse.json({ error: "That image could not be read from storage." }, { status: 502 });
  }
  return new NextResponse(Buffer.from(bytes), {
    headers: {
      "Content-Type": row.contentType,
      "Cache-Control": "private, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
