import { searchGoogleAds, mutateGoogleAds, resourceId, type GoogleAdsFailure } from "./api";
import { describeRefusalLocations, resolveRefusalIssues, type RefusalIssue } from "./refusal-location";
import {
  buildLaunchPlan,
  asValidateOnly,
  isSendablePlan,
  defaultCampaignName,
  defaultBudgetName,
  defaultAdGroupName,
  relaunchCampaignName,
  relaunchBudgetName,
  type LaunchPlan,
  type PlanProblem,
} from "./campaign-plan";
import { prepareKeywords } from "../keywords/match-types";
import { groupKeywordsForLaunch } from "../keywords/ad-group-plan";
import {
  findPipeline,
  markPipelineLaunchFailed,
  recordPipelineError,
  advanceStage,
  clearPipelineError,
} from "../db/repo/pipelines";
import { listLaunchableKeywords, findAdCopy } from "../db/repo/campaign-build";
import { listAdGroupCopy } from "../db/repo/ad-group-copy";
import {
  listAdGroupPlan,
  listNegatives,
  listApprovedAdAssets,
} from "../db/repo/campaign-structure";
import { normalizePartition } from "./listing-groups";
import { selectAdGroupAd } from "./ad-group-ads";
import type { Asset } from "../copy/ad-assets";
import {
  findCampaignForPipeline,
  findCampaignByGoogleId,
  recordLaunch,
  recordRelaunch,
  recordChange,
} from "../db/repo/campaigns";
import { readCampaignPresence } from "./reconcile";
import { readStoreLocationState, storeLocationProblem } from "./store-locations";
import { listGoogleImages } from "../db/repo/google-images";
import { readCreativeAsset } from "../creative/asset-storage";
import type { LocalImage, LocalImageRole } from "./local-campaign";
import { findGoogleConnection } from "../db/repo/connections";
import { assertPublicHttpUrl } from "../security/url";
import type { CampaignAttrs } from "../db/models";

// ─────────────────────────────────────────────────────────────────────────────
// THE LAUNCH. The one place a campaign is created on a merchant's account.
//
// ── THE DOUBLE-SPEND PROBLEM, WHICH IS THE HARD PART ──
//
// The mutate batch is atomic, so a FAILED launch leaves nothing behind and a
// retry starts clean (see campaign-plan.ts). One failure mode survives that:
// **the batch succeeds at Google and our own write fails.** A crash, a database
// blip, a worker killed between the two. Then Google has a live campaign we
// have no record of, and a naive retry creates a SECOND one — two campaigns,
// one merchant, both spending, and our UI showing one.
//
// So every launch begins with a RECONCILE, in two layers:
//
//   1. OUR OWN RECORD. `findCampaignForPipeline` — if we already recorded a
//      launch, this is a duplicate request and it is refused, not repeated.
//   2. GOOGLE'S RECORD. A GAQL read for a campaign with this pipeline's
//      DETERMINISTIC name. If Google has one and we do not, the previous
//      attempt succeeded and only our write failed — so we ADOPT it (record
//      what exists) instead of creating another.
//
// Layer 2 is why `defaultCampaignName` embeds the pipeline id and is not
// timestamped. A timestamped name would make every attempt unfindable and turn
// the atomic batch's one weakness into a guaranteed double-spend.
//
// ── VALIDATE FIRST, WITH GOOGLE ──
//
// The same plan body is sent with `validateOnly: true` before the real mutate.
// That is not our guess about what Google accepts — it is Google's answer, and
// it creates nothing and spends nothing. A launch that would fail on an asset
// or a criterion fails here, before anything exists, which is what makes the
// atomicity claim above worth having.
//
// ── WHAT NEVER HAPPENS HERE ──
//
// No credential is resolved, held, logged or returned: every call goes through
// `lib/google-ads/api.ts`, which goes through the credential boundary. No
// provider payload survives — failures arrive pre-classified. And the campaign
// is created PAUSED, so a merchant's money never starts moving as a side
// effect of a build.
// ─────────────────────────────────────────────────────────────────────────────

export type LaunchRefusal =
  | { code: "pipeline_missing"; message: string }
  | { code: "already_launched"; message: string; campaign: CampaignAttrs }
  | { code: "no_connection"; message: string }
  | { code: "no_account"; message: string }
  | { code: "no_copy"; message: string }
  /**
   * A group-based campaign has an ad group with no usable copy of its own.
   *
   * Never falls back to the campaign's copy: on a campaign where every other
   * group has its own ad, quietly sending a shared one for the group nobody
   * finished is the failure per-group copy exists to remove, and it is
   * invisible — the launch succeeds and the merchant finds out from the
   * account.
   */
  | { code: "group_copy_missing"; message: string; groups: string[] }
  | { code: "plan_invalid"; message: string; problems: PlanProblem[] }
  | { code: "bad_final_url"; message: string }
  /** Local store visits: the Google Ads account has no store locations. */
  | { code: "no_store_locations"; message: string }
  /** Local store visits: the location read failed. Concludes nothing. */
  | { code: "store_locations_unknown"; message: string }
  /** Local store visits: a stored image could not be read back. */
  | { code: "images_unreadable"; message: string }
  /** A relaunch was asked for on a build that has never launched. */
  | { code: "not_launched"; message: string }
  /** Google says the campaign is still there. Relaunching would double-spend. */
  | { code: "still_live"; message: string }
  /** Google could not be asked. See `reconcile.ts` — unknown concludes nothing. */
  | { code: "presence_unknown"; message: string }
  /** Another relaunch recorded a replacement while this one was in flight. */
  | { code: "superseded"; message: string }
  | { code: "platform"; message: string; failure: GoogleAdsFailure; where?: string[]; issues?: RefusalIssue[] };

export type LaunchOutcome =
  | { ok: true; campaign: CampaignAttrs; adopted: boolean; relaunched?: boolean }
  | { ok: false; refusal: LaunchRefusal };

export interface LaunchRequest {
  workspaceId: string;
  pipelineId: string;
  /** Null for a queued/cron launch. Recorded on the change log. */
  actorUserId: string | null;
  /** The Workspace's own site, used when the pipeline names no landing page. */
  workspaceWebsiteUrl: string;
  /**
   * Which relaunch this is — 1 for the first replacement, absent for a launch.
   *
   * It only changes the NAMES the plan is built under (see
   * `relaunchCampaignName`). Everything else a relaunch sends is assembled from
   * current stored state by the same code a first launch uses, which is the
   * property that makes "the relaunch sends what is approved NOW" true by
   * construction rather than by remembering to re-read.
   */
  relaunchAttempt?: number;
}

/**
 * Assemble the plan for a pipeline: everything needed to build the mutate body.
 *
 * SEPARATE FROM SENDING IT, so the pre-launch check the merchant sees and the
 * launch itself are provably the same plan. A check that built its own view of
 * the campaign would be a second implementation free to disagree.
 */
export async function assembleLaunchPlan(
  request: LaunchRequest,
): Promise<{ ok: true; plan: LaunchPlan; customerId: string } | { ok: false; refusal: LaunchRefusal }> {
  const pipeline = await findPipeline(request.workspaceId, request.pipelineId);
  if (!pipeline) {
    return {
      ok: false,
      refusal: { code: "pipeline_missing", message: "This campaign build no longer exists." },
    };
  }

  const connection = await findGoogleConnection(request.workspaceId);
  if (!connection || !connection.refreshTokenEnc) {
    return {
      ok: false,
      refusal: {
        code: "no_connection",
        message:
          "This workspace has no usable Google Ads connection. Connect or reconnect the " +
          "account, then launch again. Nothing was created.",
      },
    };
  }
  if (!connection.customerId) {
    return {
      ok: false,
      refusal: {
        code: "no_account",
        message:
          "No Google Ads account has been chosen for this workspace yet. Pick one in " +
          "workspace settings, then launch again.",
      },
    };
  }

  // ── WHICH COPY MODEL THIS CAMPAIGN USES, DERIVED FROM ITS OWN DATA ───────
  //
  // A campaign with per-ad-group copy rows is GROUP-BASED: every ad group
  // carries its own ad and the campaign-level `AdCopy` is not consulted. A
  // campaign with none is LEGACY and behaves exactly as it always has — one
  // RSA, repeated across its ad groups.
  //
  // Derived rather than flagged, so no migration invents a mode for a campaign
  // nobody has touched, and so the first per-group generation is what switches
  // a build over. The two are never mixed: once one group has its own copy,
  // EVERY launch-ready group needs one, because a half-migrated campaign that
  // silently posts the shared ad for the unfinished groups is the exact
  // outcome this refuses.
  const [copy, groupCopyRows] = await Promise.all([
    findAdCopy(request.workspaceId, request.pipelineId),
    listAdGroupCopy(request.workspaceId, request.pipelineId),
  ]);
  // Per-ad-group copy is a Search concept; an App campaign uses its one copy.
  const groupBased = pipeline.campaignType === "rsa" && groupCopyRows.length > 0;
  const copyByGroupId = new Map(groupCopyRows.map((row) => [String(row.adGroupId), row]));

  if (!groupBased && !copy) {
    return {
      ok: false,
      refusal: {
        code: "no_copy",
        message: "This campaign has no ad copy yet, so there is nothing to launch.",
      },
    };
  }

  // THE FINAL URL IS RE-VALIDATED HERE, not trusted from the database. §3.7
  // says "before every fetch and before every persist" — and sending a URL to
  // Google as a Final URL is neither, which is exactly why it needs saying: it
  // is a third use, and an internal address reaching a merchant's live ad is
  // its own problem.
  const rawFinalUrl = pipeline.landingPageUrl ?? request.workspaceWebsiteUrl;
  let finalUrl: string;
  try {
    finalUrl = (await assertPublicHttpUrl(rawFinalUrl)).url;
  } catch {
    return {
      ok: false,
      refusal: {
        code: "bad_final_url",
        message:
          "This campaign's landing page is not a public https address, so it was not " +
          "launched. Nothing was created.",
      },
    };
  }

  // ONLY LAUNCHABLE ROWS. `listLaunchableKeywords` applies `launchableScope`,
  // which is `enabled: true` AND `isSeed: { $ne: true }` — the second clause
  // being the guard that stops a research seed founding an ad group nobody
  // asked for, which is what happened in the reference.
  const stored = await listLaunchableKeywords(request.workspaceId, request.pipelineId);
  // Re-prepared rather than trusted: the rows were normalized when written, and
  // a launch is the last chance to catch one that predates a rule change.
  const prepared = prepareKeywords(
    stored.map((row) => ({ text: row.text, matchType: row.matchType })),
  );
  // `prepareKeywords` returns rows in input order and drops none silently, so
  // the group each accepted keyword belongs to is looked up by its ORIGINAL
  // text rather than by position — a dropped duplicate would shift every index
  // after it and reassign keywords to the wrong ad groups.
  const groupByText = new Map(
    stored.map((row) => [row.text, row.adGroupName?.trim() || null] as const),
  );

  const [storedGroups, storedNegatives, storedAssets] = await Promise.all([
    listAdGroupPlan(request.workspaceId, request.pipelineId),
    listNegatives(request.workspaceId, request.pipelineId),
    // APPROVED ONLY. A generated extension is not attached because it exists —
    // see `lib/db/models/AdAsset.ts`.
    listApprovedAdAssets(request.workspaceId, request.pipelineId),
  ]);

  // The grouping is resolved through the SHARED rule rather than read straight
  // off the rows, so the structure a launch builds is the structure the review
  // screen promised. `groupKeywordsForLaunch` is the one implementation.
  const grouped = groupKeywordsForLaunch(
    prepared.accepted.map((keyword) => ({
      text: keyword.text,
      adGroupName: groupByText.get(keyword.original) ?? null,
      matchType: keyword.matchType,
      original: keyword.original,
    })),
  );

  const groupSettings = new Map(storedGroups.map((group) => [group.name, group]));
  const adGroupNames =
    pipeline.campaignType === "rsa"
      ? grouped.map(([name]) => name)
      : pipeline.campaignType === "app"
        ? // ONE ad group: Google allows one app ad per ad group, and AutoAds AI
          // writes one app ad per campaign.
          [defaultAdGroupName(pipeline._id)]
        : pipeline.campaignType === "local" || pipeline.campaignType === "youtube"
          ? // Performance Max has NO ad groups (one asset group instead); a
            // YouTube campaign's one ad group is built with its ad.
            []
          : // Shopping and Performance Max have no keywords, so the planned groups
        // ARE the structure. A pipeline with none gets one default group rather
        // than a campaign with nothing in it, which Google accepts and which
        // then never serves.
        (storedGroups.length > 0
          ? storedGroups.map((group) => group.name)
          : [defaultAdGroupName(pipeline._id)]);

  /** Ad groups a group-based campaign cannot launch because they have no ad. */
  const withoutOwnCopy: string[] = [];

  const adGroups = adGroupNames.map((name) => {
    const settings = groupSettings.get(name);
    const members = grouped.find(([groupName]) => groupName === name)?.[1] ?? [];

    // ── EACH AD GROUP GETS ITS OWN AD ───────────────────────────────────────
    //
    // `PipelineAdGroup._id → AdGroupCopy → this group's lines`. The id is the
    // join, never the name: a rename keeps the copy, and two groups cannot
    // collide through a string.
    //
    // A bucket with no `PipelineAdGroup` row at all (the keyword planner's
    // fallback group on a plan that was never saved) has no id, so it has no
    // copy either — and on a group-based campaign that is `missing`, which is
    // correct: it would otherwise launch an ad group with no ad.
    const ad = selectAdGroupAd({
      campaignType: pipeline.campaignType,
      groupBased,
      own: settings ? copyByGroupId.get(String(settings._id)) : null,
      campaignCopy: copy,
    });
    if (ad.missing) withoutOwnCopy.push(name);

    return {
      name,
      finalUrl: settings?.finalUrl ?? null,
      keywords: members.map((member) => ({
        text: member.text,
        matchType: member.matchType,
        original: member.original,
        adGroupName: name,
      })),
      headlines: ad.headlines,
      descriptions: ad.descriptions,
      listingPartition:
        pipeline.campaignType === "shopping"
          ? normalizePartition({
              dimension: settings?.listingDimension ?? "all_products",
              rules: settings?.listingValue
                ? [{ value: settings.listingValue, action: "include", bidMicros: null }]
                : [],
              otherAction: "include",
              // The bid per click the merchant gave this ad group. Google needs a bid on
              // the product listing group (a flat tree's root IS the biddable unit), so it
              // is sent there too; absent stays absent, never a made-up amount.
              otherBidMicros: settings?.cpcBidMicros ?? null,
            })
          : null,
      cpcBidMicros: settings?.cpcBidMicros ?? null,
    };
  });

  // REFUSED BEFORE THE PLAN IS BUILT, so nothing is validated, sent or created.
  // Named groups rather than a count: "two ad groups have no ad" sends a
  // merchant hunting, and the whole point of this refusal is that they can fix
  // it in one pass.
  if (withoutOwnCopy.length > 0) {
    return {
      ok: false,
      refusal: {
        code: "group_copy_missing",
        message:
          `${withoutOwnCopy.length} ad group${withoutOwnCopy.length === 1 ? "" : "s"} in this ` +
          `campaign ${withoutOwnCopy.length === 1 ? "has" : "have"} no ad copy of their own: ` +
          `${withoutOwnCopy.map((name) => `"${name}"`).join(", ")}. This campaign's other ad ` +
          "groups each have their own ad, so nothing was launched — an ad group with no ad " +
          "cannot serve, and AutoAds AI will not quietly send another group's copy in its place. " +
          "Write copy for each one, then launch.",
        groups: withoutOwnCopy,
      },
    };
  }

  // ── LOCAL STORE VISITS: the stores, then the images ─────────────────────
  //
  // Locations first, because a campaign with nowhere to send people is the one
  // thing no amount of copy fixes, and the read is one row. Images are read
  // back from storage as bytes and sent inline as base64 — the plan never
  // stores them and no row ever holds them.
  let local: Parameters<typeof buildLaunchPlan>[0]["local"] = null;
  let youtube: Parameters<typeof buildLaunchPlan>[0]["youtube"] = null;
  if (pipeline.campaignType === "local" || pipeline.campaignType === "youtube") {
    const locationState =
      pipeline.campaignType === "local"
        ? await readStoreLocationState({
            workspaceId: request.workspaceId,
            customerId: connection.customerId,
          })
        : "found";
    const locationProblem = storeLocationProblem(locationState);
    if (locationProblem) {
      return {
        ok: false,
        refusal: {
          code: locationState === "none" ? "no_store_locations" : "store_locations_unknown",
          message: locationProblem,
        },
      };
    }

    const imageRows = await listGoogleImages(request.workspaceId, request.pipelineId);
    const images: LocalImage[] = [];
    try {
      for (const row of imageRows) {
        const bytes = await readCreativeAsset(row.storageKey);
        images.push({
          role: row.role as LocalImageRole,
          data: Buffer.from(bytes).toString("base64"),
          contentType: row.contentType,
          width: row.width,
          height: row.height,
          byteSize: row.byteSize,
        });
      }
    } catch {
      return {
        ok: false,
        refusal: {
          code: "images_unreadable",
          message:
            "One of this campaign's images could not be read back from storage, so nothing was " +
            "sent. Try again; if it keeps failing, remove and re-add the image. Nothing was created.",
        },
      };
    }

    if (pipeline.campaignType === "local") {
      local = {
        headlines: copy?.headlines ?? [],
        longHeadlines: copy?.longHeadlines ?? [],
        descriptions: copy?.descriptions ?? [],
        businessName: pipeline.businessName ?? null,
        images,
      };
    } else {
      youtube = {
        headlines: copy?.headlines ?? [],
        longHeadlines: copy?.longHeadlines ?? [],
        descriptions: copy?.descriptions ?? [],
        businessName: pipeline.businessName ?? null,
        videoId: pipeline.youtubeVideoId ?? null,
        images,
      };
    }
  }

  const plan = buildLaunchPlan({
    customerId: connection.customerId,
    pipelineId: pipeline._id,
    campaignType: pipeline.campaignType,
    objective: pipeline.objective,
    campaignName:
      request.relaunchAttempt && request.relaunchAttempt > 0
        ? relaunchCampaignName(pipeline._id, pipeline.name, request.relaunchAttempt)
        : defaultCampaignName(pipeline._id, pipeline.name),
    budgetName:
      request.relaunchAttempt && request.relaunchAttempt > 0
        ? relaunchBudgetName(pipeline._id, request.relaunchAttempt)
        : defaultBudgetName(pipeline._id),
    budgetDailyMicros: pipeline.budgetDailyMicros,
    locationCode: pipeline.locationCode,
    additionalLocationCodes: pipeline.additionalLocationCodes ?? [],
    languageCodes: pipeline.languageCodes ?? [],
    adGroups,
    negatives: storedNegatives.map((negative) => ({
      text: negative.text,
      matchType: negative.matchType,
      adGroupName:
        negative.level === "ad_group"
          ? (storedGroups.find((group) => group._id === negative.adGroupId)?.name ?? null)
          : null,
    })),
    assets: storedAssets.map(toPlanAsset).filter((asset): asset is Asset => asset !== null),
    finalUrl,
    merchantCenterId: pipeline.merchantCenterId ?? connection.merchantCenterId ?? null,
    feedLabel: pipeline.feedLabel ?? null,
    startDate: pipeline.startDate ?? null,
    endDate: pipeline.endDate ?? null,
    targetSearchNetwork: pipeline.targetSearchNetwork !== false,
    bidCapMicros: pipeline.bidCapMicros ?? null,
    appStore: pipeline.appStore ?? null,
    appId: pipeline.appId ?? null,
    local,
    youtube,
  });

  return { ok: true, plan, customerId: connection.customerId };
}

/**
 * Ask Google whether this plan would be accepted. Creates nothing.
 *
 * The pre-launch check. Returns our own plan problems AND Google's verdict, so
 * a merchant sees everything wrong at once rather than fixing our complaints
 * and then discovering Google's.
 */
export async function checkLaunch(request: LaunchRequest): Promise<
  | { ok: true; plan: LaunchPlan }
  | { ok: false; refusal: LaunchRefusal }
> {
  const assembled = await assembleLaunchPlan(request);
  if (!assembled.ok) return assembled;

  if (!isSendablePlan(assembled.plan)) {
    return {
      ok: false,
      refusal: {
        code: "plan_invalid",
        message: "This campaign is not ready to launch.",
        problems: assembled.plan.problems,
      },
    };
  }

  const validated = await mutateGoogleAds(
    { workspaceId: request.workspaceId },
    {
      customerId: assembled.customerId,
      body: asValidateOnly(assembled.plan.body),
    },
  );

  if (!validated.ok) {
    return {
      ok: false,
      refusal: {
        code: "platform",
        message: validated.message,
        failure: validated,
        // WHERE in this campaign Google objected, named from our own plan.
        where: describeRefusalLocations(validated.classified.refusalLocations, assembled.plan.body.mutateOperations),
        // The same locations as data, which the suggested-fix panel acts on.
        issues: resolveRefusalIssues(validated.classified.refusalLocations, assembled.plan.body.mutateOperations),
      },
    };
  }

  return { ok: true, plan: assembled.plan };
}

/**
 * Launch. Reconcile → validate → mutate → record.
 *
 * Every exit path either records a campaign or records why it did not, and the
 * change log carries both — `outcome: "failed"` exists so a failed attempt is
 * distinguishable from one never made.
 */
export async function launchCampaign(request: LaunchRequest): Promise<LaunchOutcome> {
  // ── reconcile, layer 1: our own record ──────────────────────────────────
  const existing = await findCampaignForPipeline(request.workspaceId, request.pipelineId);
  if (existing) {
    return {
      ok: false,
      refusal: {
        code: "already_launched",
        message:
          "This campaign has already been launched. Launching again would create a " +
          "second campaign spending the same budget.",
        campaign: existing,
      },
    };
  }

  const assembled = await assembleLaunchPlan(request);
  if (!assembled.ok) return { ok: false, refusal: assembled.refusal };

  const { plan, customerId } = assembled;

  if (!isSendablePlan(plan)) {
    await markPipelineLaunchFailed(request.workspaceId, request.pipelineId, "plan_invalid");
    return {
      ok: false,
      refusal: {
        code: "plan_invalid",
        message: "This campaign is not ready to launch.",
        problems: plan.problems,
      },
    };
  }

  // ── reconcile, layer 2: Google's record ─────────────────────────────────
  const adopted = await adoptExistingCampaign(request, plan, customerId);
  if (adopted) return adopted;

  return sendPlan(request, plan, customerId, null);
}

/**
 * RELAUNCH. Create a replacement for a campaign the merchant deleted at Google.
 *
 * ── A RELAUNCH IS A NEW CAMPAIGN, NEVER A RESUMED ONE ──
 *
 * Google treats REMOVED as terminal and read-only: a removed campaign cannot be
 * re-enabled, re-budgeted or revived by any call. So there is nothing to resume
 * and no "undelete" to attempt — the only honest action is to create a new
 * campaign and move this build's pointer onto it, which is what this does.
 *
 * ── THE PRESENCE CHECK IS THE WHOLE SAFETY ARGUMENT ──
 *
 * Relaunching a campaign that is actually still there creates a SECOND campaign
 * spending the same merchant's budget, and the merchant would see one of them.
 * So this re-reads Google immediately before creating anything and proceeds in
 * exactly one case — `canRelaunch`, which `reconcile.ts` sets only when Google
 * was successfully reached AND answered that the campaign is gone. An
 * unreadable account is `presence_unknown` and refuses: "a failed read is never
 * a finding", and here the finding would cost real money.
 *
 * It is re-read HERE rather than trusted from the request because the route's
 * check and this one are separated by a queue — a campaign can be restored, or
 * a stale button pressed, in between.
 *
 * ── THE PAYLOAD IS TODAY'S APPROVED STATE, NOT THE ONE THAT LAUNCHED ──
 *
 * `assembleLaunchPlan` is the same function a first launch uses, and it reads
 * the keywords, the ad copy and the APPROVED assets as they stand now. Nothing
 * is replayed from the original launch: a sitelink approved since then is sent,
 * one whose approval was withdrawn is not, and neither is a decision this code
 * has to remember to make.
 */
export async function relaunchCampaign(request: LaunchRequest): Promise<LaunchOutcome> {
  const existing = await findCampaignForPipeline(request.workspaceId, request.pipelineId);
  if (!existing) {
    return {
      ok: false,
      refusal: {
        code: "not_launched",
        message:
          "This build has no launched campaign to replace. Launch it instead — nothing was " +
          "created.",
      },
    };
  }

  // The attempt number comes from what this row has already replaced, so a
  // retried relaunch asks for the SAME name and adopts rather than duplicates.
  const attempt = (existing.previousGoogleCampaignIds?.length ?? 0) + 1;

  const assembled = await assembleLaunchPlan({ ...request, relaunchAttempt: attempt });
  if (!assembled.ok) return { ok: false, refusal: assembled.refusal };

  const { plan, customerId } = assembled;

  if (!isSendablePlan(plan)) {
    await recordPipelineError(request.workspaceId, request.pipelineId, "plan_invalid");
    return {
      ok: false,
      refusal: {
        code: "plan_invalid",
        message: "This campaign is not ready to relaunch.",
        problems: plan.problems,
      },
    };
  }

  // ── is the campaign really gone? ────────────────────────────────────────
  const presence = await readCampaignPresence({
    workspaceId: request.workspaceId,
    customerId,
    googleCampaignId: existing.googleCampaignId,
  });

  if (!presence.verified) {
    return {
      ok: false,
      refusal: {
        code: "presence_unknown",
        message:
          `${presence.message} Nothing was created — a campaign that could not be read has ` +
          "not been assumed to be gone, because relaunching one that is still running would " +
          "spend this budget twice.",
      },
    };
  }

  if (!presence.canRelaunch) {
    return {
      ok: false,
      refusal: {
        code: "still_live",
        message:
          `${presence.message} Nothing was created — relaunching would leave two campaigns ` +
          "spending the same budget.",
      },
    };
  }

  // ── reconcile by name, then send ────────────────────────────────────────
  //
  // The same layer-2 read a first launch does, against the RELAUNCH name: if a
  // previous attempt created the replacement and our write failed, this adopts
  // it instead of creating a third campaign.
  const adopted = await adoptExistingCampaign(request, plan, customerId, existing);
  if (adopted) return adopted;

  return sendPlan(request, plan, customerId, existing);
}

/**
 * Validate with Google, send the batch, and record what came back.
 *
 * SHARED BY LAUNCH AND RELAUNCH, and that sharing is the point: the dry run,
 * the atomic mutate, the resource-name parsing and the "Google accepted it but
 * we cannot read the ids" path are identical for both, and a second copy would
 * be a second place for the one-campaign guarantee to drift.
 */
async function sendPlan(
  request: LaunchRequest,
  plan: LaunchPlan,
  customerId: string,
  /** The campaign row being replaced, for a relaunch. Null for a launch. */
  replacing: CampaignAttrs | null,
): Promise<LaunchOutcome> {
  const validated = await mutateGoogleAds(
    { workspaceId: request.workspaceId },
    { customerId, body: asValidateOnly(plan.body) },
  );

  if (!validated.ok) {
    await failLaunch(request, plan, validated, replacing);
    return { ok: false, refusal: { code: "platform", message: validated.message, failure: validated } };
  }

  const sent = await mutateGoogleAds(
    { workspaceId: request.workspaceId },
    { customerId, body: plan.body },
  );

  if (!sent.ok) {
    await failLaunch(request, plan, sent, replacing);
    return { ok: false, refusal: { code: "platform", message: sent.message, failure: sent } };
  }

  // ── record what Google confirmed ────────────────────────────────────────
  //
  // The resource names come back IN OPERATION ORDER, which is the order
  // campaign-plan.ts built them: budget, campaign, [criterion], ad group,
  // keywords…, ad. Rather than index by position — which would break the
  // moment the plan gains an operation — each id is found by its resource TYPE
  // in the returned name.
  const names = sent.value.resourceNames;
  // Filtered by resource TYPE rather than indexed by position, because the
  // position of any one operation moves the moment the plan gains a criterion —
  // and it does, per language, per extra geo target and per negative. Within a
  // type the ORDER is preserved, which is what makes the Nth ad group the Nth
  // planned one. `/adGroupAds/` also contains `/adGroups/`, hence the exclusion.
  const ids = {
    budget: resourceId(names.find((n) => n.includes("/campaignBudgets/"))),
    campaign: resourceId(names.find((n) => n.includes("/campaigns/"))),
    adGroups: names
      .filter((n) => n.includes("/adGroups/") && !n.includes("/adGroupAds/"))
      .map((n) => resourceId(n))
      .filter((id): id is string => id !== null),
    ads: names
      .filter((n) => n.includes("/adGroupAds/"))
      .map((n) => resourceId(n))
      .filter((id): id is string => id !== null),
  };

  if (!ids.campaign || ids.adGroups.length === 0) {
    // Google accepted the batch but we cannot address what it made. The
    // campaign EXISTS and is PAUSED, so nothing is spending — and the reconcile
    // read will find it by name on the next attempt, which is exactly the case
    // layer 2 was built for. Reported honestly rather than as a failure that
    // implies nothing happened.
    await recordChange(request.workspaceId, {
      pipelineId: request.pipelineId,
      kind: "campaign_created",
      outcome: "failed",
      errorCode: "unreadable_mutate_response",
      detail: { returnedNames: names.length },
    });
    if (replacing) {
      await recordPipelineError(
        request.workspaceId,
        request.pipelineId,
        "unreadable_mutate_response",
      );
    } else {
      await markPipelineLaunchFailed(
        request.workspaceId,
        request.pipelineId,
        "unreadable_mutate_response",
      );
    }
    return {
      ok: false,
      refusal: {
        code: "platform",
        message:
          "Google accepted the campaign but returned identifiers this app could not read. " +
          "The campaign was created PAUSED, so nothing is spending. Try again — it will " +
          "be found and recorded rather than duplicated.",
        failure: {
          ok: false,
          code: "malformed_response",
          classified: { code: "unknown", message: "unreadable mutate response", requiresReconnect: false },
          message: "unreadable mutate response",
        },
      },
    };
  }

  return finishLaunch(
    request,
    plan,
    {
      googleCampaignId: ids.campaign,
      googleBudgetId: ids.budget,
      googleAdGroupIds: ids.adGroups,
      googleAdIds: ids.ads,
      adopted: false,
    },
    replacing,
  );
}

/**
 * Layer 2 of the reconcile: does Google already have this pipeline's campaign?
 *
 * ONLY REACHED WHEN WE HAVE NO RECORD, so a hit means a previous attempt
 * succeeded at Google and our write did not. Adopting it is the only correct
 * response: creating another would double-spend, and refusing would strand a
 * live campaign the merchant cannot see.
 *
 * A FAILED READ HERE DOES NOT BLOCK THE LAUNCH, and that is a deliberate,
 * uncomfortable trade. If the reconcile read fails we cannot know whether a
 * campaign exists — so proceeding risks a duplicate and refusing blocks every
 * launch during a Google outage. It proceeds, because the mutate is preceded by
 * a validate-only call that would also have to succeed, and because the far
 * likelier state by a wide margin is that there is nothing to find. Stated
 * rather than hidden.
 */
async function adoptExistingCampaign(
  request: LaunchRequest,
  plan: LaunchPlan,
  customerId: string,
  /** The row a relaunch is replacing, so an adopted relaunch moves it. */
  replacing: CampaignAttrs | null = null,
): Promise<LaunchOutcome | null> {
  const name = plan.summary.campaignName.replace(/'/g, "\\'");

  const found = await searchGoogleAds(
    { workspaceId: request.workspaceId },
    {
      customerId,
      // Ids and names only. `campaign.status` is deliberately NOT selected: it
      // is TRANSIENT (§3.5.2) and we do not store it, so reading it would be a
      // field with nowhere to go.
      query:
        "SELECT campaign.id, campaign.name, campaign.campaign_budget " +
        `FROM campaign WHERE campaign.name = '${name}' ` +
        "AND campaign.status != 'REMOVED' LIMIT 2",
    },
  );

  if (!found.ok) return null; // See the doc comment: a failed read does not block.
  if (found.value.results.length === 0) return null;

  const row = found.value.results[0] as {
    campaign?: { id?: unknown; campaignBudget?: unknown };
  };
  const googleCampaignId =
    typeof row.campaign?.id === "string"
      ? row.campaign.id
      : typeof row.campaign?.id === "number"
        ? String(row.campaign.id)
        : null;

  if (!googleCampaignId) return null;

  // Already adopted by a DIFFERENT pipeline of this workspace? Then the name
  // collided, which the deterministic naming should make impossible — refuse
  // rather than adopt somebody else's campaign into this pipeline.
  const claimed = await findCampaignByGoogleId(request.workspaceId, googleCampaignId);
  // A relaunch's own row cannot collide with itself: it still carries the OLD
  // id at this point, so a match here is genuinely somebody else's campaign.
  if (claimed && claimed._id !== replacing?._id) {
    return {
      ok: false,
      refusal: {
        code: "already_launched",
        message:
          "A campaign with this name is already recorded for another build in this " +
          "workspace. Nothing was created.",
        campaign: claimed,
      },
    };
  }

  // The ad group and ad are read so the adopted campaign is addressable.
  const children = await searchGoogleAds(
    { workspaceId: request.workspaceId },
    {
      customerId,
      query:
        "SELECT ad_group.id, ad_group_ad.ad.id FROM ad_group_ad " +
        `WHERE campaign.id = ${googleCampaignId} LIMIT 1`,
    },
  );

  if (!children.ok || children.value.results.length === 0) {
    // The campaign exists with no readable ad group. Recorded as a reconcile
    // that found something it could not complete, and NOT launched again — a
    // second campaign is the one outcome that must never happen here.
    await recordChange(request.workspaceId, {
      pipelineId: request.pipelineId,
      kind: "campaign_created",
      outcome: "failed",
      googleResourceId: googleCampaignId,
      errorCode: "adopt_incomplete",
    });
    return {
      ok: false,
      refusal: {
        code: "platform",
        message:
          "A campaign for this build already exists in the Google Ads account but its " +
          "structure could not be read, so nothing was changed and no second campaign " +
          "was created. Try again shortly.",
        failure: {
          ok: false,
          code: "malformed_response",
          classified: { code: "unknown", message: "adopt incomplete", requiresReconnect: false },
          message: "adopt incomplete",
        },
      },
    };
  }

  const child = children.value.results[0] as {
    adGroup?: { id?: unknown };
    adGroupAd?: { ad?: { id?: unknown } };
  };

  const adGroupId = stringifyId(child.adGroup?.id);
  const adId = stringifyId(child.adGroupAd?.ad?.id);
  if (!adGroupId || !adId) return null;

  await recordChange(request.workspaceId, {
    pipelineId: request.pipelineId,
    kind: "campaign_created",
    outcome: "applied",
    googleResourceId: googleCampaignId,
    actorUserId: request.actorUserId,
    detail: { reconciled: true, note: "adopted a campaign a previous attempt created" },
  });

  return finishLaunch(request, plan, {
    googleCampaignId,
    googleBudgetId: resourceId(
      typeof row.campaign?.campaignBudget === "string" ? row.campaign.campaignBudget : null,
    ),
    // An ADOPTED campaign records only the ad group the reconcile read could
    // see. That is honest rather than complete: the campaign was created by an
    // earlier attempt whose structure we never recorded, and inventing rows for
    // groups we have not read would put ids in the database that address
    // nothing. `reconcileCampaign` fills the rest in from a live read.
    googleAdGroupIds: [adGroupId],
    googleAdIds: [adId],
    adopted: true,
  }, replacing);
}

function stringifyId(value: unknown): string | null {
  if (typeof value === "string" && /^\d+$/.test(value)) return value;
  if (typeof value === "number" && Number.isInteger(value)) return String(value);
  return null;
}

/** Record the launch locally and advance the pipeline. Shared by both paths. */
async function finishLaunch(
  request: LaunchRequest,
  plan: LaunchPlan,
  ids: {
    googleCampaignId: string;
    googleBudgetId: string | null;
    googleAdGroupIds: string[];
    googleAdIds: string[];
    adopted: boolean;
  },
  /**
   * The campaign row this is REPLACING, for a relaunch. Null for a launch.
   *
   * The two paths differ in exactly one write and share everything else: the
   * plan, the validate, the mutate, the change log and the stage. Branching
   * here rather than duplicating the function is what keeps "a relaunch is a
   * launch that moves a row instead of inserting one" true in the code as well
   * as in the description.
   */
  replacing: CampaignAttrs | null = null,
): Promise<LaunchOutcome> {
  // The Google ids come back IN OPERATION ORDER, so the Nth ad group id belongs
  // to the Nth planned ad group and the Nth ad to the Nth group's ad. That
  // pairing is the ONE place this file relies on ordering, and it holds because
  // `buildLaunchPlan` emits each ad group immediately followed by its own
  // criteria and its own ad — never interleaved. A group whose id did not come
  // back is recorded with what we do have rather than skipped, because a group
  // that exists at Google and not here is invisible to every later reconcile.
  const recordInput = {
    pipelineId: request.pipelineId,
    campaignType: plan.summary.campaignType,
    googleCampaignId: ids.googleCampaignId,
    googleBudgetId: ids.googleBudgetId,
    campaignName: plan.summary.campaignName,
    budgetDailyMicros: plan.summary.budgetDailyMicros,
    biddingStrategy: plan.summary.biddingStrategy,
    locationCode: plan.summary.locationCodes[0] ?? null,
    adGroups: plan.summary.adGroups.map((group, index) => ({
      googleAdGroupId: ids.googleAdGroupIds[index] ?? ids.googleAdGroupIds[0]!,
      name: group.name,
      finalUrl: null,
      keywordCount: group.keywordCount,
      ad: ids.googleAdIds[index]
        ? {
            googleAdId: ids.googleAdIds[index]!,
            headlineCount: group.headlineCount,
            descriptionCount: group.descriptionCount,
          }
        : null,
    })),
  };

  let recorded: { campaign: CampaignAttrs };
  if (replacing) {
    const moved = await recordRelaunch(request.workspaceId, replacing._id, {
      ...recordInput,
      expectedGoogleCampaignId: replacing.googleCampaignId,
    });
    if (!moved.ok) {
      // The campaign EXISTS at Google — it was just created — and another
      // relaunch has already recorded a replacement on this row. Saying nothing
      // happened would be false, so this names the new campaign and says it is
      // not the one this build now points at.
      await recordChange(request.workspaceId, {
        campaignId: replacing._id,
        pipelineId: request.pipelineId,
        kind: "campaign_created",
        outcome: "applied",
        googleResourceId: ids.googleCampaignId,
        actorUserId: request.actorUserId,
        detail: {
          superseded: true,
          note: "a concurrent relaunch had already recorded a replacement",
        },
      });
      return {
        ok: false,
        refusal: {
          code: "superseded",
          message:
            "Another relaunch for this build finished first, so this one was not recorded. " +
            "A campaign was created on the account and it is PAUSED, so nothing is spending — " +
            "check the Google Ads account and remove whichever of the two you do not want.",
        },
      };
    }
    recorded = { campaign: moved.campaign };
  } else {
    recorded = await recordLaunch(request.workspaceId, recordInput);
  }

  await recordChange(request.workspaceId, {
    campaignId: recorded.campaign._id,
    pipelineId: request.pipelineId,
    kind: "campaign_created",
    outcome: "applied",
    googleResourceId: ids.googleCampaignId,
    actorUserId: request.actorUserId,
    detail: {
      adopted: ids.adopted,
      campaignType: plan.summary.campaignType,
      biddingStrategy: plan.summary.biddingStrategy,
      budgetDailyMicros: plan.summary.budgetDailyMicros,
      locationCodes: plan.summary.locationCodes,
      languageCodes: plan.summary.languageCodes,
      adGroupCount: plan.summary.adGroups.length,
      keywordCount: plan.summary.keywordCount,
      negativeCount: plan.summary.negativeCount,
      assetCount: plan.summary.assetCount,
      operationCount: plan.summary.operationCount,
      createdPaused: true,
      ...(replacing
        ? { relaunch: true, replacedGoogleCampaignId: replacing.googleCampaignId }
        : {}),
    },
  });

  await advanceStage(request.workspaceId, request.pipelineId, "launched");
  // A launch that SUCCEEDED leaves no earlier failure behind: without this, a
  // build that failed once and then launched kept the old code, and any screen
  // reading it could still show a failure for a campaign that exists.
  await clearPipelineError(request.workspaceId, request.pipelineId);

  return {
    ok: true,
    campaign: recorded.campaign,
    adopted: ids.adopted,
    relaunched: Boolean(replacing),
  };
}

async function failLaunch(
  request: LaunchRequest,
  plan: LaunchPlan,
  failure: GoogleAdsFailure,
  /** Set when this was a relaunch, so the stage is not dragged backwards. */
  replacing: CampaignAttrs | null = null,
): Promise<void> {
  // WHY, for the page: our own sentence plus WHERE Google found it, named from our plan.
  // Never Google's payload. Without this the page could only show the bare code ("unknown").
  const where = describeRefusalLocations(failure.classified.refusalLocations, plan.body.mutateOperations);
  const reason = [failure.classified.message, where.length > 0 ? `Where: ${where.join("; ")}.` : ""]
    .filter(Boolean)
    .join(" ");
  await recordChange(request.workspaceId, {
    campaignId: replacing?._id ?? null,
    pipelineId: request.pipelineId,
    kind: "campaign_created",
    outcome: "failed",
    // The CLASSIFIED code, never the provider's text.
    errorCode: failure.classified.code,
    detail: {
      stage: "mutate",
      budgetDailyMicros: plan.summary.budgetDailyMicros,
      ...(replacing ? { relaunch: true } : {}),
    },
  });
  // A FAILED RELAUNCH CHANGES NOTHING WE ALREADY RECORDED. The campaign row
  // keeps the id it had, the stage keeps saying `launched`, and only the error
  // code moves — so the merchant can try again from exactly where they were.
  if (replacing) {
    await recordPipelineError(request.workspaceId, request.pipelineId, failure.classified.code, reason);
    return;
  }
  await markPipelineLaunchFailed(request.workspaceId, request.pipelineId, failure.classified.code, reason);
}


/**
 * A stored `AdAsset` row as the plan's asset union, or null when the row cannot
 * make a valid asset.
 *
 * NULL RATHER THAN A PARTIAL ASSET. A sitelink with no destination, a callout
 * with no text or a snippet with too few values is a row that would be rejected
 * by Google for the WHOLE batch, and filling the gap with a placeholder would
 * put text in front of a searcher that nobody wrote. Dropping it is visible in
 * the plan summary's asset count, which the review screen shows.
 */
function toPlanAsset(row: {
  kind: string;
  linkText?: string | null;
  description1?: string | null;
  description2?: string | null;
  finalUrl?: string | null;
  calloutText?: string | null;
  snippetHeader?: string | null;
  snippetValues?: string[] | null;
}): Asset | null {
  if (row.kind === "sitelink") {
    if (!row.linkText?.trim() || !row.finalUrl?.trim()) return null;
    return {
      kind: "sitelink",
      linkText: row.linkText.trim(),
      description1: row.description1?.trim() || null,
      description2: row.description2?.trim() || null,
      finalUrl: row.finalUrl.trim(),
    };
  }
  if (row.kind === "callout") {
    if (!row.calloutText?.trim()) return null;
    return { kind: "callout", calloutText: row.calloutText.trim() };
  }
  if (row.kind === "structured_snippet") {
    const values = (row.snippetValues ?? []).map((v) => v.trim()).filter(Boolean);
    if (!row.snippetHeader?.trim() || values.length === 0) return null;
    return {
      kind: "structured_snippet",
      snippetHeader: row.snippetHeader.trim(),
      snippetValues: values,
    };
  }
  return null;
}
