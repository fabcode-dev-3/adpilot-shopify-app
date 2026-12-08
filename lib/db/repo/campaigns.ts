import { connectMongo } from "../mongo";
import {
  Campaign,
  CampaignAdGroup,
  CampaignAd,
  CampaignChangeLog,
  type CampaignAttrs,
  type CampaignAdGroupAttrs,
  type CampaignAdAttrs,
  type CampaignChangeLogAttrs,
} from "../models";
import { isDeniedKey } from "../serialize";
import type {
  CampaignLocalStatus,
  CampaignType,
  ChangeKind,
} from "../../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// Launched campaigns, their children, and the 24-month change log.
//
// TWO RULES THIS FILE EXISTS TO ENFORCE:
//
// 1. A `Campaign` ROW IS CREATED IN EXACTLY ONE PLACE — `recordLaunch` — and it
//    writes campaign, ad group and ad TOGETHER. A launch that recorded a
//    campaign and then failed to record its ad group would leave a row claiming
//    a launched campaign whose structure we cannot address — worse than no row,
//    because the unique index on `{workspaceId, pipelineId}` would then refuse
//    the retry that could fix it.
//
//    `recordRelaunch` is the one other writer of the Google ids on that row, and
//    it never inserts: a relaunch replaces the campaign a merchant deleted, and
//    the unique index means the SAME row has to move rather than a second one
//    appear. It carries the id it expects to replace, so two relaunches cannot
//    both claim to have replaced the same campaign.
//
// 2. `setLocalStatus` NEVER RUNS BEFORE THE PLATFORM CALL. Decision D1, and the
//    reference's own incident is why: a manual pause wrote `paused` locally,
//    the Google call never landed, the merchant was emailed that spend had
//    stopped, and the campaign was still ENABLED and still spending. So this
//    function takes `confirmedAt` as a REQUIRED argument — there is no way to
//    call it without asserting that a platform call succeeded at that instant.
// ─────────────────────────────────────────────────────────────────────────────

export async function listCampaigns(
  workspaceId: string,
  limit = 50,
): Promise<CampaignAttrs[]> {
  await connectMongo();
  return Campaign.find({ workspaceId })
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(limit, 1), 200))
    .lean<CampaignAttrs[]>();
}

export async function findCampaignForPipeline(
  workspaceId: string,
  pipelineId: string,
): Promise<CampaignAttrs | null> {
  await connectMongo();
  return Campaign.findOne({ workspaceId, pipelineId }).lean<CampaignAttrs>();
}

export async function findCampaign(
  workspaceId: string,
  campaignId: string,
): Promise<CampaignAttrs | null> {
  await connectMongo();
  return Campaign.findOne({ _id: campaignId, workspaceId }).lean<CampaignAttrs>();
}

/**
 * Is this Google campaign id already recorded for this workspace?
 *
 * THE OTHER HALF OF THE RECONCILE. `findCampaignForPipeline` answers "did we
 * record a launch for this pipeline"; this answers "have we already recorded
 * THIS Google campaign" — which is what catches a reconcile read finding a
 * campaign at Google that belongs to a different pipeline of the same
 * workspace, rather than adopting it.
 */
export async function findCampaignByGoogleId(
  workspaceId: string,
  googleCampaignId: string,
): Promise<CampaignAttrs | null> {
  await connectMongo();
  return Campaign.findOne({ workspaceId, googleCampaignId }).lean<CampaignAttrs>();
}

export interface RecordLaunchInput {
  pipelineId: string;
  campaignType: CampaignType;
  googleCampaignId: string;
  googleBudgetId: string | null;
  campaignName: string;
  budgetDailyMicros: number;
  biddingStrategy: string;
  locationCode: number | null;
  /**
   * EVERY ad group the batch created, and each one's ad.
   *
   * An ARRAY, because a launch creates as many ad groups as the plan had — the
   * single-ad-group signature this replaced could only record the first, so a
   * three-group campaign was reconcilable for one group and invisible for two.
   * A Shopping ad group has no RSA asset counts and passes zeroes; its `ad` is
   * still recorded, because a `shoppingProductAd` is a real ad object with a
   * real id that a later change must be able to address.
   */
  adGroups: readonly {
    googleAdGroupId: string;
    name: string;
    finalUrl: string | null;
    keywordCount: number;
    ad: { googleAdId: string; headlineCount: number; descriptionCount: number } | null;
  }[];
}

export interface RecordLaunchResult {
  campaign: CampaignAttrs;
  /** Our ids for the created ad groups, in the order they were given. */
  adGroupIds: string[];
}

/**
 * Record a launch that Google has ALREADY confirmed.
 *
 * Called only after a successful mutate, and it is deliberately not idempotent
 * by silence: the unique index on `{workspaceId, pipelineId}` makes a second
 * launch of one pipeline a duplicate-key error the caller must handle, rather
 * than a second campaign spending the same merchant's money in parallel.
 *
 * `localStatus` is `paused` because the campaign was CREATED paused — this is
 * not an assumption, it is the status in the mutate we just sent — and
 * `statusConfirmedAt` is set for the same reason.
 */
export async function recordLaunch(
  workspaceId: string,
  input: RecordLaunchInput,
): Promise<RecordLaunchResult> {
  await connectMongo();
  const now = new Date();

  const campaign = await Campaign.create({
    workspaceId,
    pipelineId: input.pipelineId,
    campaignType: input.campaignType,
    googleCampaignId: input.googleCampaignId,
    googleBudgetId: input.googleBudgetId,
    campaignName: input.campaignName,
    budgetDailyMicros: input.budgetDailyMicros,
    biddingStrategy: input.biddingStrategy,
    locationCode: input.locationCode,
    localStatus: "paused",
    statusConfirmedAt: now,
    launchedAt: now,
    createdAt: now,
    updatedAt: now,
  });

  // Sequential rather than parallel, and the ORDER is what makes it so: an ad
  // row references its ad group's id, so the group must exist first. A
  // `Promise.all` over the groups would still be correct, but it would also make
  // a partial failure leave a subset with no way to say which — and this loop is
  // a handful of writes on a path that has already made two network calls.
  const adGroupIds: string[] = [];
  for (const group of input.adGroups) {
    const adGroup = await CampaignAdGroup.create({
      workspaceId,
      campaignId: campaign._id,
      googleAdGroupId: group.googleAdGroupId,
      name: group.name,
      finalUrl: group.finalUrl,
      keywordCount: group.keywordCount,
      createdAt: now,
    });
    adGroupIds.push(adGroup._id);

    if (!group.ad) continue;
    await CampaignAd.create({
      workspaceId,
      campaignId: campaign._id,
      adGroupId: adGroup._id,
      googleAdId: group.ad.googleAdId,
      headlineCount: group.ad.headlineCount,
      descriptionCount: group.ad.descriptionCount,
      createdAt: now,
    });
  }

  return { campaign: campaign.toObject() as CampaignAttrs, adGroupIds };
}

export interface RecordRelaunchInput extends RecordLaunchInput {
  /**
   * The id this row is expected to still carry.
   *
   * THE WRITE IS CONDITIONAL ON IT, which is what makes a second relaunch
   * arriving late a no-op instead of an overwrite: whoever wrote first moved
   * the id, so the second filter matches nothing and the caller is told the
   * row was not theirs to move. Without it, two relaunches would both "succeed"
   * and the history would lose one of the two campaigns entirely.
   */
  expectedGoogleCampaignId: string;
}

export type RecordRelaunchResult =
  | { ok: true; campaign: CampaignAttrs; adGroupIds: string[] }
  /** The row moved under us — another relaunch already recorded one. */
  | { ok: false; reason: "superseded" };

/**
 * Record a RELAUNCH that Google has ALREADY confirmed.
 *
 * ── WHY THIS UPDATES RATHER THAN INSERTS ──
 *
 * `campaigns {workspaceId, pipelineId}` is UNIQUE, and deliberately so: it is
 * what makes a double launch a database refusal rather than two campaigns
 * spending one merchant's budget. A relaunch therefore cannot add a row, and it
 * must not delete and re-insert either — a crash between the two would leave a
 * pipeline with a live campaign at Google and no record of it at all, which is
 * the exact state `adoptExistingCampaign` exists to clean up after.
 *
 * So the row MOVES: the old Google id is pushed onto the history, the new one
 * takes its place, and the children are replaced under the same campaign id.
 *
 * ── CALLED ONLY AFTER THE MUTATE SUCCEEDED ──
 *
 * Same rule as `recordLaunch` and the same reason as D1: nothing here may run
 * before the platform call it describes. `statusConfirmedAt` is set because the
 * campaign was CREATED paused in the mutate we just sent — an assertion about a
 * call that landed, not an assumption about one that might have.
 */
export async function recordRelaunch(
  workspaceId: string,
  campaignId: string,
  input: RecordRelaunchInput,
): Promise<RecordRelaunchResult> {
  await connectMongo();
  const now = new Date();

  const campaign = await Campaign.findOneAndUpdate(
    {
      _id: campaignId,
      workspaceId,
      pipelineId: input.pipelineId,
      googleCampaignId: input.expectedGoogleCampaignId,
    },
    {
      $set: {
        campaignType: input.campaignType,
        googleCampaignId: input.googleCampaignId,
        googleBudgetId: input.googleBudgetId,
        campaignName: input.campaignName,
        budgetDailyMicros: input.budgetDailyMicros,
        biddingStrategy: input.biddingStrategy,
        locationCode: input.locationCode,
        localStatus: "paused",
        statusConfirmedAt: now,
        relaunchedAt: now,
        launchedAt: now,
        updatedAt: now,
      },
      // The id we are replacing, kept. See the model's own note.
      $push: { previousGoogleCampaignIds: input.expectedGoogleCampaignId },
    },
    { new: true },
  ).lean<CampaignAttrs>();

  if (!campaign) return { ok: false, reason: "superseded" };

  // The OLD structure addresses a campaign that no longer exists on the
  // account, so keeping it would leave rows pointing at nothing — and the
  // overview renders ad groups straight from them. Removed only once the row
  // above has moved, so a failure here leaves recoverable state rather than a
  // campaign with no structure at all.
  await Promise.all([
    CampaignAdGroup.deleteMany({ workspaceId, campaignId }),
    CampaignAd.deleteMany({ workspaceId, campaignId }),
  ]);

  const adGroupIds: string[] = [];
  for (const group of input.adGroups) {
    const adGroup = await CampaignAdGroup.create({
      workspaceId,
      campaignId,
      googleAdGroupId: group.googleAdGroupId,
      name: group.name,
      finalUrl: group.finalUrl,
      keywordCount: group.keywordCount,
      createdAt: now,
    });
    adGroupIds.push(adGroup._id);

    if (!group.ad) continue;
    await CampaignAd.create({
      workspaceId,
      campaignId,
      adGroupId: adGroup._id,
      googleAdId: group.ad.googleAdId,
      headlineCount: group.ad.headlineCount,
      descriptionCount: group.ad.descriptionCount,
      createdAt: now,
    });
  }

  return { ok: true, campaign, adGroupIds };
}

export async function listAdGroups(
  workspaceId: string,
  campaignId: string,
): Promise<CampaignAdGroupAttrs[]> {
  await connectMongo();
  return CampaignAdGroup.find({ workspaceId, campaignId })
    .sort({ createdAt: 1 })
    .lean<CampaignAdGroupAttrs[]>();
}

/** A launched campaign's ads, oldest first, scoped to the workspace AND its campaign. */
export async function listCampaignAds(
  workspaceId: string,
  campaignId: string,
): Promise<CampaignAdAttrs[]> {
  await connectMongo();
  return CampaignAd.find({ workspaceId, campaignId }).sort({ createdAt: 1 }).lean<CampaignAdAttrs[]>();
}

/** One launched ad group, by OUR id, scoped to the workspace AND its campaign. */
export async function findAdGroup(
  workspaceId: string,
  campaignId: string,
  adGroupId: string,
): Promise<CampaignAdGroupAttrs | null> {
  await connectMongo();
  return CampaignAdGroup.findOne({ _id: adGroupId, workspaceId, campaignId }).lean<CampaignAdGroupAttrs>();
}

/** One launched ad, by OUR id, scoped to the workspace AND its campaign. */
export async function findCampaignAd(
  workspaceId: string,
  campaignId: string,
  adId: string,
): Promise<CampaignAdAttrs | null> {
  await connectMongo();
  return CampaignAd.findOne({ _id: adId, workspaceId, campaignId }).lean<CampaignAdAttrs>();
}

/**
 * Update what we believe a campaign's status is.
 *
 * `confirmedAt` IS REQUIRED, AND THAT IS THE WHOLE SIGNATURE'S POINT (D1). It
 * is the instant a platform call SUCCEEDED. There is no overload that writes a
 * status without one, so a local write cannot precede the call it describes.
 */
export async function setLocalStatus(
  workspaceId: string,
  campaignId: string,
  status: CampaignLocalStatus,
  confirmedAt: Date,
): Promise<CampaignAttrs | null> {
  await connectMongo();
  return Campaign.findOneAndUpdate(
    { _id: campaignId, workspaceId },
    { $set: { localStatus: status, statusConfirmedAt: confirmedAt, updatedAt: new Date() } },
    { new: true },
  ).lean<CampaignAttrs>();
}

/**
 * Record that we DO NOT KNOW this campaign's status, and that nothing confirmed it.
 *
 * ── WHY THIS IS NOT `setLocalStatus(…, "unknown", new Date())` ──
 *
 * `setLocalStatus` takes `confirmedAt` as a REQUIRED argument precisely so a
 * stored status always names the instant a platform call SUCCEEDED (D1). A read
 * that FAILED has no such instant, and stamping one produced the exact screen
 * this was reported for: a bar reading "this campaign's status has not been
 * confirmed yet" directly above "As last confirmed with Google on 15/09/2026,
 * 16:52:17". Both sentences came from the same write, and the second was false.
 *
 * So the status degrades to `unknown` — a stale `enabled` nobody has verified is
 * worse — and the confirmation is CLEARED rather than invented. The status bar
 * already renders a null `statusConfirmedAt` as "nothing has been read back
 * from Google", which is the true sentence.
 */
export async function markStatusUnconfirmed(
  workspaceId: string,
  campaignId: string,
): Promise<CampaignAttrs | null> {
  await connectMongo();
  return Campaign.findOneAndUpdate(
    { _id: campaignId, workspaceId },
    { $set: { localStatus: "unknown", statusConfirmedAt: null, updatedAt: new Date() } },
    { new: true },
  ).lean<CampaignAttrs>();
}

export async function setBudget(
  workspaceId: string,
  campaignId: string,
  budgetDailyMicros: number,
): Promise<CampaignAttrs | null> {
  await connectMongo();
  return Campaign.findOneAndUpdate(
    { _id: campaignId, workspaceId },
    { $set: { budgetDailyMicros, updatedAt: new Date() } },
    { new: true },
  ).lean<CampaignAttrs>();
}

// ── the change log ──────────────────────────────────────────────────────────

export interface ChangeLogEntry {
  campaignId?: string | null;
  pipelineId?: string | null;
  kind: ChangeKind;
  outcome: "applied" | "failed";
  googleResourceId?: string | null;
  actorUserId?: string | null;
  errorCode?: string | null;
  detail?: Record<string, unknown>;
}

/**
 * Record a mutation of a merchant's account. **NEVER THROWS.**
 *
 * Same rule as the audit writer: a change-log failure must not fail the
 * operation it describes — a merchant should not have a launch reported as
 * failed because a log write was unavailable, especially when the campaign now
 * exists at Google. The failure goes to the server console and the caller
 * continues.
 *
 * `detail` is scrubbed with the SAME deny-list the audit log and the queue
 * payloads use, so one list governs every place a structured blob is persisted.
 */
export async function recordChange(
  workspaceId: string,
  entry: ChangeLogEntry,
): Promise<void> {
  try {
    await connectMongo();
    await CampaignChangeLog.create({
      workspaceId,
      campaignId: entry.campaignId ?? null,
      pipelineId: entry.pipelineId ?? null,
      kind: entry.kind,
      outcome: entry.outcome,
      googleResourceId: entry.googleResourceId ?? null,
      actorUserId: entry.actorUserId ?? null,
      errorCode: entry.errorCode ?? null,
      detail: entry.detail ? scrubDetail(entry.detail) : undefined,
      createdAt: new Date(),
    });
  } catch (err) {
    console.error(
      `[change-log] failed to record ${entry.kind} (${entry.outcome}) for workspace ` +
        `${workspaceId}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

function scrubDetail(detail: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (isDeniedKey(key)) {
      out[key] = "[redacted]";
      continue;
    }
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      !(value instanceof Date)
    ) {
      out[key] = scrubDetail(value as Record<string, unknown>);
      continue;
    }
    out[key] = value;
  }
  return out;
}

export async function listChanges(
  workspaceId: string,
  options: { campaignId?: string; limit?: number } = {},
): Promise<CampaignChangeLogAttrs[]> {
  await connectMongo();
  return CampaignChangeLog.find({
    workspaceId,
    ...(options.campaignId ? { campaignId: options.campaignId } : {}),
  })
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(options.limit ?? 50, 1), 200))
    .lean<CampaignChangeLogAttrs[]>();
}

/** The §3.5.4 24-month sweep, per workspace. */
export async function purgeChangeLogForWorkspace(
  workspaceId: string,
  cutoff: Date,
): Promise<number> {
  await connectMongo();
  const result = await CampaignChangeLog.deleteMany({
    workspaceId,
    createdAt: { $lt: cutoff },
  });
  return result.deletedCount ?? 0;
}

// ── the cascade ─────────────────────────────────────────────────────────────

/**
 * Remove the LAUNCH RECORD for one pipeline — the campaign row and its children.
 *
 * ── ONLY EVER FOR A CAMPAIGN THAT IS GONE FROM THE ACCOUNT ──
 *
 * This deletes the only thing that knows a Google campaign exists. Calling it
 * while the campaign is live would leave it spending a merchant's money with
 * nothing pointing at it — unpausable, unreadable, invisible. The caller is
 * responsible for having confirmed removal with Google first, and today there
 * is exactly one: deleting a build whose campaign Google has confirmed REMOVED.
 *
 * ── THE CHANGE LOG IS DELIBERATELY NOT TOUCHED ──
 *
 * `campaign_change_logs` is the 24-month record of what this app did to a
 * merchant's advertising account (§3.5.4), and "we created a campaign for you,
 * and later you deleted the build" is exactly what that record is for. Erasing
 * it because the build was tidied up would destroy the only trace that the
 * campaign ever existed. Its own age sweep prunes it on schedule.
 */
export async function deleteLaunchRecordForPipeline(
  workspaceId: string,
  pipelineId: string,
): Promise<{ campaigns: number; adGroups: number; ads: number }> {
  await connectMongo();

  const campaign = await Campaign.findOne({ workspaceId, pipelineId })
    .select({ _id: 1 })
    .lean<{ _id: string }>();

  if (!campaign) return { campaigns: 0, adGroups: 0, ads: 0 };

  // Children first, so a failure between the two leaves the campaign row — and
  // therefore the thing that can find and clean them up — rather than orphans
  // nothing addresses.
  const [adGroups, ads] = await Promise.all([
    CampaignAdGroup.deleteMany({ workspaceId, campaignId: campaign._id }),
    CampaignAd.deleteMany({ workspaceId, campaignId: campaign._id }),
  ]);
  const removed = await Campaign.deleteOne({ _id: campaign._id, workspaceId });

  return {
    campaigns: removed.deletedCount ?? 0,
    adGroups: adGroups.deletedCount ?? 0,
    ads: ads.deletedCount ?? 0,
  };
}

export async function deleteCampaignDataForWorkspace(
  workspaceId: string,
): Promise<{ campaigns: number; adGroups: number; ads: number; changeLog: number }> {
  await connectMongo();
  const [campaigns, adGroups, ads, changeLog] = await Promise.all([
    Campaign.deleteMany({ workspaceId }),
    CampaignAdGroup.deleteMany({ workspaceId }),
    CampaignAd.deleteMany({ workspaceId }),
    CampaignChangeLog.deleteMany({ workspaceId }),
  ]);
  return {
    campaigns: campaigns.deletedCount ?? 0,
    adGroups: adGroups.deletedCount ?? 0,
    ads: ads.deletedCount ?? 0,
    changeLog: changeLog.deletedCount ?? 0,
  };
}
