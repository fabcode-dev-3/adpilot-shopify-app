// Ported from the SaaS `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/ad-images/[adImageId]/route.ts`
// (Phase 8). Changed only where the conversion forces it (S3/S6): `authorize` runs `requireWorkspace(request)`
// as the first statement (the verified session token, never a URL id), `params` no longer carries a
// workspace `id`, and audit/provenance user ids are the Shopify staff `sub`. Validation, refusals,
// repos, enqueue, audit, status codes and messages are the SaaS's.
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import {
  findAdImage,
  approveAdImage,
  unapproveAdImage,
  deleteAdImage,
} from "@/lib/db/repo/meta-ad-images";
import { appendAuditLog } from "@/lib/db/repo/audit";

// ─────────────────────────────────────────────────────────────────────────────
// USE THIS IMAGE — or remove it.
//
// ── APPROVAL IS THE MERCHANT'S DECISION, AND IT IS THE WHOLE SET ──
//
// A generated image is a PROPOSAL until somebody approves it (D59, one level
// down from copy). Approving says "this is what the ad shows", and it applies to
// the logical image — all three shapes together — because that is the creative
// decision they actually made. There is no per-ratio approval to get out of step
// with itself.
//
// ── DELETE REMOVES THE ROW, NOT THE OBJECTS ──
//
// The stored files and their `creative_assets` rows stay, and the pipeline and
// workspace cascades are what collect them. This project deletes from storage in
// exactly one place, and an asset may already be uploaded to Meta and referenced
// by something running — so a per-card tidy-up must not be the one path that can
// reach into a live ad.
//
// ── NOTHING HERE TOUCHES META ──
//
// No Graph call, no status change, no launch (D1). Approving decides what this
// app would send; sending it is a separate, explicit act.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ metaPipelineId: string; adImageId: string }> };

const patchSchema = z.object({
  /** Default true, so the plain "Approve" press needs no body. */
  approved: z.boolean().optional(),
});

async function authorize(request: Request, metaPipelineId: string) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return { error: auth };
  const workspace = auth.workspace;
  const userId = auth.session.staffUserId;
  const pipeline = await findMetaPipeline(workspace._id, metaPipelineId);
  if (!pipeline) {
    return {
      error: NextResponse.json({ error: "This Meta campaign was not found." }, { status: 404 }),
    };
  }
  return { userId, workspace, pipeline };
}

export async function PATCH(request: Request, ctx: Ctx) {
  const { metaPipelineId, adImageId } = await ctx.params;
  const authorized = await authorize(request, metaPipelineId);
  if ("error" in authorized) return authorized.error;
  const { userId, workspace } = authorized;

  const parsed = patchSchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ error: "That is not a valid change." }, { status: 400 });
  }
  const approved = parsed.data.approved !== false;

  // `{ _id, workspaceId }` — another tenant's id reads as missing (invariant 3).
  const existing = await findAdImage(workspace._id, adImageId);
  if (!existing || existing.metaPipelineId !== metaPipelineId) {
    return NextResponse.json({ error: "That picture was not found." }, { status: 404 });
  }

  const updated = approved
    ? await approveAdImage(workspace._id, metaPipelineId, adImageId)
    : await unapproveAdImage(workspace._id, adImageId);

  if (!updated) {
    return NextResponse.json({ error: "That picture was not found." }, { status: 404 });
  }

  await appendAuditLog({
    workspaceId: workspace._id,
    userId,
    action: "creative.image_approved",
    outcome: "success",
    platform: "meta",
    detail: {
      metaPipelineId,
      adImageId,
      shopifyProductRef: existing.shopifyProductRef ?? null,
      approved,
    },
  });

  return NextResponse.json({
    adImageId,
    approved: updated.approvedAt !== null,
  });
}

export async function DELETE(request: Request, ctx: Ctx) {
  const { metaPipelineId, adImageId } = await ctx.params;
  const authorized = await authorize(request, metaPipelineId);
  if ("error" in authorized) return authorized.error;
  const { workspace } = authorized;

  const existing = await findAdImage(workspace._id, adImageId);
  if (!existing || existing.metaPipelineId !== metaPipelineId) {
    return NextResponse.json({ error: "That picture was not found." }, { status: 404 });
  }

  const removed = await deleteAdImage(workspace._id, adImageId);
  return NextResponse.json({ removed });
}
