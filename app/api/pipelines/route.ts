import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { listPipelines, createPipeline } from "@/lib/db/repo/pipelines";
import { findConnections } from "@/lib/db/repo/connections";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { toPublicGoogleConnection } from "@/lib/workspace/serialize";
import { describeGoogleConnection } from "@/lib/workspace/connection-state";
import { campaignTypeAvailability, campaignTypeOptions } from "@/lib/google-ads/availability";
import { defaultObjectiveFor, objectiveTypeMismatch } from "@/lib/google-ads/objectives";
import { parseAppStoreInput } from "@/lib/google-ads/app-campaign";
import { parseYoutubeVideo } from "@/lib/google-ads/youtube-campaign";
import { assertPublicHttpUrl } from "@/lib/security/url";
import { requireGeoTarget } from "@/lib/google-ads/geo";
import { APP_STORE_VALUES, CAMPAIGN_TYPE_VALUES, CAMPAIGN_OBJECTIVE_VALUES } from "@/lib/domain/vocabulary";
import { serializeDocs } from "@/lib/db/serialize";

// Ported from the SaaS `app/api/workspaces/[id]/pipelines/route.ts` (Phase 7). Changes forced by
// S3/S6 only: the workspace comes from the verified session (`requireWorkspace`, first, before
// the body is parsed) instead of a URL id checked with `assertWorkspaceAccess`, and the audit
// user id is the Shopify staff `sub` (S6). Validation, the availability gate, refusals, status
// codes and messages are unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// Pipelines: list and create.
//
// THE CREATE GATE IS THE SAME FUNCTION THE PICKER RENDERS. A merchant who sees
// Shopping disabled with a reason and posts the request anyway gets THAT
// REASON back, byte for byte — `campaignTypeAvailability` is called here as
// well as in the UI, so the two cannot drift. That is the whole point of the
// availability module being pure and taking the connection view.
//
// GET NEVER SPENDS. It reads the connection document (already cached account
// context) and computes availability in memory. No Google call, no Anthropic
// call, no third-party anything — the reference's "GET never calls Claude"
// discipline (§3.6.5), which is also the cheapest half of cost control.
// ─────────────────────────────────────────────────────────────────────────────

const createSchema = z.object({
  name: z.string().trim().min(1).max(120),
  campaignType: z.enum(CAMPAIGN_TYPE_VALUES),
  objective: z.enum(CAMPAIGN_OBJECTIVE_VALUES).optional(),
  /** Whole units of the account's currency, converted to micros here. */
  budgetDaily: z.number().positive().finite(),
  landingPageUrl: z.string().trim().max(2048).optional(),
  locationCode: z.number().int().positive().optional(),
  // Shopping: which feed inside the Merchant Center account. Required for Shopping, below.
  feedLabel: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,20}$/, "A feed label is up to 20 letters, numbers, - or _.")
    .optional(),
  // App campaigns: the store, and the app id OR its store link (parsed below).
  appStore: z.enum(APP_STORE_VALUES).optional(),
  appInput: z.string().trim().max(500).optional(),
  // Local store visits: the business name Google shows (25 characters max).
  businessName: z.string().trim().min(1).max(25).optional(),
  // YouTube: the link to the merchant's own video (parsed below).
  youtubeInput: z.string().trim().max(500).optional(),
});

export async function GET(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;

  const [pipelines, connections] = await Promise.all([
    listPipelines(id),
    findConnections(id),
  ]);

  const view = describeGoogleConnection(
    connections.google ? toPublicGoogleConnection(connections.google) : null,
  );

  return NextResponse.json({
    pipelines: serializeDocs(pipelines),
    // The picker's own data, so the client never re-decides the rule.
    campaignTypes: campaignTypeOptions(view),
    connection: view,
  });
}

export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;
  const userId = auth.session.staffUserId;

  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Check the campaign details and try again.", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const input = parsed.data;

  // ── the SAME gate the picker rendered ─────────────────────────────────────
  const connections = await findConnections(id);
  const view = describeGoogleConnection(
    connections.google ? toPublicGoogleConnection(connections.google) : null,
  );
  const availability = campaignTypeAvailability(input.campaignType, view);

  if (!availability.available) {
    await appendAuditLog({
      workspaceId: id,
      userId,
      action: "pipeline.created",
      outcome: "refused",
      platform: "google",
      detail: { campaignType: input.campaignType, state: view.state },
    });
    // 409, not 403: the request is well-formed and the caller is entitled to
    // make it — the workspace's current state is what refuses it, and that
    // state is changeable.
    return NextResponse.json({ error: availability.reason }, { status: 409 });
  }

  // ── the landing page, validated BEFORE it is persisted (§3.7) ────────────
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

  // The geo target is validated here but NOT required yet — a draft can be
  // created without one, and the LAUNCH is where it becomes mandatory. Failing
  // creation on it would stop a merchant saving work in progress.
  if (input.locationCode !== undefined) {
    try {
      requireGeoTarget(input.locationCode, input.campaignType);
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Choose a target market." },
        { status: 400 },
      );
    }
  }

  if (input.campaignType === "shopping" && !input.feedLabel) {
    return NextResponse.json(
      { error: "A Shopping campaign needs a product feed label (usually your country code, like IN)." },
      { status: 400 },
    );
  }

  // The objective must be one this type can carry (App promotion ⇔ App).
  const objective = input.objective ?? defaultObjectiveFor(input.campaignType);
  const mismatch = objectiveTypeMismatch(input.campaignType, objective);
  if (mismatch) return NextResponse.json({ error: mismatch }, { status: 400 });

  // App campaigns need the app at creation: Google makes it immutable.
  let app: { store: "google_play" | "apple_app_store"; appId: string } | null = null;
  if (input.campaignType === "app") {
    const parsedApp = parseAppStoreInput(input.appInput ?? "", input.appStore ?? "google_play");
    if (!parsedApp.ok) return NextResponse.json({ error: parsedApp.reason }, { status: 400 });
    app = { store: parsedApp.store, appId: parsedApp.appId };
  }

  // Local store visits and YouTube need the business name Google shows.
  if ((input.campaignType === "local" || input.campaignType === "youtube") && !input.businessName) {
    return NextResponse.json(
      { error: "Add your business name (up to 25 characters) — Google shows it on Local store visits ads." },
      { status: 400 },
    );
  }

  // YouTube needs the video, read from the link the merchant pasted.
  let youtubeVideoId: string | undefined;
  if (input.campaignType === "youtube") {
    const parsedVideo = parseYoutubeVideo(input.youtubeInput ?? "");
    if (!parsedVideo.ok) return NextResponse.json({ error: parsedVideo.reason }, { status: 400 });
    youtubeVideoId = parsedVideo.videoId;
  }

  const pipeline = await createPipeline(id, {
    name: input.name,
    campaignType: input.campaignType,
    objective,
    // Micros, converted once at the boundary. `Math.round` because a merchant
    // typing 12.345 must not produce a fractional micro Google refuses.
    budgetDailyMicros: Math.round(input.budgetDaily * 1_000_000),
    landingPageUrl,
    locationCode: input.locationCode,
    feedLabel: input.feedLabel,
    appStore: app?.store,
    appId: app?.appId,
    businessName:
      input.campaignType === "local" || input.campaignType === "youtube" ? input.businessName : undefined,
    youtubeVideoId,
  });

  await appendAuditLog({
    workspaceId: id,
    userId,
    action: "pipeline.created",
    outcome: "success",
    platform: "google",
    detail: {
      pipelineId: pipeline._id,
      campaignType: pipeline.campaignType,
      objective: pipeline.objective,
      budgetDailyMicros: pipeline.budgetDailyMicros,
    },
  });

  return NextResponse.json({ pipeline: serializeDocs([pipeline])[0] }, { status: 201 });
}
