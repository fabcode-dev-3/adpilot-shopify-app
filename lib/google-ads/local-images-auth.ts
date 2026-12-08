import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { findPipeline } from "@/lib/db/repo/pipelines";
import { findCampaignForPipeline } from "@/lib/db/repo/campaigns";
import type { PipelineAttrs } from "@/lib/db/models";
import { imageRolesFor } from "@/lib/google-ads/local-campaign";

// The one guard every image route (Local store visits, YouTube) runs FIRST: a session,
// access to THIS workspace (the single authorization helper), a draft that
// belongs to it and takes images (`imageRolesFor`) — and, for a change, one
// that has not been launched, because images sent to Google cannot be edited
// from here afterwards.
//
// Changed from ../adpilot-saas (Phase 3): the session and workspace come from the
// VERIFIED Shopify session token in the request (S3); `userId` is the staff `sub` (S6).

export type LocalImagesAuth =
  | { ok: true; userId: string | null; workspaceId: string; pipeline: PipelineAttrs }
  | { ok: false; response: Response };

export async function authorizeLocalImages(
  request: Request,
  pipelineId: string,
  options: { mutate: boolean },
): Promise<LocalImagesAuth> {
  const access = await requireWorkspace(request);
  if (access instanceof Response) return { ok: false, response: access };
  const userId = access.session.staffUserId;
  const workspaceId = access.workspace._id;

  const pipeline = await findPipeline(workspaceId, pipelineId);
  if (!pipeline) {
    return { ok: false, response: NextResponse.json({ error: "That campaign could not be found." }, { status: 404 }) };
  }
  if (imageRolesFor(pipeline.campaignType).length === 0) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Images are added here only for Local store visits and YouTube campaigns." },
        { status: 400 },
      ),
    };
  }

  if (options.mutate) {
    const launched = await findCampaignForPipeline(workspaceId, pipelineId);
    if (pipeline.stage === "launch_pending" || (launched && launched.localStatus !== "removed")) {
      return {
        ok: false,
        response: NextResponse.json(
          {
            error:
              "This campaign has been sent to Google, so its images cannot be changed here. " +
              "Change them in Google Ads.",
          },
          { status: 409 },
        ),
      };
    }
  }
  return { ok: true, userId, workspaceId, pipeline };
}
