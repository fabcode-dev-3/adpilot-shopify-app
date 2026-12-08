import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { listMetaPipelines, createMetaPipeline } from "@/lib/db/repo/meta-pipelines";
import { findMetaConnection } from "@/lib/db/repo/connections";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { toPublicMetaConnection } from "@/lib/workspace/serialize";
import { describeMetaConnection } from "@/lib/workspace/meta-connection-state";
import { metaObjectiveSelectable, metaObjectiveOptions, defaultMetaObjective } from "@/lib/meta-ads/objectives";
import { assertPublicHttpUrl } from "@/lib/security/url";
import { requireGeoTarget, countryCodeForGeoTarget } from "@/lib/google-ads/geo";
import { CAMPAIGN_OBJECTIVE_VALUES } from "@/lib/domain/vocabulary";
import { serializeDocs } from "@/lib/db/serialize";

// Ported from the SaaS `app/api/workspaces/[id]/meta-pipelines/route.ts` (Phase 8). Changes
// forced by S3/S6 only: the workspace comes from the verified session (`requireWorkspace`,
// first, before the body is parsed) instead of a URL id checked with `assertWorkspaceAccess`,
// and the audit user id is the Shopify staff `sub` (S6). Both gates, the landing-page and
// market checks, refusals, status codes and messages are unchanged.

const createSchema = z.object({
  name: z.string().trim().min(1).max(120),
  objective: z.enum(CAMPAIGN_OBJECTIVE_VALUES).optional(),
  /** Whole units of the ad account's currency, converted to micros here. */
  budgetDaily: z.number().positive().finite(),
  landingPageUrl: z.string().trim().max(2048).optional(),
  locationCode: z.number().int().positive().optional(),
});

/**
 * Meta ad builds: list and create.
 *
 * TWO GATES, BOTH THE SAME FUNCTIONS THE UI RENDERS:
 *
 *   · the CONNECTION gate — `describeMetaConnection(...).campaigns`, built in
 *     Step 6a, which refuses when there is no connection, no ad account, no
 *     Page, an expired token or a narrowed grant;
 *   · the OBJECTIVE gate — `metaObjectiveSelectable`, which refuses Leads because
 *     THIS APP has no lead-form path, and says so in those words rather than
 *     blaming the merchant's account. Sales is selectable here; its Pixel
 *     prerequisite is enforced at LAUNCH by `metaObjectiveAvailability`.
 *
 * A merchant who sees an option disabled with a reason and posts anyway gets
 * THAT reason back, byte for byte.
 *
 * GET NEVER SPENDS. It reads the connection document and computes both gates in
 * memory — no Graph call (§3.6.5).
 */
export async function GET(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;

  const [pipelines, connection] = await Promise.all([
    listMetaPipelines(workspace._id),
    findMetaConnection(workspace._id),
  ]);
  const view = describeMetaConnection(
    connection ? toPublicMetaConnection(connection) : null,
  );

  return NextResponse.json({
    pipelines: serializeDocs(pipelines),
    connection: view,
    objectives: metaObjectiveOptions(),
  });
}

export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const userId = auth.session.staffUserId;

  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Check the ad details and try again.", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  const input = parsed.data;
  const objective = input.objective ?? defaultMetaObjective();

  // ── gate 1: the connection ────────────────────────────────────────────
  const connection = await findMetaConnection(workspace._id);
  const view = describeMetaConnection(
    connection ? toPublicMetaConnection(connection) : null,
  );
  if (!view.campaigns.available) {
    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "pipeline.created",
      outcome: "refused",
      platform: "meta",
      detail: { reason: "connection", state: view.state },
    });
    return NextResponse.json({ error: view.campaigns.reason }, { status: 409 });
  }

  // ── gate 2: the objective ─────────────────────────────────────────────
  const objectiveVerdict = metaObjectiveSelectable(objective);
  if (!objectiveVerdict.available) {
    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "pipeline.created",
      outcome: "refused",
      platform: "meta",
      detail: { reason: "objective_unavailable", objective },
    });
    return NextResponse.json({ error: objectiveVerdict.reason }, { status: 409 });
  }

  // ── the landing page, validated BEFORE it is persisted (§3.7) ──────────
  let landingPageUrl: string | undefined;
  if (input.landingPageUrl) {
    try {
      landingPageUrl = (await assertPublicHttpUrl(input.landingPageUrl)).url;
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

  // The market is validated here but NOT required yet — a draft can exist
  // without one, and the LAUNCH is where it becomes mandatory. Meta also
  // needs a country code for it, so an unmappable market is refused now
  // rather than at launch.
  if (input.locationCode !== undefined) {
    try {
      requireGeoTarget(input.locationCode, "Meta");
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Choose a target market." },
        { status: 400 },
      );
    }
    if (countryCodeForGeoTarget(input.locationCode) === null) {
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

  const pipeline = await createMetaPipeline(workspace._id, {
    name: input.name,
    objective,
    // Micros, converted once at the boundary. Meta's own minor-unit
    // conversion happens later and derives its exponent from the account's
    // currency — see lib/meta-ads/budget.ts.
    budgetDailyMicros: Math.round(input.budgetDaily * 1_000_000),
    landingPageUrl,
    locationCode: input.locationCode,
  });

  await appendAuditLog({
    workspaceId: workspace._id,
    userId,
    action: "pipeline.created",
    outcome: "success",
    platform: "meta",
    detail: {
      metaPipelineId: pipeline._id,
      objective: pipeline.objective,
      budgetDailyMicros: pipeline.budgetDailyMicros,
    },
  });

  return NextResponse.json({ pipeline: serializeDocs([pipeline])[0] }, { status: 201 });
}
