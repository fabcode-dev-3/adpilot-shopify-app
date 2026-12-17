import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { findMetaPipeline, updateMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import { deleteMetaPipelineCascade, isMetaBuildLive, metaBuildLock } from "@/lib/db/cascade";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { metaObjectiveSelectable } from "@/lib/meta-ads/objectives";
import { CAMPAIGN_OBJECTIVE_VALUES } from "@/lib/domain/vocabulary";
import { assertPublicHttpUrl } from "@/lib/security/url";
import { requireGeoTarget, countryCodeForGeoTarget } from "@/lib/google-ads/geo";
import { serializeDoc } from "@/lib/db/serialize";

// Ported from the SaaS `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/route.ts`
// (Phase 8). Changes forced by S3/S6 only: `authorize` takes the Request and resolves the
// workspace from the verified session (`requireWorkspace`, first, before the body is parsed)
// instead of `currentUserId()` + `assertWorkspaceAccess(userId, id)`; `params` no longer
// carries `id`; the audit user id is the Shopify staff `sub` (S6). The build is still read as
// `{ _id, workspaceId }`. Every gate, refusal, status code and message is unchanged.
// `BuildRowActions` (Phase 7) already calls PATCH/DELETE on `/api/meta-pipelines/{id}`.

// ─────────────────────────────────────────────────────────────────────────────
// ONE META AD BUILD: read it, edit it, or delete it.
//
// The Meta counterpart of `pipelines/[pipelineId]/route.ts`, and it exists for
// the same reason that one does: a build could be created and opened, and that
// was all. A typo in the name, a budget set before the merchant knew their
// numbers, or a build made by mistake were permanent — and on Meta one of those
// was worse than an inconvenience. The create wizard lets a market be chosen
// LATER ("you can leave it now, but a launch will not proceed without one"), the
// build page says so in a warning, and nothing anywhere could set it. A Meta
// build created without a market could never launch and could never be removed.
//
// ── EVERY VALIDATION IS THE SAME FUNCTION THE CREATE ROUTE CALLS ──
//
// `metaObjectiveSelectable` (D47 — Leads refused; Sales selectable, gated at launch), `assertPublicHttpUrl` (§3.7) and
// `requireGeoTarget` + `countryCodeForGeoTarget`. An edit is a persist, so the
// landing page is re-validated on every write rather than only on creation, and
// the objective gate is re-applied rather than trusted from the row — a build
// created when an objective was allowed must not stay editable into it if that
// verdict changes.
//
// ── BOTH VERBS REFUSE A LAUNCHED BUILD, FOR THE GOOGLE ROUTE'S TWO REASONS ──
//
// DELETE, because the campaign exists on the merchant's Meta account and
// removing the local record would leave it running with nothing pointing at it.
// D53 defers the pause route for both platforms, so this app cannot stop it
// first, and refusing is the honest answer.
//
// EDIT, because these settings were SENT. Changing the budget here after a
// launch would not change what Meta is spending — it would only make this app's
// record disagree with the account, which is the failure §3.5.2 exists to
// prevent.
//
// THERE IS NO `removed` UNLOCK, and its absence is a decision. The Google route
// opens both verbs once Google has CONFIRMED the campaign is gone, gated on a
// `localStatus` only a completed read ever writes. This project has no Meta
// reconcile route, so no Meta campaign has ever been confirmed removed, and
// unlocking on a status nothing writes would be unlocking on a guess.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ metaPipelineId: string }> };

const patchSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    objective: z.enum(CAMPAIGN_OBJECTIVE_VALUES).optional(),
    /** Micros, as the row stores them. The UI converts from major units. */
    budgetDailyMicros: z.number().int().positive().max(1_000_000_000_000).optional(),
    landingPageUrl: z.string().trim().max(2048).nullable().optional(),
    locationCode: z.number().int().positive().nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "Send at least one field to change.",
  });

/**
 * Session, then access, then the row — in that order, once, for all three verbs.
 *
 * The session is resolved HERE rather than in each handler so the order is a
 * property of the code rather than of three call sites agreeing. `userId` comes
 * back out because the delete audits who asked; `id` is the session's workspace.
 */
async function authorize(
  request: Request,
  metaPipelineId: string,
): Promise<
  | { error: Response }
  | {
      id: string;
      userId: string | null;
      pipeline: NonNullable<Awaited<ReturnType<typeof findMetaPipeline>>>;
    }
> {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return { error: auth };
  const workspaceId = auth.workspace._id;
  const userId = auth.session.staffUserId;

  // `{ _id, workspaceId }` — tenancy invariant 3. An id belonging to another
  // workspace reads as missing rather than as forbidden, so this route cannot
  // confirm which ids exist elsewhere.
  const pipeline = await findMetaPipeline(workspaceId, metaPipelineId);
  if (!pipeline) {
    return {
      error: NextResponse.json({ error: "This Meta ad build was not found." }, { status: 404 }),
    };
  }
  return { id: workspaceId, userId, pipeline };
}

export async function GET(request: Request, { params }: Ctx) {
  const { metaPipelineId } = await params;
  const authorized = await authorize(request, metaPipelineId);
  if ("error" in authorized) return authorized.error;

  return NextResponse.json({ pipeline: serializeDoc(authorized.pipeline) });
}

export async function PATCH(request: Request, { params }: Ctx) {
  const { metaPipelineId } = await params;
  const authorized = await authorize(request, metaPipelineId);
  if ("error" in authorized) return authorized.error;
  const { id } = authorized;

  const lock = await metaBuildLock(id, metaPipelineId, authorized.pipeline.stage);
  if (lock === "locked") {
    return NextResponse.json(
      {
        error:
          "This campaign has already been created on Meta. Editing these settings here " +
          "would not change what Meta is running, so AutoAds AI refuses it rather than " +
          "letting the two disagree. Change it in Meta Ads Manager.",
      },
      { status: 409 },
    );
  }

  const parsed = patchSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Those campaign settings are not valid." },
      { status: 400 },
    );
  }

  // ── A PARTIAL LAUNCH: the campaign is on Meta, the ad set and ad are not ──
  //
  // The campaign's NAME and OBJECTIVE were sent and are what Meta holds, so
  // they stay locked. The daily budget, the market and the landing page belong
  // to objects not yet created, so they stay editable — which is what lets a
  // launch refused for "Budget Is Too Low" be fixed and retried.
  if (lock === "partial") {
    const renames = parsed.data.name !== undefined && parsed.data.name.trim() !== authorized.pipeline.name;
    const reobjectives =
      parsed.data.objective !== undefined && parsed.data.objective !== authorized.pipeline.objective;
    if (renames || reobjectives) {
      return NextResponse.json(
        {
          error:
            "The campaign itself already exists on Meta, so its name and objective can no " +
            "longer be changed here. The budget, market and landing page can — the ad set " +
            "and ad have not been created yet.",
        },
        { status: 409 },
      );
    }
  }

  // ── the objective gate, re-applied rather than trusted from the row ──────
  if (parsed.data.objective) {
    const verdict = metaObjectiveSelectable(parsed.data.objective);
    if (!verdict.available) {
      return NextResponse.json({ error: verdict.reason }, { status: 409 });
    }
  }

  // ── the landing page: an edit is a persist, so it is re-validated ────────
  if (parsed.data.landingPageUrl) {
    try {
      await assertPublicHttpUrl(parsed.data.landingPageUrl);
    } catch {
      return NextResponse.json(
        {
          error:
            "That landing page is not a public https address. Use the page you want the " +
            "ad to send people to.",
        },
        { status: 400 },
      );
    }
  }

  // ── the market, refused rather than mapped by guess (the create route's
  //    two checks, in the same order) ────────────────────────────────────────
  if (parsed.data.locationCode != null) {
    try {
      requireGeoTarget(parsed.data.locationCode, "Meta");
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Choose a target market." },
        { status: 400 },
      );
    }
    if (countryCodeForGeoTarget(parsed.data.locationCode) === null) {
      return NextResponse.json(
        {
          error:
            "This app cannot map that target market to a country Meta recognises. Pick " +
            "one from the list.",
        },
        { status: 400 },
      );
    }
  }

  const updated = await updateMetaPipeline(id, metaPipelineId, parsed.data);
  if (!updated) {
    return NextResponse.json({ error: "This Meta ad build was not found." }, { status: 404 });
  }

  return NextResponse.json({ pipeline: serializeDoc(updated) });
}

export async function DELETE(request: Request, { params }: Ctx) {
  const { metaPipelineId } = await params;
  const authorized = await authorize(request, metaPipelineId);
  if ("error" in authorized) return authorized.error;
  const { id, userId } = authorized;

  if (await isMetaBuildLive(id, metaPipelineId, authorized.pipeline.stage)) {
    await appendAuditLog({
      workspaceId: id,
      userId,
      action: "pipeline.deleted",
      outcome: "refused",
      platform: "meta",
      detail: { metaPipelineId, reason: "launched" },
    });
    return NextResponse.json(
      {
        error:
          "This campaign has already been created on Meta, so deleting the build here " +
          "would leave it running with nothing pointing at it. " +
          "Remove it in Meta Ads Manager first.",
      },
      { status: 409 },
    );
  }

  // EVERY COUNT IS RETURNED, and so is anything that could not be removed. A
  // delete that quietly left a generated image in storage and reported success
  // is the shape of the bug this cascade exists to prevent.
  const result = await deleteMetaPipelineCascade(id, metaPipelineId);

  await appendAuditLog({
    workspaceId: id,
    userId,
    action: "pipeline.deleted",
    outcome: "success",
    platform: "meta",
    detail: { metaPipelineId, removed: result.removed },
  });

  return NextResponse.json({
    deleted: true,
    removed: result.removed,
    retained: result.retained,
  });
}
