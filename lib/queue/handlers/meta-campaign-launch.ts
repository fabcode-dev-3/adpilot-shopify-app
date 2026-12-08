import { launchMetaCampaign } from "../../meta-ads/launch";
import { checkMetaLaunchReadiness } from "../../meta-ads/launch-readiness";
import { markMetaPipelineLaunchFailed } from "../../db/repo/meta-pipelines";
import type { JobHandler } from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// Launch a Meta ad, from the worker. Thin — every decision is in
// `lib/meta-ads/launch.ts`, which takes injectable ports and is fixture-tested.
//
// THE TRANSLATION IS THE JUDGEMENT THIS FILE MAKES, and it differs from the
// Google handler in one important way: a Meta launch that fails PART WAY has
// already created real objects, and the correct queue outcome is a RETRYABLE
// failure rather than a terminal one — because the retry reconciles each step
// by name and resumes. Marking a partial Meta launch terminal would strand a
// campaign with no ad: paused, spending nothing, and invisible as incomplete.
// ─────────────────────────────────────────────────────────────────────────────

export const metaCampaignLaunchHandler: JobHandler<"meta_campaign.launch"> = async (ctx) => {
  // ── THE AUTHORITATIVE GATE, IMMEDIATELY BEFORE THE FIRST META MUTATION ──
  //
  // The POST ran it before queueing; the data can change between that press
  // and this claim. Re-run here so a job never creates part of a campaign for
  // an ad that is no longer sendable. An already-launched pipeline falls
  // through to the launcher's own idempotent success path, and a partial
  // launch (campaign, no ad) is `resumable` and not blocked by this.
  const readiness = await checkMetaLaunchReadiness({
    workspaceId: ctx.payload.workspaceId,
    metaPipelineId: ctx.payload.metaPipelineId,
    actorUserId: ctx.payload.enqueuedByUserId,
    workspaceWebsiteUrl: ctx.payload.workspaceWebsiteUrl,
  });
  if (!readiness.ready && !readiness.alreadyLaunched) {
    await markMetaPipelineLaunchFailed(ctx.payload.workspaceId, ctx.payload.metaPipelineId, "not_ready");
    return {
      ok: false,
      // Terminal: nothing about a blocker changes on its own, and a retry would
      // only refuse again.
      failure: { kind: "not_authorized" },
      detail: {
        metaPipelineId: ctx.payload.metaPipelineId,
        refusal: "not_ready",
        areas: [...new Set(readiness.blockers.map((blocker) => blocker.area))],
      },
    };
  }

  const outcome = await launchMetaCampaign({
    workspaceId: ctx.payload.workspaceId,
    metaPipelineId: ctx.payload.metaPipelineId,
    actorUserId: ctx.payload.enqueuedByUserId,
    workspaceWebsiteUrl: ctx.payload.workspaceWebsiteUrl,
  });

  if (outcome.ok) {
    return {
      ok: true,
      detail: {
        metaPipelineId: ctx.payload.metaPipelineId,
        campaignId: outcome.campaign?._id,
        metaCampaignId: outcome.campaign?.metaCampaignId,
        // Which steps this run created vs adopted from a previous attempt —
        // the evidence the reconcile did its job.
        created: outcome.created,
        adopted: outcome.adopted,
        createdPaused: true,
      },
    };
  }

  const refusal = outcome.refusal;
  if (!refusal) {
    return { ok: false, failure: { kind: "internal" }, detail: { metaPipelineId: ctx.payload.metaPipelineId } };
  }

  switch (refusal.code) {
    // ── ALREADY DONE. Reported as SUCCESS: the work is complete and the only
    // thing wrong is that this job asked twice.
    case "already_launched":
      return {
        ok: true,
        detail: {
          metaPipelineId: ctx.payload.metaPipelineId,
          campaignId: refusal.campaign._id,
          alreadyLaunched: true,
        },
      };

    // ── NOT RETRYABLE: nothing about these changes on its own.
    case "pipeline_missing":
    case "no_connection":
    case "no_account":
    case "no_creative":
    case "bad_link_url":
      return {
        ok: false,
        failure: { kind: "not_authorized" },
        detail: { metaPipelineId: ctx.payload.metaPipelineId, refusal: refusal.code },
      };

    // ── WHAT META REPORTS ABOUT THE ACCOUNT OR PAGE. Terminal: an unpaid
    // balance or an unshared Page does not change by retrying.
    case "assets":
      return {
        ok: false,
        failure: { kind: "not_authorized" },
        detail: {
          metaPipelineId: ctx.payload.metaPipelineId,
          refusal: refusal.code,
          findings: refusal.findings.map((f) => f.kind),
          created: outcome.created,
          adopted: outcome.adopted,
        },
      };

    case "plan_invalid":
      return {
        ok: false,
        failure: { kind: "not_authorized" },
        detail: {
          metaPipelineId: ctx.payload.metaPipelineId,
          refusal: refusal.code,
          problemCount: refusal.problems.length,
          problemKinds: [...new Set(refusal.problems.map((p) => p.kind))],
        },
      };

    // ── A PLATFORM FAILURE at a specific step. `retryDecision` decides from
    // the classified code, and the step is recorded so an operator can see
    // exactly how far the launch got.
    case "platform":
      return {
        ok: false,
        failure: { kind: "platform", code: refusal.classifiedCode as never },
        detail: {
          metaPipelineId: ctx.payload.metaPipelineId,
          step: refusal.step,
          code: refusal.classifiedCode,
          created: outcome.created,
          adopted: outcome.adopted,
        },
      };
  }
};
