// Ported from the SaaS `app/api/workspaces/[id]/pipelines/[pipelineId]/relaunch/route.ts` (Phase 7).
// Changed only where the conversion forces it:
//   · S3: `auth()` + `assertWorkspaceAccess(userId, id)` (the SaaS `resolve` helper) become
//     `requireWorkspace(request)` as the first statement; the workspace is the session's.
//   · S6: the actor / audit / enqueuer id is the Shopify staff `sub` (`userId`). The SaaS's
//     `session?.user?.id ?? workspace.ownerId` fallback is gone — there is no owner.
//   · S8: `workspaceWebsiteUrl` is `storeWebsiteUrl(workspace)` (the shop's primary domain).
// Refusals, enqueue keys, statuses and messages are the SaaS's unchanged.
import { listGoogleImages } from "@/lib/db/repo/google-images";
import type { LocalImageRole } from "@/lib/google-ads/local-campaign";
import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { storeWebsiteUrl } from "@/lib/workspace/store-identity";
import { findPipeline } from "@/lib/db/repo/pipelines";
import { findGoogleConnection } from "@/lib/db/repo/connections";
import { findCampaignForPipeline, setLocalStatus, recordChange } from "@/lib/db/repo/campaigns";
import { appendAuditLog } from "@/lib/db/repo/audit";
import {
  listLaunchableKeywords,
  findAdCopy,
  keywordCounts,
} from "@/lib/db/repo/campaign-build";
import { listAdGroupPlan, listAdAssets } from "@/lib/db/repo/campaign-structure";
import { POLICY_STATUS_VALUES, type PolicyStatus } from "@/lib/domain/vocabulary";
import { readCampaignPresence, toLocalStatus } from "@/lib/google-ads/reconcile";
import { reviewLaunch, summarizeReadiness } from "@/lib/google-ads/launch-readiness";
import { buildLaunchSummary } from "@/lib/google-ads/launch-summary";
import {
  buildApprovalSummary,
  needsApproval,
  relaunchState,
  type ApprovalCounts,
} from "@/lib/google-ads/relaunch-summary";
import { groupKeywordsForLaunch } from "@/lib/keywords/ad-group-plan";
import { isSendable } from "@/lib/copy/rsa";
import { enqueueWorkspaceJob } from "@/lib/queue/enqueue";
import { isQueueConfigured, RedisNotConfiguredError } from "@/lib/queue/redis";

// ─────────────────────────────────────────────────────────────────────────────
// RELAUNCH — replace a campaign the merchant deleted in Google Ads.
//
// GET  reads stored state and costs NOTHING. No Google call, so the review can
//      open, re-read and poll without spending a metered allowance.
// POST asks Google whether the campaign is really gone, and only then enqueues.
//
// ── WHY THE GET DOES NOT ASK GOOGLE ──
//
// §3.6.5: no API call on page load. The "is it gone" answer already exists as
// stored state — `Campaign.localStatus === "removed"`, written by the reconcile
// route from a COMPLETED read — and the merchant refreshes it with an explicit
// press. So the review opens on what was last confirmed, says WHEN it was
// confirmed, and the POST re-reads Google itself before anything is created.
// Nothing here relies on the GET's answer being current.
//
// ── THE COUNTS ARE READ AT CONFIRMATION TIME, NOT AT MODAL-OPEN TIME ──
//
// This endpoint returns counts for display. It does NOT build a payload, and
// nothing it returns is sent to Google. The relaunch assembles its own plan
// inside the worker from `assembleLaunchPlan`, which reads the copy and the
// APPROVED assets as they stand then — so a sitelink approved while the modal
// was open is included, and one un-approved is dropped, without this route
// having to notice either.
// ─────────────────────────────────────────────────────────────────────────────

export async function GET(
  request: Request,
  ctx: { params: Promise<{ pipelineId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspaceId = auth.workspace._id;
  const { pipelineId } = await ctx.params;

  const pipeline = await findPipeline(workspaceId, pipelineId);
  if (!pipeline) {
    return NextResponse.json({ error: "This campaign build was not found." }, { status: 404 });
  }

  const campaign = await findCampaignForPipeline(workspaceId, pipelineId);
  if (!campaign) {
    return NextResponse.json(
      {
        error:
          "This build has no launched campaign, so there is nothing to relaunch. Launch it " +
          "instead.",
      },
      { status: 409 },
    );
  }

  const [connection, launchable, copy, groups, assets, counts] = await Promise.all([
    findGoogleConnection(workspaceId),
    listLaunchableKeywords(workspaceId, pipelineId),
    findAdCopy(workspaceId, pipelineId),
    listAdGroupPlan(workspaceId, pipelineId),
    listAdAssets(workspaceId, pipelineId),
    keywordCounts(workspaceId, pipelineId),
  ]);

  // The SHARED grouping rule, so the ad groups this review names are the ad
  // groups the relaunch builds. Reading the saved plan alone would describe a
  // structure the keywords no longer match.
  const grouped = groupKeywordsForLaunch(
    launchable.map((row) => ({ text: row.text, adGroupName: row.adGroupName ?? null })),
  );
  const savedByName = new Map(groups.map((group) => [group.name, group]));
  const reviewGroups =
    pipeline.campaignType === "rsa"
      ? grouped.map(([name, members]) => ({
          name,
          keywordCount: members.length,
          finalUrl: savedByName.get(name)?.finalUrl ?? null,
        }))
      : pipeline.campaignType === "local" || pipeline.campaignType === "youtube"
        ? // Performance Max: one asset group; YouTube: AutoAds AI builds its one ad
          // group with the ad. Both are checked as their own assets below.
          []
        : pipeline.campaignType === "app"
        ? // The launch builds ONE ad group for an App campaign (assembleLaunchPlan).
          [{ name: "App ad group", keywordCount: 0, finalUrl: null }]
        : groups.map((group) => ({
            name: group.name,
            keywordCount: 0,
            finalUrl: group.finalUrl ?? null,
          }));

  const approvalCounts = countApprovals(copy, assets);

  // Local store visits: image METADATA only — the review reads no bytes.
  const localImages =
    pipeline.campaignType === "local" || pipeline.campaignType === "youtube"
      ? await listGoogleImages(pipeline.workspaceId, pipeline._id)
      : [];
  const imageMeta = localImages.map((row) => ({
    role: row.role as LocalImageRole,
    data: "",
    contentType: row.contentType,
    width: row.width,
    height: row.height,
    byteSize: row.byteSize,
  }));
  const findings = reviewLaunch({
    campaignType: pipeline.campaignType,
    objective: pipeline.objective,
    adGroups: reviewGroups,
    headlines: copy?.headlines ?? [],
    descriptions: copy?.descriptions ?? [],
    keywordCount: launchable.length,
    reservedKeywordCount: 0,
    negativeCount: 0,
    sitelinkCount: approvalCounts.sitelinksApproved,
    calloutCount: approvalCounts.calloutsApproved,
    snippetCount: approvalCounts.snippetsApproved,
    unapprovedAssetCount: assets.filter((asset) => !asset.approved).length,
    locationCodes: [
      ...(pipeline.locationCode != null ? [pipeline.locationCode] : []),
      ...(pipeline.additionalLocationCodes ?? []),
    ],
    languageCodes: pipeline.languageCodes ?? [],
    budgetDailyMicros: pipeline.budgetDailyMicros,
    // The budget verdict needs the keyword bid data the keywords step supplies
    // and is already shown there; a relaunch changes no budget, so it is not
    // re-derived here rather than derived badly from a partial input.
    budgetVerdict: null,
    budgetBlockers: [],
    policyStatus: approvalCounts.policyStatus,
    connectionStatus: connection?.status ?? null,
    connectionCustomerId: connection?.customerId ?? null,
    merchantCenterId: pipeline.merchantCenterId ?? connection?.merchantCenterId ?? null,
    createdPaused: true,
    local:
      pipeline.campaignType === "local"
        ? {
            headlines: copy?.headlines ?? [],
            longHeadlines: copy?.longHeadlines ?? [],
            descriptions: copy?.descriptions ?? [],
            businessName: pipeline.businessName ?? null,
            images: imageMeta,
          }
        : null,
    youtube:
      pipeline.campaignType === "youtube"
        ? {
            headlines: copy?.headlines ?? [],
            longHeadlines: copy?.longHeadlines ?? [],
            descriptions: copy?.descriptions ?? [],
            businessName: pipeline.businessName ?? null,
            videoId: pipeline.youtubeVideoId ?? null,
            images: imageMeta,
          }
        : null,
  });

  const summary = summarizeReadiness(findings);

  return NextResponse.json({
    campaign: {
      id: campaign._id,
      googleCampaignId: campaign.googleCampaignId,
      campaignName: campaign.campaignName,
      localStatus: campaign.localStatus,
      statusConfirmedAt: campaign.statusConfirmedAt
        ? campaign.statusConfirmedAt.toISOString()
        : null,
      // The ids this build has already replaced. Rendered as history, so a
      // merchant can see the relaunch happened rather than inferring it.
      previousGoogleCampaignIds: campaign.previousGoogleCampaignIds ?? [],
      relaunchedAt: campaign.relaunchedAt ? campaign.relaunchedAt.toISOString() : null,
    },
    state: relaunchState({
      verifiedDeleted: campaign.localStatus === "removed",
      statusConfirmedAt: campaign.statusConfirmedAt
        ? campaign.statusConfirmedAt.toISOString()
        : null,
      awaitingWorker: false,
      replaced: false,
      lastErrorCode: pipeline.lastErrorCode ?? null,
    }),
    configuration: buildLaunchSummary({
      name: pipeline.name,
      campaignType: pipeline.campaignType,
      objective: pipeline.objective,
      budgetDailyMicros: pipeline.budgetDailyMicros,
      currencyCode: connection?.currencyCode ?? null,
      locationCode: pipeline.locationCode ?? null,
      additionalLocationCodes: pipeline.additionalLocationCodes ?? [],
      languageCodes: pipeline.languageCodes ?? [],
      adGroups: reviewGroups.map((group) => ({
        name: group.name,
        keywordCount: group.keywordCount,
      })),
      keywordCount: launchable.length,
      headlineCount: approvalCounts.headlineCount,
      descriptionCount: approvalCounts.descriptionCount,
      copySendable: approvalCounts.copySendable,
      approvedSitelinks: approvalCounts.sitelinksApproved,
      approvedCallouts: approvalCounts.calloutsApproved,
      approvedSnippets: approvalCounts.snippetsApproved,
      unapprovedAssets: assets.filter((asset) => !asset.approved).length,
      policyStatus: approvalCounts.policyStatus,
    }),
    approvals: buildApprovalSummary(approvalCounts),
    needsApproval: needsApproval(approvalCounts),
    landingPageUrl: pipeline.landingPageUrl ?? null,
    /** The ad, as it would be shown, from the copy approved right now. */
    preview: {
      headlines: (copy?.headlines ?? []).slice(0, 3),
      descriptions: (copy?.descriptions ?? []).slice(0, 2),
    },
    summary,
    findings,
    counts,
    lastErrorCode: pipeline.lastErrorCode ?? null,
    lastErrorMessage: pipeline.lastErrorMessage ?? null,
    googleValidated: false,
  });
}

/**
 * Relaunch: confirm the campaign is really gone, then enqueue the replacement.
 *
 * THE PRESENCE READ IS THE GATE AND IT IS LIVE. Stored status is what the
 * review renders; it is NOT what authorizes a relaunch, because a merchant can
 * have restored the campaign, or the status can be months old. `canRelaunch` is
 * true in exactly one case — Google was reached and said the campaign is gone —
 * and everything else refuses, including an unreadable account.
 *
 * The worker re-reads it too. Two reads rather than one because the two are
 * separated by a queue, and this one exists so a merchant gets an immediate,
 * specific answer instead of a job that refuses silently minutes later.
 */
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

  const campaign = await findCampaignForPipeline(workspaceId, pipelineId);
  if (!campaign) {
    return NextResponse.json(
      {
        error:
          "This build has no launched campaign, so there is nothing to relaunch. Launch it " +
          "instead — nothing was created.",
      },
      { status: 409 },
    );
  }

  const connection = await findGoogleConnection(workspaceId);
  if (!connection?.customerId) {
    return NextResponse.json(
      {
        error:
          "This workspace has no connected Google Ads account, so nothing can be created or " +
          "checked. Reconnect the account and try again.",
      },
      { status: 409 },
    );
  }

  const presence = await readCampaignPresence({
    workspaceId,
    customerId: connection.customerId,
    googleCampaignId: campaign.googleCampaignId,
  });

  // The read succeeded, so what it found is recorded — the same write the
  // reconcile route makes, for the same reason: a stale `enabled` is an
  // assertion nobody has verified, and this read verified it.
  if (presence.verified) {
    const status =
      presence.state === "missing"
        ? ("removed" as const)
        : toLocalStatus(presence.googleStatus ?? "UNKNOWN");
    if (status !== campaign.localStatus) {
      await setLocalStatus(workspaceId, campaign._id, status, new Date());
    }
  }

  if (!presence.verified) {
    return NextResponse.json(
      {
        error:
          `${presence.message} Nothing was created — a campaign that could not be read has ` +
          "not been assumed to be gone.",
        code: "presence_unknown",
      },
      { status: 409 },
    );
  }

  if (!presence.canRelaunch) {
    return NextResponse.json(
      {
        error:
          `${presence.message} Nothing was created — relaunching would leave two campaigns ` +
          "spending the same budget.",
        code: "still_live",
      },
      { status: 409 },
    );
  }

  if (!isQueueConfigured()) {
    return NextResponse.json({ error: new RedisNotConfiguredError().message }, { status: 503 });
  }

  // The campaign is gone at Google and we now know it. Recording that as a
  // status transition before the replacement is created keeps the change log
  // able to say what happened in order: removed, then created.
  await recordChange(workspaceId, {
    campaignId: campaign._id,
    pipelineId,
    kind: "campaign_removed",
    outcome: "applied",
    googleResourceId: campaign.googleCampaignId,
    actorUserId: userId,
    detail: {
      reconciled: true,
      note: "deleted outside this app; a relaunch was requested",
      googleState: presence.state,
    },
  });

  await appendAuditLog({
    workspaceId,
    userId,
    action: "campaign.launch_requested",
    outcome: "success",
    platform: "google",
    detail: {
      pipelineId,
      relaunch: true,
      replacingGoogleCampaignId: campaign.googleCampaignId,
    },
  });

  // ── the enqueue, and why it is wrapped ──────────────────────────────────
  //
  // `enqueueWorkspaceJob` validates before it reaches Redis: the payload scan,
  // the workspace id, and `assertKeySegment` on the job key. Those are guards
  // worth having and they THROW — which, unhandled in a route, is a bare 500
  // with no body. That is exactly what a merchant saw when the job key was
  // wrong: Confirm relaunch, 500, nothing said, three times.
  //
  // So the throw is caught and reported as what it is. NOTHING IS SWALLOWED:
  // the classified reason goes to the server log, the response says plainly
  // that no campaign was created, and the state is untouched — the recorded
  // campaign id, the structure and the stage are all still whatever they were.
  let enqueued;
  try {
    enqueued = await enqueueWorkspaceJob("campaign.launch", {
      workspaceId,
      // THE KEY CARRIES THE ID BEING REPLACED, so a double-clicked Confirm is one
      // job (same key → BullMQ refuses the second, and `JobRun`'s unique index
      // refuses it durably after the queue forgets) while a LATER relaunch, of a
      // different campaign, is legitimately a different job. Keying on the
      // pipeline alone would make the second relaunch collide with the first
      // one's spent `JobRun` row and silently do nothing.
      //
      // THE SEPARATOR IS `.`, NOT `:`, AND THAT IS NOT COSMETIC. `:` is the
      // delimiter every key in this project is built from — `jobId` joins
      // `jobType:workspaceId:jobKey` on it — so `assertKeySegment` REFUSES a
      // caller-supplied discriminator containing one, exactly so it cannot climb
      // into a sibling namespace. The first version of this key used `:` and
      // threw `KeyScopeError` on every single Confirm, which reached the browser
      // as a 500 with nothing said. The guard was right; the key was wrong.
      jobKey: `${pipelineId}.relaunch.${campaign.googleCampaignId}`,
      enqueuedAt: new Date().toISOString(),
      enqueuedByUserId: userId,
      pipelineId,
      workspaceWebsiteUrl: storeWebsiteUrl(workspace),
      relaunchOfGoogleCampaignId: campaign.googleCampaignId,
    });
  } catch (err) {
    // The MESSAGE, never the object — the same rule every other error path in
    // this project holds, so a stack trace cannot carry a payload into a log.
    console.error(
      `[relaunch] could not queue the relaunch for pipeline ${pipelineId}:`,
      err instanceof Error ? err.message : "unknown error",
    );
    return NextResponse.json(
      {
        error:
          "This relaunch could not be queued, so nothing was created and nothing was " +
          "changed — this build still points at the campaign it did before. The reason was " +
          "recorded in the server log.",
        code: "enqueue_failed",
      },
      { status: 500 },
    );
  }

  if (!enqueued.enqueued && enqueued.reason !== "duplicate") {
    return NextResponse.json({ error: enqueued.message }, { status: 503 });
  }

  return NextResponse.json(
    {
      queued: true,
      duplicate: !enqueued.enqueued,
      /** What the client watches for: when the recorded id stops being this. */
      replacingGoogleCampaignId: campaign.googleCampaignId,
      message: enqueued.enqueued
        ? "Relaunch queued. A NEW campaign will be created PAUSED — nothing spends until you " +
          "resume it, and the deleted campaign is not restored."
        : "This relaunch is already in progress.",
    },
    { status: 202 },
  );
}

/** The counts, from the same rows the launch reads. */
function countApprovals(
  copy: { headlines?: string[]; descriptions?: string[]; policyStatus?: string } | null,
  assets: readonly { kind: string; approved: boolean }[],
): ApprovalCounts {
  const of = (kind: string) => assets.filter((asset) => asset.kind === kind);
  const approved = (kind: string) => of(kind).filter((asset) => asset.approved).length;

  return {
    headlineCount: copy?.headlines?.length ?? 0,
    descriptionCount: copy?.descriptions?.length ?? 0,
    copySendable: copy ? isSendable(copy as Parameters<typeof isSendable>[0]) : false,
    sitelinksApproved: approved("sitelink"),
    sitelinksTotal: of("sitelink").length,
    calloutsApproved: approved("callout"),
    calloutsTotal: of("callout").length,
    snippetsApproved: approved("structured_snippet"),
    snippetsTotal: of("structured_snippet").length,
    // NARROWED, NEVER CAST. The stored value is typed as a plain string by
    // Mongoose's inference, and an unrecognised one becomes `unknown` — which
    // blocks nothing — rather than being asserted into the union.
    policyStatus: (POLICY_STATUS_VALUES as readonly string[]).includes(copy?.policyStatus ?? "")
      ? (copy!.policyStatus as PolicyStatus)
      : "unknown",
  };
}
