// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/copy/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3): `auth()` + `assertWorkspaceAccess(session.user.id, id)`
// become `requireWorkspace(request)` as the first statement, the workspace id is the session's
// workspace, and `params` no longer carries a workspace `id`.
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findPipeline, advanceStage } from "@/lib/db/repo/pipelines";
import { findAdCopy, upsertAdCopy } from "@/lib/db/repo/campaign-build";
import { deriveEditedIndexes } from "@/lib/copy/draft";
import { validateRsaAssets, describeProblem, isSendable } from "@/lib/copy/rsa";
import { validateAppAd } from "@/lib/google-ads/app-campaign";
import { validateLocalText } from "@/lib/google-ads/local-campaign";
import { validateYoutubeText } from "@/lib/google-ads/youtube-campaign";
import type { CampaignType } from "@/lib/domain/vocabulary";

/**
 * The copy's problems under the rules of THIS campaign's ad format. An App
 * ad has its own limits (2–5 headlines, 1–5 descriptions); a Search RSA has
 * Google's RSA limits. Same function the launch refuses with, per format.
 */
function copyProblems(
  campaignType: CampaignType,
  copy: { headlines: string[]; descriptions: string[]; longHeadlines?: string[] | null },
): string[] {
  if (campaignType === "youtube") {
    return validateYoutubeText(copy.headlines, copy.longHeadlines ?? [], copy.descriptions).map(
      (problem) => problem.message,
    );
  }
  if (campaignType === "local") {
    return validateLocalText(copy.headlines, copy.longHeadlines ?? [], copy.descriptions).map(
      (problem) => problem.message,
    );
  }
  return campaignType === "app"
    ? validateAppAd(copy.headlines, copy.descriptions).map((problem) => problem.message)
    : validateRsaAssets(copy).map(describeProblem);
}
import { serializeDoc } from "@/lib/db/serialize";

// ─────────────────────────────────────────────────────────────────────────────
// A pipeline's ad copy: read it, or replace it.
//
// COPY A MERCHANT SUBMITS IS VALIDATED AND REFUSED, NEVER TRUNCATED. That is
// the distinction `lib/copy/rsa.ts` draws in its header: `prepareRsaAssets`
// (which shortens and reports) is for GENERATED copy, and this route uses
// `validateRsaAssets` (which refuses) because silently shortening a headline a
// human wrote means they discover it in their live ad.
//
// EVERY PROBLEM IS RETURNED AT ONCE, each with the same sentence the launch
// gate would give — one `describeProblem`, so a merchant cannot fix what this
// route complained about and then be refused by the launch for different words.
//
// AI GENERATION IS NOT THIS ROUTE. Generating copy is a metered, queued
// operation against Anthropic with the groundedness layer in front of it; this
// is the merchant writing or editing their own. `groundedness` is therefore
// left untouched here — a human edit does not inherit a verdict about text the
// model produced, and stamping one would be claiming a review that never ran.
// ─────────────────────────────────────────────────────────────────────────────

const putSchema = z.object({
  headlines: z.array(z.string().max(200)).min(1).max(20),
  descriptions: z.array(z.string().max(400)).min(1).max(8),
  /** Local store visits (Performance Max) only. */
  longHeadlines: z.array(z.string().max(400)).max(8).optional(),
  editedHeadlineIndexes: z.array(z.number().int().nonnegative()).max(20).optional(),
  editedDescriptionIndexes: z.array(z.number().int().nonnegative()).max(8).optional(),
});

export async function GET(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;
  const { pipelineId } = await ctx.params;

  const pipeline = await findPipeline(id, pipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This campaign build was not found." }, { status: 404 });
  }

  const copy = await findAdCopy(id, pipelineId);
  if (!copy) {
    return NextResponse.json({ copy: null, sendable: false, problems: [] });
  }

  const problems = copyProblems(pipeline.campaignType, copy);
  return NextResponse.json({
    copy: serializeDoc(copy),
    sendable:
      pipeline.campaignType === "app" || pipeline.campaignType === "local" || pipeline.campaignType === "youtube"
        ? problems.length === 0
        : isSendable(copy),
    problems,
  });
}

export async function PUT(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;
  const { pipelineId } = await ctx.params;

  const pipeline = await findPipeline(id, pipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This campaign build was not found." }, { status: 404 });
  }

  const parsed = putSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Check the ad copy and try again.", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const problems = copyProblems(pipeline.campaignType, parsed.data);
  if (problems.length > 0) {
    // REFUSED, NOT FIXED. See the header.
    return NextResponse.json(
      {
        error: "Google would refuse this ad copy.",
        problems,
      },
      { status: 400 },
    );
  }

  // WHICH LINES ARE THE MERCHANT'S IS DERIVED HERE, from the text, rather than
  // taken from the request. `AdCopy.editedHeadlineIndexes` promises that a
  // regeneration will not overwrite a human's work, and a client-supplied list
  // would mean any caller that omitted the field silently turned that promise
  // off — which is the state the field was in before this: stored, documented
  // and populated by nothing.
  const existing = await findAdCopy(id, pipelineId);
  const copy = await upsertAdCopy(id, pipelineId, {
    headlines: parsed.data.headlines,
    descriptions: parsed.data.descriptions,
    ...(pipeline.campaignType === "local" || pipeline.campaignType === "youtube"
      ? { longHeadlines: parsed.data.longHeadlines ?? [] }
      : {}),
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

  await advanceStage(id, pipelineId, "copy_ready");

  return NextResponse.json({ copy: copy ? serializeDoc(copy) : null, sendable: true });
}
