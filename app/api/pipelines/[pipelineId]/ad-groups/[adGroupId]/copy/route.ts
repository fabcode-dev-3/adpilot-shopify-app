// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/ad-groups/[adGroupId]/copy/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3): the workspace comes from the verified Shopify session
// (`requireWorkspace`, called first inside `guardCopyRoute` / `guardAdGroupCopyRoute`), so the
// route takes the `request` and `params` no longer carries a workspace `id`.
import { NextResponse } from "next/server";
import { z } from "zod";
import { guardAdGroupCopyRoute } from "@/lib/copy/route-helpers";
import { findAdGroupCopy, upsertAdGroupCopy } from "@/lib/db/repo/ad-group-copy";
import { deriveEditedIndexes } from "@/lib/copy/draft";
import { validateRsaAssets, describeProblem, isSendable } from "@/lib/copy/rsa";
import { reviewFreshness } from "@/lib/copy/copy-fingerprint";
import { serializeDoc } from "@/lib/db/serialize";

// ─────────────────────────────────────────────────────────────────────────────
// ONE AD GROUP'S AD COPY: read it, or replace it.
//
// The per-group counterpart of `pipelines/[pipelineId]/copy`, and deliberately
// the same shape — same validator, same refusal wording, same edited-index
// derivation — so a merchant editing a group's ad and a merchant editing the
// campaign's ad are held to one set of rules.
//
// COPY A MERCHANT SUBMITS IS VALIDATED AND REFUSED, NEVER TRUNCATED.
// `validateRsaAssets` refuses; `prepareRsaAssets` (which shortens and reports)
// is for GENERATED copy only. Silently shortening a headline a human wrote
// means they discover it in their live ad.
//
// ── THE CAMPAIGN-LEVEL `AdCopy` IS NOT CONSULTED HERE, IN EITHER DIRECTION ──
//
// This route neither reads it as a default nor writes to it. A group with no
// copy yet returns `copy: null` and says so, rather than reporting the
// campaign's copy as though it were this group's — which would show a merchant
// text that a per-group launch would not send, and make "has this group been
// written yet?" unanswerable.
// ─────────────────────────────────────────────────────────────────────────────

const putSchema = z.object({
  headlines: z.array(z.string().max(200)).min(1).max(20),
  descriptions: z.array(z.string().max(400)).min(1).max(8),
  editedHeadlineIndexes: z.array(z.number().int().nonnegative()).max(20).optional(),
  editedDescriptionIndexes: z.array(z.number().int().nonnegative()).max(8).optional(),
});

export async function GET(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string; adGroupId: string }> },
) {
  const guard = await guardAdGroupCopyRoute(request, ctx.params);
  if (!guard.ok) return guard.response;
  const { workspaceId, pipelineId, adGroupId, group } = guard.ctx;

  const copy = await findAdGroupCopy(workspaceId, pipelineId, adGroupId);

  return NextResponse.json({
    adGroup: { id: String(group._id), name: group.name, finalUrl: group.finalUrl ?? null },
    copy: copy ? serializeDoc(copy) : null,
    sendable: copy ? isSendable(copy) : false,
    problems: copy ? validateRsaAssets(copy).map(describeProblem) : [],
    // `unreviewed` until per-group policy review exists. Reported rather than
    // omitted so the shape does not change when it does, and because "nothing
    // has looked at this" is itself worth saying.
    review: copy ? reviewFreshness(copy) : "unreviewed",
  });
}

export async function PUT(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string; adGroupId: string }> },
) {
  const guard = await guardAdGroupCopyRoute(request, ctx.params);
  if (!guard.ok) return guard.response;
  const { workspaceId, pipelineId, adGroupId } = guard.ctx;

  const parsed = putSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Check the ad copy and try again.", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const problems = validateRsaAssets(parsed.data);
  if (problems.length > 0) {
    // REFUSED, NOT FIXED. See the header.
    return NextResponse.json(
      { error: "Google would refuse this ad copy.", problems: problems.map(describeProblem) },
      { status: 400 },
    );
  }

  // WHICH LINES ARE THE MERCHANT'S IS DERIVED HERE, from the text, rather than
  // taken from the request — a client that omitted the field would otherwise
  // silently turn off the protection that stops a regeneration overwriting
  // someone's own work.
  const existing = await findAdGroupCopy(workspaceId, pipelineId, adGroupId);
  const copy = await upsertAdGroupCopy(workspaceId, pipelineId, adGroupId, {
    headlines: parsed.data.headlines,
    descriptions: parsed.data.descriptions,
    editedHeadlineIndexes: deriveEditedIndexes(
      parsed.data.headlines,
      existing?.headlines ?? [],
      parsed.data.editedHeadlineIndexes ?? existing?.editedHeadlineIndexes ?? [],
    ),
    editedDescriptionIndexes: deriveEditedIndexes(
      parsed.data.descriptions,
      existing?.descriptions ?? [],
      parsed.data.editedDescriptionIndexes ?? existing?.editedDescriptionIndexes ?? [],
    ),
  });

  // THE PIPELINE STAGE IS NOT ADVANCED HERE, and that is a decision. `copy_ready`
  // is a statement about the CAMPAIGN, the stage machine is forward-only, and
  // one ad group of five having copy does not mean the campaign's copy is done.
  // What "ready" means for a per-group campaign is a launch-gating question and
  // belongs with the launch work, not with a save.

  return NextResponse.json({
    copy: copy ? serializeDoc(copy) : null,
    sendable: true,
    review: copy ? reviewFreshness(copy) : "unreviewed",
  });
}
