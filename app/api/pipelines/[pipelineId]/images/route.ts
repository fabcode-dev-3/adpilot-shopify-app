// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/images/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3/S6): `authorizeLocalImages` now takes the REQUEST (it runs
// `requireWorkspace(request)` first — the verified session token, never a URL id), and `params`
// no longer carries a workspace `id`. Validation, refusals, repos and messages are the SaaS's.
import { NextResponse } from "next/server";
import { authorizeLocalImages } from "@/lib/google-ads/local-images-auth";
import { storeLocalImage } from "@/lib/google-ads/local-images";
import { listGoogleImages } from "@/lib/db/repo/google-images";
import { LOCAL_IMAGE_MAX_BYTES, LOCAL_IMAGE_ROLES, LOCAL_IMAGE_SOURCES } from "@/lib/google-ads/local-campaign";

// Local store visits images: list (free — our own rows) and add one. The body
// is the merchant's CROPPED image; the server re-reads its real size and
// re-checks its shape before anything is stored.

export const maxDuration = 60;

function publicRow(row: Awaited<ReturnType<typeof listGoogleImages>>[number]) {
  return {
    id: row._id,
    role: row.role,
    source: row.source,
    width: row.width,
    height: row.height,
    byteSize: row.byteSize,
    contentType: row.contentType,
  };
}

export async function GET(request: Request, ctx: { params: Promise<{ pipelineId: string }> }) {
  const { pipelineId } = await ctx.params;
  const auth = await authorizeLocalImages(request, pipelineId, { mutate: false });
  if (!auth.ok) return auth.response;
  const rows = await listGoogleImages(auth.workspaceId, pipelineId);
  return NextResponse.json({ images: rows.map(publicRow) });
}

export async function POST(request: Request, ctx: { params: Promise<{ pipelineId: string }> }) {
  const { pipelineId } = await ctx.params;
  const auth = await authorizeLocalImages(request, pipelineId, { mutate: true });
  if (!auth.ok) return auth.response;

  const form = await request.formData().catch(() => null);
  const role = form?.get("role");
  const source = form?.get("source");
  const sourceImageUrl = form?.get("sourceImageUrl");
  const file = form?.get("file");
  if (
    typeof role !== "string" ||
    !(LOCAL_IMAGE_ROLES as readonly string[]).includes(role) ||
    typeof source !== "string" ||
    !(LOCAL_IMAGE_SOURCES as readonly string[]).includes(source) ||
    !(file instanceof Blob)
  ) {
    return NextResponse.json({ error: "Choose an image and where it goes, then try again." }, { status: 400 });
  }
  if (file.size > LOCAL_IMAGE_MAX_BYTES) {
    return NextResponse.json({ error: "That image is over Google's 5,120 KB limit." }, { status: 400 });
  }

  const stored = await storeLocalImage({
    workspaceId: auth.workspaceId,
    pipelineId,
    campaignType: auth.pipeline.campaignType,
    role: role as (typeof LOCAL_IMAGE_ROLES)[number],
    source: source as (typeof LOCAL_IMAGE_SOURCES)[number],
    sourceImageUrl: typeof sourceImageUrl === "string" && sourceImageUrl.length > 0 ? sourceImageUrl : null,
    bytes: new Uint8Array(await file.arrayBuffer()),
    contentType: file.type,
    userId: auth.userId,
  });
  if (!stored.ok) return NextResponse.json({ error: stored.message }, { status: stored.status });

  const rows = await listGoogleImages(auth.workspaceId, pipelineId);
  return NextResponse.json({ images: rows.map(publicRow) }, { status: 201 });
}
