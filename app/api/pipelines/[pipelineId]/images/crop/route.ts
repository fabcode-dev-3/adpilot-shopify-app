import { NextResponse } from "next/server";
import { authorizeLocalImages } from "@/lib/google-ads/local-images-auth";
import { storeLocalImage } from "@/lib/google-ads/local-images";
import { listGoogleImages } from "@/lib/db/repo/google-images";
import { imageRolesFor, LOCAL_IMAGE_SOURCES, type LocalImageRole, type LocalImageSource } from "@/lib/google-ads/local-campaign";
import {
  CROP_FOCUS_GRAVITY,
  CROP_SOURCE_MAX_BYTES,
  CROP_STAGING_FOLDER,
  cropOutput,
  cropPlan,
  isCropFocus,
  isStagingId,
  type CropFocus,
} from "@/lib/google-ads/local-crop-focus";
import {
  deleteWorkspaceObject,
  getWorkspaceImageCrop,
  getWorkspaceImageSize,
  isStorageConfigured,
  putWorkspaceObject,
  workspaceStorageKey,
} from "@/lib/storage/cloudinary";

// ─────────────────────────────────────────────────────────────────────────────
// NEW (Phase 7) — THE SERVER-SIDE CROP (option A, CLAUDE.md §1/§9).
//
// Replaces the SaaS's browser `<canvas>` crop, which Polaris-only UI cannot draw. Same
// promise as the SaaS: AutoAds AI never crops without asking, and nothing is saved until the
// merchant approves the crop they were shown.
//
//   POST   (form: role, file)                         → stage the ORIGINAL, privately; its size
//   GET    ?stagingId&role&focus                      → the cropped PREVIEW's bytes (not stored)
//   PUT    { stagingId, role, focus, source, sourceImageUrl } → save exactly that crop through
//                                                        the ONE write path, `storeLocalImage`
//   DELETE ?stagingId                                  → drop a staged original (Cancel)
//
// Every handler runs `authorizeLocalImages` FIRST, with `mutate: true` (a launched campaign's
// images cannot change). The staged object's key is built from the SESSION's workspace, the
// pipeline and a server-made UUID — a request can name only its own staged originals. The
// crop is sized from the size CLOUDINARY recorded for the original, never from the client.
// The saved bytes are re-read and re-checked by `storeLocalImage` (`localImageProblem`).
// A staged original left by a closed tab is removed with the workspace's folder (S5).
// ─────────────────────────────────────────────────────────────────────────────

export const maxDuration = 60;

type Ctx = { params: Promise<{ pipelineId: string }> };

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

function stagingKey(workspaceId: string, pipelineId: string, stagingId: string): string {
  return workspaceStorageKey(workspaceId, CROP_STAGING_FOLDER, pipelineId, stagingId);
}

function roleOf(value: unknown, campaignType: string): LocalImageRole | null {
  return typeof value === "string" && (imageRolesFor(campaignType) as readonly string[]).includes(value)
    ? (value as LocalImageRole)
    : null;
}

const NOT_CONFIGURED = "Image storage is not set up, so nothing was cropped or saved.";
const UNREADABLE = "This image could not be opened. Try a JPEG or PNG file.";

/** The original's size and the crop it allows, from Cloudinary's own record. */
async function planFor(key: string, role: LocalImageRole) {
  const size = await getWorkspaceImageSize(key);
  return size ? cropPlan(size.width, size.height, role) : null;
}

export async function POST(request: Request, ctx: Ctx) {
  const { pipelineId } = await ctx.params;
  const auth = await authorizeLocalImages(request, pipelineId, { mutate: true });
  if (!auth.ok) return auth.response;
  if (!isStorageConfigured()) return NextResponse.json({ error: NOT_CONFIGURED }, { status: 503 });

  const form = await request.formData().catch(() => null);
  const role = roleOf(form?.get("role"), auth.pipeline.campaignType);
  const file = form?.get("file");
  if (!role || !(file instanceof Blob)) {
    return NextResponse.json({ error: "Choose an image and where it goes, then try again." }, { status: 400 });
  }
  if (!file.type.startsWith("image/")) return NextResponse.json({ error: UNREADABLE }, { status: 400 });
  if (file.size > CROP_SOURCE_MAX_BYTES) {
    return NextResponse.json({ error: "That image is over 10 MB. Use a smaller file." }, { status: 400 });
  }

  const stagingId = crypto.randomUUID();
  const key = stagingKey(auth.workspaceId, pipelineId, stagingId);
  let plan: ReturnType<typeof cropPlan> | null;
  try {
    await putWorkspaceObject({
      workspaceId: auth.workspaceId,
      segments: [CROP_STAGING_FOLDER, pipelineId, stagingId],
      body: new Uint8Array(await file.arrayBuffer()),
      contentType: file.type,
    });
    plan = await planFor(key, role);
  } catch {
    // Cloudinary refuses a file that is not an image; the status is all we keep.
    return NextResponse.json({ error: UNREADABLE }, { status: 400 });
  }
  if (!plan) {
    await deleteWorkspaceObject(key).catch(() => undefined);
    return NextResponse.json({ error: UNREADABLE }, { status: 400 });
  }
  return NextResponse.json({ stagingId, width: plan.width, height: plan.height, tooSmall: plan.tooSmall }, { status: 201 });
}

export async function GET(request: Request, ctx: Ctx) {
  const { pipelineId } = await ctx.params;
  const auth = await authorizeLocalImages(request, pipelineId, { mutate: true });
  if (!auth.ok) return auth.response;
  if (!isStorageConfigured()) return NextResponse.json({ error: NOT_CONFIGURED }, { status: 503 });

  const params = new URL(request.url).searchParams;
  const stagingId = params.get("stagingId");
  const role = roleOf(params.get("role"), auth.pipeline.campaignType);
  const focus = params.get("focus");
  if (!isStagingId(stagingId) || !role || !isCropFocus(focus)) {
    return NextResponse.json({ error: "That crop could not be found. Choose the image again." }, { status: 400 });
  }

  const key = stagingKey(auth.workspaceId, pipelineId, stagingId);
  try {
    const plan = await planFor(key, role);
    if (!plan) return NextResponse.json({ error: UNREADABLE }, { status: 400 });
    if (plan.tooSmall) return NextResponse.json({ error: plan.tooSmall }, { status: 400 });
    const bytes = await getWorkspaceImageCrop(key, {
      width: plan.width,
      height: plan.height,
      gravity: CROP_FOCUS_GRAVITY[focus],
      format: cropOutput(role).format,
    });
    return new NextResponse(Buffer.from(bytes), {
      headers: {
        "Content-Type": cropOutput(role).contentType,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return NextResponse.json({ error: "The crop could not be prepared. Try again." }, { status: 502 });
  }
}

export async function PUT(request: Request, ctx: Ctx) {
  const { pipelineId } = await ctx.params;
  const auth = await authorizeLocalImages(request, pipelineId, { mutate: true });
  if (!auth.ok) return auth.response;
  if (!isStorageConfigured()) return NextResponse.json({ error: NOT_CONFIGURED }, { status: 503 });

  const body = (await request.json().catch(() => null)) as {
    stagingId?: unknown;
    role?: unknown;
    focus?: unknown;
    source?: unknown;
    sourceImageUrl?: unknown;
  } | null;
  const role = roleOf(body?.role, auth.pipeline.campaignType);
  const source = body?.source;
  if (
    !isStagingId(body?.stagingId) ||
    !role ||
    !isCropFocus(body?.focus) ||
    typeof source !== "string" ||
    !(LOCAL_IMAGE_SOURCES as readonly string[]).includes(source)
  ) {
    return NextResponse.json({ error: "Choose an image and where it goes, then try again." }, { status: 400 });
  }
  const focus: CropFocus = body.focus;
  const key = stagingKey(auth.workspaceId, pipelineId, body.stagingId);

  let bytes: Uint8Array;
  try {
    const plan = await planFor(key, role);
    if (!plan) return NextResponse.json({ error: UNREADABLE }, { status: 400 });
    if (plan.tooSmall) return NextResponse.json({ error: plan.tooSmall }, { status: 400 });
    bytes = await getWorkspaceImageCrop(key, {
      width: plan.width,
      height: plan.height,
      gravity: CROP_FOCUS_GRAVITY[focus],
      format: cropOutput(role).format,
    });
  } catch {
    return NextResponse.json({ error: "The crop could not be prepared. Try again." }, { status: 502 });
  }

  // THE ONE WRITE PATH: the same checks, ownership test and limits as an upload.
  const stored = await storeLocalImage({
    workspaceId: auth.workspaceId,
    pipelineId,
    campaignType: auth.pipeline.campaignType,
    role,
    source: source as LocalImageSource,
    sourceImageUrl:
      typeof body.sourceImageUrl === "string" && body.sourceImageUrl.length > 0 ? body.sourceImageUrl : null,
    bytes,
    contentType: cropOutput(role).contentType,
    userId: auth.userId,
  });
  if (!stored.ok) return NextResponse.json({ error: stored.message }, { status: stored.status });

  // The original is no longer needed. Best-effort: the workspace cascade removes the folder anyway.
  await deleteWorkspaceObject(key).catch(() => undefined);

  const rows = await listGoogleImages(auth.workspaceId, pipelineId);
  return NextResponse.json({ images: rows.map(publicRow) }, { status: 201 });
}

export async function DELETE(request: Request, ctx: Ctx) {
  const { pipelineId } = await ctx.params;
  const auth = await authorizeLocalImages(request, pipelineId, { mutate: true });
  if (!auth.ok) return auth.response;

  const stagingId = new URL(request.url).searchParams.get("stagingId");
  if (!isStagingId(stagingId)) return NextResponse.json({ error: "That crop could not be found." }, { status: 400 });
  if (isStorageConfigured()) {
    // Not logged with its body: the key names a merchant's workspace.
    await deleteWorkspaceObject(stagingKey(auth.workspaceId, pipelineId, stagingId)).catch(() => undefined);
  }
  return NextResponse.json({ removed: true });
}
