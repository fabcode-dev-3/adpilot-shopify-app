// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/launch/route.ts` (Phase 7).
// Changed only where the conversion forces it:
//   · S3: `auth()` + `assertWorkspaceAccess(userId, id)` (the SaaS `resolve` helper) become
//     `requireWorkspace(request)` as the first statement; the workspace is the session's.
//   · S6: the actor / audit / enqueuer id is the Shopify staff `sub` (`userId`). The SaaS's
//     `session?.user?.id ?? workspace.ownerId` fallback is gone — there is no owner.
//   · S8: `workspaceWebsiteUrl` is `storeWebsiteUrl(workspace)` (the shop's primary domain).
// Refusals, enqueue keys, statuses and messages are the SaaS's unchanged.
import { NextResponse } from "next/server";
import { launchJobKey } from "@/lib/google-ads/launch-retry";
import { requireWorkspace } from "@/lib/workspace/access";
import { storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { findPipeline, advanceStage } from "@/lib/db/repo/pipelines";
import { findCampaignForPipeline } from "@/lib/db/repo/campaigns";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { checkLaunch } from "@/lib/google-ads/launch";
import { enqueueWorkspaceJob } from "@/lib/queue/enqueue";
import { isQueueConfigured, RedisNotConfiguredError } from "@/lib/queue/redis";
import { serializeDoc } from "@/lib/db/serialize";

// ─────────────────────────────────────────────────────────────────────────────
// GET  — the pre-launch check. Google's own verdict, and it creates nothing.
// POST — enqueue the launch.
//
// THE LAUNCH IS ENQUEUED, NOT RUN INLINE, and the reason is not duration.
// A launch is one atomic mutate and is fast. It is queued because the queue is
// what gives it the two properties a request cannot:
//
//   · an ATOMIC CLAIM — a double-clicked Launch button produces ONE job. The
//     job id is `campaign.launch:{workspaceId}:{pipelineId}`, so BullMQ refuses
//     the second before any code runs, and `JobRun`'s unique index refuses it
//     durably after the queue has forgotten it.
//   · a DURABLE record of the attempt that survives the request, so a merchant
//     closing the tab does not abandon a half-created campaign.
//
// GET IS THE ONE PLACE THIS PRODUCT SPENDS MONEY ON A READ, AND IT IS
// DELIBERATE. §3.6.5's rule is "GET never calls Claude" and "no API call on
// page load" — this is neither: it is an explicit, user-initiated pre-launch
// check, it is metered per workspace like every other Google call, and the
// alternative is a merchant discovering an asset problem at the moment their
// campaign fails. It is NOT called on page load; the client asks for it.
// ─────────────────────────────────────────────────────────────────────────────

export async function GET(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const workspaceId = auth.workspace._id;
  const userId = auth.session.staffUserId;
  const { pipelineId } = await ctx.params;

  const pipeline = await findPipeline(workspaceId, pipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This campaign build was not found." }, { status: 404 });
  }

  const already = await findCampaignForPipeline(workspaceId, pipelineId);
  if (already) {
    return NextResponse.json({
      ready: false,
      alreadyLaunched: true,
      message:
        "This campaign has already been launched. Launching again would create a second " +
        "campaign spending the same budget.",
      campaign: serializeDoc(already),
    });
  }

  const check = await checkLaunch({
    workspaceId,
    pipelineId,
    actorUserId: userId,
    workspaceWebsiteUrl: storeWebsiteUrl(workspace),
  });

  if (!check.ok) {
    // Did GOOGLE give a verdict? Only a plan we found invalid, or a 400 refusal from
    // Google, is one. Anything else means the check never
    // completed, and the screen must not say "Google would refuse this".
    const refusal = check.refusal;
    const googleRefused =
      refusal.code === "plan_invalid" ||
      (refusal.code === "platform" && refusal.failure.classified.googleRefused === true);
    return NextResponse.json({
      ready: false,
      couldNotCheck: !googleRefused,
      // The part of the campaign Google objected to, e.g. “the campaign settings → Shopping setting → feed label”.
      where: refusal.code === "platform" && googleRefused ? (refusal.where ?? []) : [],
      // The same locations as data, so the screen can offer a fix for each.
      issues: refusal.code === "platform" && googleRefused ? (refusal.issues ?? []) : [],
      // What the user can change to get past a refusal. Only for a real Google refusal.
      fixes:
        refusal.code === "platform" && googleRefused ? (refusal.failure.classified.refusalFixes ?? []) : [],
      code: check.refusal.code,
      message: check.refusal.message,
      // Every problem at once, each with the sentence the copy form uses, so a
      // merchant fixes everything in one pass rather than resubmitting.
      problems:
        check.refusal.code === "plan_invalid"
          ? check.refusal.problems.map((problem) => problem.message)
          : [],
    });
  }

  return NextResponse.json({
    ready: true,
    // What will be created, confirmed by Google's own validate-only pass.
    summary: check.plan.summary,
    message:
      "Google accepted this campaign in a validation pass. It will be created PAUSED — " +
      "nothing spends until you resume it.",
  });
}

export async function POST(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;
  const workspaceId = auth.workspace._id;
  const userId = auth.session.staffUserId;
  const { pipelineId } = await ctx.params;

  const pipeline = await findPipeline(workspaceId, pipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This campaign build was not found." }, { status: 404 });
  }

  // Refused HERE as well as in the handler. The handler's check is the
  // guarantee (it holds the claim); this one exists so a merchant clicking a
  // stale button gets an immediate, specific answer instead of a job that
  // completes with `alreadyLaunched`.
  const already = await findCampaignForPipeline(workspaceId, pipelineId);
  if (already) {
    return NextResponse.json(
      {
        error:
          "This campaign has already been launched. Launching again would create a second " +
          "campaign spending the same budget.",
        campaign: serializeDoc(already),
      },
      { status: 409 },
    );
  }

  if (!isQueueConfigured()) {
    // Degraded with a stated reason rather than silently running inline, which
    // would lose the atomic claim that stops a double launch.
    return NextResponse.json(
      { error: new RedisNotConfiguredError().message },
      { status: 503 },
    );
  }

  await appendAuditLog({
    workspaceId,
    userId,
    action: "campaign.launch_requested",
    outcome: "success",
    platform: "google",
    detail: { pipelineId, campaignType: pipeline.campaignType, objective: pipeline.objective },
  });

  const enqueued = await enqueueWorkspaceJob("campaign.launch", {
    workspaceId,
    // THE IDEMPOTENCY KEY IS THE PIPELINE ID, not a timestamp. One pipeline
    // launches once: a second click produces the same job id, which BullMQ
    // refuses, and the durable `JobRun` row refuses it after the queue forgets.
    jobKey: launchJobKey(pipelineId, pipeline.stage, pipeline.lastErrorAt),
    enqueuedAt: new Date().toISOString(),
    enqueuedByUserId: userId,
    pipelineId,
    workspaceWebsiteUrl: storeWebsiteUrl(workspace),
  }, { replaceFinished: true });

  if (!enqueued.enqueued && enqueued.reason !== "duplicate") {
    return NextResponse.json({ error: enqueued.message }, { status: 503 });
  }

  // `launch_pending` set AFTER the enqueue succeeded, so a pipeline is never
  // left claiming a launch is in flight when nothing was queued.
  await advanceStage(workspaceId, pipelineId, "launch_pending");

  return NextResponse.json(
    {
      queued: true,
      duplicate: !enqueued.enqueued,
      message: enqueued.enqueued
        ? "Launch queued. The campaign will be created PAUSED — nothing spends until you " +
          "resume it."
        : "This launch is already in progress.",
    },
    { status: 202 },
  );
}
