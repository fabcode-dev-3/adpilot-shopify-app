// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/images/product-photo/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3/S6): `authorizeLocalImages` now takes the REQUEST (it runs
// `requireWorkspace(request)` first — the verified session token, never a URL id), and `params`
// no longer carries a workspace `id`. Validation, refusals, repos and messages are the SaaS's.
import { NextResponse } from "next/server";
import { authorizeLocalImages } from "@/lib/google-ads/local-images-auth";
import { fetchProductPhotoForCrop } from "@/lib/google-ads/local-images";
import { imageRolesFor, sourceAllowedFor } from "@/lib/google-ads/local-campaign";

// One of this business's own Shopify product photos, fetched for the cropper.
// The URL must EXACTLY match a synced product image of THIS workspace, and the
// fetch goes through the SSRF-guarded importer. Nothing is stored here.

export const maxDuration = 30;

export async function GET(request: Request, ctx: { params: Promise<{ pipelineId: string }> }) {
  const { pipelineId } = await ctx.params;
  const auth = await authorizeLocalImages(request, pipelineId, { mutate: true });
  if (!auth.ok) return auth.response;

  // Only a campaign with a role that takes a product photo may fetch one.
  if (!imageRolesFor(auth.pipeline.campaignType).some((role) => sourceAllowedFor(role, "product_photo"))) {
    return NextResponse.json({ error: "This campaign does not use product photos." }, { status: 400 });
  }

  const url = new URL(request.url).searchParams.get("url") ?? "";
  const fetched = await fetchProductPhotoForCrop(auth.workspaceId, url);
  if (!fetched.ok) return NextResponse.json({ error: fetched.message }, { status: fetched.status });

  return new NextResponse(Buffer.from(fetched.value.bytes), {
    headers: { "Content-Type": fetched.value.contentType, "Cache-Control": "no-store" },
  });
}
