// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/images/generate/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3/S6): `authorizeLocalImages` now takes the REQUEST (it runs
// `requireWorkspace(request)` first — the verified session token, never a URL id), and `params`
// no longer carries a workspace `id`. Validation, refusals, repos and messages are the SaaS's.
import { NextResponse } from "next/server";
import { authorizeLocalImages } from "@/lib/google-ads/local-images-auth";
import { generateLocalImageForCrop } from "@/lib/google-ads/local-images";
import { imageRolesFor } from "@/lib/google-ads/local-campaign";

// Generate a CANDIDATE image with AI for the merchant to crop. Metered (rate
// limit and cost ceiling inside the generator), user-initiated, and NOT stored:
// the bytes go back to the browser, and only a confirmed crop is saved through
// the ordinary upload route. Landscape and square only — a logo must be the
// business's own.

export const maxDuration = 90;

export async function POST(request: Request, ctx: { params: Promise<{ pipelineId: string }> }) {
  const { pipelineId } = await ctx.params;
  const auth = await authorizeLocalImages(request, pipelineId, { mutate: true });
  if (!auth.ok) return auth.response;

  const body = (await request.json().catch(() => null)) as { role?: unknown } | null;
  if (body?.role !== "landscape" && body?.role !== "square") {
    return NextResponse.json(
      { error: "AI can make a landscape or square image. Upload your logo yourself." },
      { status: 400 },
    );
  }

  // Never spend on an image this campaign type does not take.
  if (!imageRolesFor(auth.pipeline.campaignType).includes(body.role)) {
    return NextResponse.json({ error: "This campaign does not take that image." }, { status: 400 });
  }

  const generated = await generateLocalImageForCrop({
    workspaceId: auth.workspaceId,
    businessName: auth.pipeline.businessName ?? null,
    role: body.role,
  });
  if (!generated.ok) return NextResponse.json({ error: generated.message }, { status: generated.status });

  return new NextResponse(Buffer.from(generated.value.bytes), {
    headers: { "Content-Type": generated.value.contentType, "Cache-Control": "no-store" },
  });
}
