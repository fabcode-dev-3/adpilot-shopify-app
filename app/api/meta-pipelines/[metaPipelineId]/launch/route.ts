// Ported from the SaaS `app/api/workspaces/[id]/meta-pipelines/[metaPipelineId]/launch/route.ts`
// (Phase 8). Changed only where the conversion forces it:
//   · S3: `currentUserId()` + `assertWorkspaceAccess(userId, id)` become
//     `requireWorkspace(request)` as the first statement; the workspace is the session's.
//   · S6: the actor / audit / enqueuer id is the Shopify staff `sub` (`userId`).
//   · S8: `workspaceWebsiteUrl` is `storeWebsiteUrl(workspace)` (the shop's primary domain).
// The connection gate, the readiness gate, Meta's validate-only check, the two-part
// "already launched" question (D45/D51 resume), the enqueue key, statuses and messages are
// the SaaS's unchanged.
import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { findMetaPipeline, advanceMetaPipelineStage } from "@/lib/db/repo/meta-pipelines";
import {
  findMetaCampaignForPipeline,
  findMetaAdForCampaign,
} from "@/lib/db/repo/meta-campaigns";
import { findMetaConnection } from "@/lib/db/repo/connections";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { toPublicMetaConnection } from "@/lib/workspace/serialize";
import { describeMetaConnection } from "@/lib/workspace/meta-connection-state";
import { checkMetaLaunch } from "@/lib/meta-ads/launch";
import { checkMetaLaunchReadiness } from "@/lib/meta-ads/launch-readiness";
import { metaRefusalFindings } from "@/lib/meta-ads/launch-review";
import { loadMetaLaunchState } from "@/lib/meta-ads/launch-status";
import { enqueueWorkspaceJob } from "@/lib/queue/enqueue";
import { isQueueConfigured, RedisNotConfiguredError } from "@/lib/queue/redis";
import { serializeDoc } from "@/lib/db/serialize";

// ─────────────────────────────────────────────────────────────────────────────
// GET  — the pre-launch check. Meta's own verdict, and it creates nothing.
// POST — enqueue the launch.
//
// THE SAME SHAPE AS THE GOOGLE LAUNCH ROUTE, and the same reason for queueing:
// an atomic claim so a double-clicked Launch cannot produce two campaigns, plus
// a durable record of the attempt that outlives the request. Meta adds a third
// reason the Google side does not have — the launch is FOUR separate creates
// with no transaction, so it is the one operation in this project that
// genuinely expects to be RESUMED, and the queue's retry is what resumes it.
//
// ── THE ONE PLACE THIS ROUTE PAIR DIFFERS FROM THE GOOGLE ONE ──
//
// "Already launched" is not a single question here. A Meta launch can stop
// between any two steps, so `MetaCampaign` existing does NOT mean the ad does.
// A campaign with no ad is a PARTIAL launch: it spends nothing, serves nothing,
// and the correct answer is *resume*, not *refuse*. So both handlers ask the
// two-part question — is there a campaign, and does it have an ad — and only
// the second refuses. Treating a partial launch as complete would strand a
// merchant with a campaign that can never serve and no way to say so.
//
// GET SPENDS A METERED READ, DELIBERATELY, exactly as the Google check does:
// it is user-initiated (never a page load), it is rate-limited and metered per
// workspace like every other Graph call, and the alternative is a merchant
// discovering a rejected payload at the moment their launch fails.
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = { params: Promise<{ metaPipelineId: string }> };

export async function GET(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const userId = auth.session.staffUserId;
  const { metaPipelineId } = await ctx.params;

  const pipeline = await findMetaPipeline(workspace._id, metaPipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This Meta ad build was not found." }, { status: 404 });
  }

  // The connection gate FIRST, and it costs nothing — a workspace whose Meta
  // token is revoked must not be charged a metered validate-only read to be
  // told so.
  const connection = await findMetaConnection(workspace._id);
  const view = describeMetaConnection(connection ? toPublicMetaConnection(connection) : null);
  if (!view.campaigns.available) {
    return NextResponse.json({
      ready: false,
      code: "no_connection",
      message: view.campaigns.reason,
      problems: [],
    });
  }

  const already = await findMetaCampaignForPipeline(workspace._id, metaPipelineId);
  if (already) {
    const ad = await findMetaAdForCampaign(workspace._id, already._id);
    if (ad) {
      return NextResponse.json({
        ready: false,
        alreadyLaunched: true,
        code: "already_launched",
        message:
          "This Meta ad has already been launched. Launching again would create a second " +
          "campaign spending the same budget.",
        campaign: serializeDoc(already),
        problems: [],
      });
    }
  }

  // ── THE AUTHORITATIVE READINESS, BEFORE META'S METERED CHECK ────────────
  //
  // Free — database reads and a dry-run plan — and it goes first for that
  // reason: an ad AutoAds AI already knows cannot launch must not cost a
  // validate-only Graph call to be told so. The SAME result the preview renders
  // and the POST enforces, returned structured so the screen can route each
  // blocker to its step.
  const readiness = await checkMetaLaunchReadiness({
    workspaceId: workspace._id,
    metaPipelineId,
    actorUserId: userId,
    workspaceWebsiteUrl: storeWebsiteUrl(workspace),
  });
  if (!readiness.ready) {
    return NextResponse.json({
      ready: false,
      code: "not_ready",
      message: readiness.blockers[0]?.problem ?? "This campaign is not ready to launch.",
      problems: readiness.blockers.map((blocker) => blocker.problem),
      blockers: readiness.blockers,
      warnings: readiness.warnings.map((warning) => warning.problem),
      resumable: readiness.resumable,
    });
  }

  const check = await checkMetaLaunch({
    workspaceId: workspace._id,
    metaPipelineId,
    actorUserId: userId,
    workspaceWebsiteUrl: storeWebsiteUrl(workspace),
  });

  if (!check.ok) {
    return NextResponse.json({
      ready: false,
      code: check.refusal.code,
      message: check.refusal.message,
      // Every problem at once, each with the sentence the creative form uses,
      // so a merchant fixes everything in one pass rather than resubmitting.
      problems:
        check.refusal.code === "plan_invalid"
          ? check.refusal.problems.map((problem) => problem.message)
          : [],
      // Structured, so a permission refusal routes to the connection's Fix.
      blockers: metaRefusalFindings(check.refusal),
      // A partial launch is resumable, and saying so is the whole point of
      // distinguishing it above.
      resumable: Boolean(already),
    });
  }

  return NextResponse.json({
    ready: true,
    resumable: Boolean(already),
    summary: check.plan.summary,
    // NEVER HIDDEN ON SUCCESS. The copy was accepted and the merchant is still
    // told what a feed will clip.
    warnings: [...check.plan.warnings.map((warning) => warning.message), ...check.assetWarnings],
    // WHAT WAS ACTUALLY CHECKED, AND WHAT WAS NOT. The ad set and the ad
    // reference ids that do not exist yet, so Meta cannot validate them here;
    // claiming a full dry run would be a check that validated less than it
    // appeared to.
    validatedSteps: check.validatedSteps,
    unvalidatedSteps: check.unvalidatedSteps,
    message:
      "Meta accepted the campaign and the ad creative in a validation pass. The ad set " +
      "and the ad are validated at launch, where their parent ids exist. Everything is " +
      "created PAUSED — nothing spends until you resume it.",
  });
}

export async function POST(request: Request, ctx: Ctx) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const userId = auth.session.staffUserId;
  const { metaPipelineId } = await ctx.params;

  const pipeline = await findMetaPipeline(workspace._id, metaPipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This Meta ad build was not found." }, { status: 404 });
  }

  // Refused HERE as well as in the handler. The handler's check is the
  // guarantee (it holds the claim); this one exists so a merchant clicking a
  // stale button gets an immediate, specific answer instead of a job that
  // completes with `alreadyLaunched`.
  const already = await findMetaCampaignForPipeline(workspace._id, metaPipelineId);
  if (already) {
    const ad = await findMetaAdForCampaign(workspace._id, already._id);
    if (ad) {
      return NextResponse.json(
        {
          error:
            "This Meta ad has already been launched. Launching again would create a second " +
            "campaign spending the same budget.",
          campaign: serializeDoc(already),
        },
        { status: 409 },
      );
    }
  }

  // The connection gate, with the same sentence the picker rendered.
  const connection = await findMetaConnection(workspace._id);
  const view = describeMetaConnection(connection ? toPublicMetaConnection(connection) : null);
  if (!view.campaigns.available) {
    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "campaign.launch_requested",
      outcome: "refused",
      platform: "meta",
      detail: { metaPipelineId, reason: "connection", state: view.state },
    });
    return NextResponse.json({ error: view.campaigns.reason }, { status: 409 });
  }

  // ── ONE LAUNCH AT A TIME ────────────────────────────────────────────────
  //
  // A launch already accepted and not yet at an outcome refuses a second press,
  // before anything is re-checked or queued. (The job id and the `JobRun` claim
  // refuse it too — this makes it an answer rather than a silent duplicate.)
  const current = await loadMetaLaunchState(workspace._id, metaPipelineId);
  if (current?.state === "launching") {
    return NextResponse.json(
      {
        error:
          "This campaign is already launching. Wait for the result — it appears here as " +
          "soon as Meta has created the campaign, ad set and ad, or as soon as a step fails.",
        code: "already_launching",
        launch: current,
      },
      { status: 409 },
    );
  }

  // ── THE AUTHORITATIVE GATE, RE-RUN HERE ─────────────────────────────────
  //
  // The screen is not a gate — this route is reachable without one ever having
  // rendered, and the data can change between a render and a press. So the
  // SAME readiness the preview showed is re-run now, BEFORE the enqueue: nothing
  // is claimed, no stage is advanced, and nothing reaches the merchant's Meta
  // account for an ad AutoAds AI knows it cannot send. The worker runs it again
  // immediately before its first Meta mutation.
  //
  // It is deliberately NOT a Meta claim. Meta reviews an ad after submission;
  // this is AutoAds AI declining to submit.
  const readiness = await checkMetaLaunchReadiness({
    workspaceId: workspace._id,
    metaPipelineId,
    actorUserId: userId,
    workspaceWebsiteUrl: storeWebsiteUrl(workspace),
  });
  if (!readiness.ready) {
    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "campaign.launch_requested",
      outcome: "refused",
      platform: "meta",
      detail: {
        metaPipelineId,
        reason: "not_ready",
        areas: [...new Set(readiness.blockers.map((blocker) => blocker.area))],
      },
    });
    return NextResponse.json(
      {
        error: readiness.blockers[0]?.problem ?? "This campaign is not ready to launch.",
        code: "not_ready",
        blockers: readiness.blockers,
      },
      { status: 409 },
    );
  }

  // ── META'S OWN VALIDATE-ONLY CHECK, BEFORE THE ENQUEUE ──────────────────
  //
  // The same check "Validate with Meta" runs (campaign + ad creative, validate
  // only — nothing is created). AutoAds AI's readiness cannot see a refusal only
  // Meta can make — the 2026-09-24 launch passed readiness, created the
  // campaign and the ad set, and was then refused the ad creative (#200/1487194,
  // a Page permission). Run here, that refusal is a 409 with the blocker before
  // anything is queued. The launch itself re-validates the creative before its
  // first create, so this is not the only line.
  const metaCheck = await checkMetaLaunch({
    workspaceId: workspace._id,
    metaPipelineId,
    actorUserId: userId,
    workspaceWebsiteUrl: storeWebsiteUrl(workspace),
  });
  if (!metaCheck.ok) {
    const blockers = metaRefusalFindings(metaCheck.refusal);
    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "campaign.launch_requested",
      outcome: "refused",
      platform: "meta",
      detail: {
        metaPipelineId,
        reason: "meta_refused",
        code: metaCheck.refusal.code === "platform" ? metaCheck.refusal.classifiedCode : metaCheck.refusal.code,
        step: metaCheck.refusal.code === "platform" ? metaCheck.refusal.step : null,
      },
    });
    return NextResponse.json(
      { error: blockers[0]?.problem ?? metaCheck.refusal.message, code: "meta_refused", blockers },
      { status: 409 },
    );
  }

  if (!isQueueConfigured()) {
    // Degraded with a stated reason rather than silently running inline, which
    // would lose the atomic claim that stops a double launch.
    return NextResponse.json({ error: new RedisNotConfiguredError().message }, { status: 503 });
  }

  await appendAuditLog({
    workspaceId: workspace._id,
    userId,
    action: "campaign.launch_requested",
    outcome: "success",
    platform: "meta",
    detail: {
      metaPipelineId,
      objective: pipeline.objective,
      resuming: Boolean(already),
    },
  });

  const enqueued = await enqueueWorkspaceJob("meta_campaign.launch", {
    workspaceId: workspace._id,
    // THE IDEMPOTENCY KEY IS THE PIPELINE ID, not a timestamp. One pipeline
    // launches once: a second click produces the same job id, which BullMQ
    // refuses, and the durable `JobRun` row refuses it after the queue forgets.
    jobKey: metaPipelineId,
    enqueuedAt: new Date().toISOString(),
    enqueuedByUserId: userId,
    metaPipelineId,
    workspaceWebsiteUrl: storeWebsiteUrl(workspace),
  }, {
    // A RETRY AFTER A FAILURE must actually run: the previous job under this id
    // is finished, and is replaced. One still waiting or running is not.
    replaceFinished: true,
  });

  if (!enqueued.enqueued && enqueued.reason !== "duplicate") {
    return NextResponse.json({ error: enqueued.message }, { status: 503 });
  }
  if (!enqueued.enqueued) {
    // STILL WAITING OR RUNNING — a duplicate, refused rather than answered as
    // though a new launch had been accepted.
    return NextResponse.json(
      { error: "This campaign is already launching. Wait for the result.", code: "already_launching" },
      { status: 409 },
    );
  }

  // `launch_pending` set AFTER the enqueue succeeded, so a pipeline is never
  // left claiming a launch is in flight when nothing was queued.
  await advanceMetaPipelineStage(workspace._id, metaPipelineId, "launch_pending");

  // ACCEPTED IS NOT LAUNCHED. This answer means the request was queued — the
  // outcome arrives through `…/launch/status`, which the screen polls.
  return NextResponse.json(
    {
      queued: true,
      accepted: true,
      resuming: Boolean(already),
      message: already
        ? "Launch request accepted. Part of this campaign was created by an earlier attempt; " +
          "the run reuses it and creates only what is missing. Everything stays PAUSED."
        : "Launch request accepted. AutoAds AI is now creating the campaign, ad set and ad on " +
          "Meta, all PAUSED — this is not a result yet.",
    },
    { status: 202 },
  );
}
