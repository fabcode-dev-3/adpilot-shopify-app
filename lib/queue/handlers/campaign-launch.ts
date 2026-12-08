import { markPipelineLaunchFailed } from "../../db/repo/pipelines";
import { launchCampaign, relaunchCampaign } from "../../google-ads/launch";
import type { JobHandler } from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// Launch a campaign, from the worker.
//
// THIN ON PURPOSE. Every decision lives in `lib/google-ads/launch.ts` — the
// reconcile, the validate-only pass, the atomic mutate, the recording — so it
// is all testable without a queue. This handler's job is to translate that
// module's refusal vocabulary into the queue's `FailureKind`, and the
// translation is the only judgement it makes.
//
// THE TRANSLATION IS WHERE THE MONEY IS. Getting `already_launched` wrong as a
// retryable failure would mean the queue re-running a launch that succeeded;
// getting a transient network error wrong as terminal would leave a merchant's
// campaign unbuilt with no retry. So every refusal code is mapped explicitly
// and the mapping is exhaustive by type — a new refusal code fails the build
// rather than falling through to a default.
//
// THE GUARD HAS ALREADY RUN. `executeJob` resolved the Workspace, confirmed it
// still exists and that the store is still INSTALLED (Phase 4: the installation,
// not a user, is the authority — see guard.ts). A launch is the operation where "authorized by having been
// enqueued" would be most expensive, and it is not how this works.
// ─────────────────────────────────────────────────────────────────────────────

export const campaignLaunchHandler: JobHandler<"campaign.launch"> = async (ctx) => {
  // ONE JOB TYPE, TWO ENTRY POINTS. A relaunch has the same claim, the same
  // retry budget and the same terminal-vs-retryable mapping as a launch; the
  // only difference is which function assembles and records it, and that
  // difference is three lines. A second job type would duplicate the whole
  // translation below for no behaviour of its own.
  //
  // The FLAG chooses the path, never the presence of a campaign row: a launch
  // whose record exists must refuse (`already_launched`), and a relaunch whose
  // record exists is the ordinary case.
  const relaunching = Boolean(ctx.payload.relaunchOfGoogleCampaignId);
  const request = {
    workspaceId: ctx.payload.workspaceId,
    pipelineId: ctx.payload.pipelineId,
    actorUserId: ctx.payload.enqueuedByUserId,
    workspaceWebsiteUrl: ctx.payload.workspaceWebsiteUrl,
  };
  const outcome = relaunching ? await relaunchCampaign(request) : await launchCampaign(request);

  if (outcome.ok) {
    return {
      ok: true,
      detail: {
        pipelineId: ctx.payload.pipelineId,
        campaignId: outcome.campaign._id,
        googleCampaignId: outcome.campaign.googleCampaignId,
        // TRUE when a previous attempt had already created it at Google and
        // this run only recorded it. Worth auditing distinctly: it is the
        // evidence the reconcile did its job.
        adopted: outcome.adopted,
        relaunched: Boolean(outcome.relaunched),
        createdPaused: true,
      },
    };
  }

  const refusal = outcome.refusal;
  const pipelineIdForLog = request.pipelineId;
  // Which refusal stopped this launch, in the worker's own log. A code only.
  console.warn(
    `[launch] refused pipeline=${pipelineIdForLog} code=${refusal.code} relaunch=${relaunching}`,
  );

  switch (refusal.code) {
    // ── ALREADY DONE. Reported as SUCCESS to the queue, deliberately.
    //
    // The work is complete; the only thing wrong is that this job asked for it
    // twice. Failing it would retry a launch that succeeded, and a retry that
    // reconciles is still a pair of Google reads for nothing.
    case "already_launched":
      return {
        ok: true,
        detail: {
          pipelineId: ctx.payload.pipelineId,
          campaignId: refusal.campaign._id,
          alreadyLaunched: true,
        },
      };

    // ── NOT RETRYABLE, because nothing about them changes on their own.
    case "pipeline_missing":
    case "no_connection":
    case "no_account":
    case "no_copy":
    // An ad group with no ad of its own. Terminal for the same reason
    // `no_copy` is: a retry cannot write the copy that is missing.
    case "group_copy_missing":
    case "bad_final_url":
    // Local store visits: no stores, an unreadable location check (the merchant
    // presses again — a background retry guessing is worse), or an image that
    // could not be read back.
    case "no_store_locations":
    case "store_locations_unknown":
    case "images_unreadable":
      // THE PIPELINE IS MARKED FAILED, and forgetting this is what stranded a
      // build on "Launching…" forever: the job refused, returned, and left the
      // stage exactly as the submit had set it. Nothing else ever moved it, so
      // every later page load read a launch still in flight, the modal offered
      // no way to try again, and the merchant could neither launch nor recover.
      //
      // `plan_invalid` and the mutate failure below already did this. These five
      // are the same kind of terminal refusal and were simply missed.
      //
      // `pipeline_missing` is excluded on purpose: there is no row to mark.
      if (refusal.code !== "pipeline_missing") {
        await markPipelineLaunchFailed(
          ctx.payload.workspaceId,
          ctx.payload.pipelineId,
          refusal.code,
        );
      }
      return {
        ok: false,
        failure: { kind: "not_authorized" },
        detail: { pipelineId: ctx.payload.pipelineId, refusal: refusal.code },
      };

    // ── A RELAUNCH THAT MUST NOT BE RETRIED, and each for its own reason.
    //
    // `still_live` is the important one: Google was reached and said the
    // campaign is there. Retrying cannot change that, and if it somehow did,
    // the retry would be the thing creating a second campaign on a live budget.
    // `presence_unknown` is refused rather than retried for the same reason in
    // reverse — an unreadable account is not evidence of anything, and the
    // merchant pressing the button again is a better decision than a background
    // retry guessing.
    case "not_launched":
    case "still_live":
    case "presence_unknown":
    case "superseded":
      return {
        ok: false,
        failure: { kind: "not_authorized" },
        detail: { pipelineId: ctx.payload.pipelineId, refusal: refusal.code, relaunch: true },
      };

    case "plan_invalid":
      return {
        ok: false,
        failure: { kind: "not_authorized" },
        detail: {
          pipelineId: ctx.payload.pipelineId,
          refusal: refusal.code,
          // The COUNT and the kinds, not the messages: a change-log/audit row
          // wants to know what class of problem stopped it, and the merchant
          // reads the full list from the pre-launch check instead.
          problemCount: refusal.problems.length,
          problemKinds: [...new Set(refusal.problems.map((p) => p.kind))],
        },
      };

    // ── A PLATFORM FAILURE, classified. `retryDecision` decides from the code:
    // `invalid_grant` is terminal, `network` and `rate_limited` are not.
    case "platform":
      if (refusal.failure.code === "rate_limited_locally") {
        return {
          ok: false,
          failure: {
            kind: "rate_limited_locally",
            retryAfterMs: refusal.failure.retryAfterMs ?? 60_000,
          },
          detail: { pipelineId: ctx.payload.pipelineId, refusal: "rate_limited" },
        };
      }
      if (refusal.failure.code === "cost_ceiling") {
        return {
          ok: false,
          failure: { kind: "cost_ceiling" },
          detail: { pipelineId: ctx.payload.pipelineId, refusal: "cost_ceiling" },
        };
      }
      // A CODE and OUR OWN sentence are logged — never the platform's payload,
      // a token or a header. `stage` says where it broke: `token_refresh_failed`
      // means Google rejected the saved login before any campaign call was made.
      console.warn(
        `[launch] platform failure pipeline=${pipelineIdForLog} stage=${refusal.failure.code} ` +
          `classified=${refusal.failure.classified.code} reconnect=${refusal.failure.classified.requiresReconnect} ` +
          `message="${refusal.failure.classified.message}"`,
      );
      return {
        ok: false,
        failure: { kind: "platform", code: refusal.failure.classified.code },
        detail: {
          pipelineId: ctx.payload.pipelineId,
          refusal: refusal.failure.code,
          code: refusal.failure.classified.code,
        },
      };
  }
};
