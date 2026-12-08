import { NextResponse } from "next/server";
import { requireWorkspace } from "../workspace/access";
import { findPipeline } from "../db/repo/pipelines";
import { listAdGroupPlan } from "../db/repo/campaign-structure";
import type { PipelineAttrs, PipelineAdGroupAttrs } from "../db/models";

// ─────────────────────────────────────────────────────────────────────────────
// THE SAME FOUR LINES EVERY AD-COPY ROUTE OPENS WITH.
//
// Session → workspace access → pipeline, in that order, every time. Written once
// because the ordering is a security property rather than a convenience: a route
// that read the pipeline before checking access would answer "not found" vs
// "found" for a workspace the caller cannot see, which is an enumeration oracle.
//
// `assertWorkspaceAccess` is the project's existing guard and is unchanged. This
// only removes the opportunity to forget it in eight new files.
//
// Changed from ../adpilot-saas (Phase 3): the workspace comes from the VERIFIED Shopify
// session in the request (`requireWorkspace`), never from a URL segment (S3), so
// `params` no longer carries an `id`. A failure response is a plain `Response`
// (401 + App Bridge retry header, or 409 not installed).
// ─────────────────────────────────────────────────────────────────────────────

export interface CopyRouteContext {
  workspaceId: string;
  pipelineId: string;
  pipeline: PipelineAttrs;
}

export type CopyRouteGuard =
  | { ok: true; ctx: CopyRouteContext }
  | { ok: false; response: Response };

export async function guardCopyRoute(
  request: Request,
  params: Promise<{ pipelineId: string }>,
): Promise<CopyRouteGuard> {
  const access = await requireWorkspace(request);
  if (access instanceof Response) return { ok: false, response: access };
  const id = access.workspace._id;
  const { pipelineId } = await params;

  const pipeline = await findPipeline(id, pipelineId);
  if (!pipeline) {
    return {
      ok: false,
      response: NextResponse.json({ error: "This campaign build was not found." }, { status: 404 }),
    };
  }

  return { ok: true, ctx: { workspaceId: id, pipelineId, pipeline } };
}

export interface AdGroupCopyRouteContext extends CopyRouteContext {
  adGroupId: string;
  group: PipelineAdGroupAttrs;
}

export type AdGroupCopyRouteGuard =
  | { ok: true; ctx: AdGroupCopyRouteContext }
  | { ok: false; response: Response };

/**
 * The same guard, plus "and this ad group belongs to that campaign".
 *
 * THE GROUP IS FOUND WITHIN THE TENANT'S OWN PLAN, never fetched by id and then
 * compared. `listAdGroupPlan` is workspace- and pipeline-scoped, so an id from
 * another workspace or another campaign is simply not in the list and answers
 * 404 — the same answer an id that never existed gets, which is what stops the
 * route becoming an oracle for which ids exist elsewhere.
 */
export async function guardAdGroupCopyRoute(
  request: Request,
  params: Promise<{ pipelineId: string; adGroupId: string }>,
): Promise<AdGroupCopyRouteGuard> {
  const base = await guardCopyRoute(request, params);
  if (!base.ok) return base;

  const { adGroupId } = await params;
  const groups = await listAdGroupPlan(base.ctx.workspaceId, base.ctx.pipelineId);
  const group = groups.find((row) => String(row._id) === adGroupId);

  if (!group) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "That ad group was not found on this campaign." },
        { status: 404 },
      ),
    };
  }

  return { ok: true, ctx: { ...base.ctx, adGroupId, group } };
}

/**
 * The HTTP status a provider refusal deserves.
 *
 * A cost ceiling or a rate limit is NOT a 500 — nothing is broken, the merchant
 * has hit a limit this app set. Saying 500 would send them to support for a
 * situation a retry or a higher ceiling resolves.
 */
export function providerStatus(code: string): number {
  switch (code) {
    case "not_configured":
      return 503;
    case "rate_limited_locally":
      return 429;
    case "cost_ceiling":
      return 402;
    case "timeout":
      return 504;
    default:
      return 502;
  }
}
