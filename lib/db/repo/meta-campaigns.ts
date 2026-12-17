import { connectMongo } from "../mongo";
import {
  MetaCampaign,
  MetaAdSet,
  MetaAd,
  CampaignChangeLog,
  type MetaCampaignAttrs,
  type MetaAdSetAttrs,
  type MetaAdAttrs,
  type CampaignChangeLogAttrs,
} from "../models";
import { isDeniedKey } from "../serialize";
import type { CampaignLocalStatus, ChangeKind } from "../../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// Launched Meta objects, recorded ONE AT A TIME.
//
// ── THE CHECKPOINT MODEL, AND WHY IT DIFFERS FROM THE GOOGLE REPOSITORY ──
//
// `lib/db/repo/campaigns.ts` has a single `recordLaunch` that writes campaign,
// ad group and ad together, because Google's launch is one atomic mutate and
// there is no state where only some of them exist.
//
// **Meta gives no atomic multi-object create.** Campaign, ad set, creative and
// ad are four separate `POST`s. So there are four separate writers here, each
// called the moment Meta confirms its own object — a CHECKPOINT. That is not a
// weaker version of the Google design; it is the only correct one for an API
// with no transaction, because the alternative is holding three confirmed Meta
// ids in memory while a fourth call runs and losing all of them to a crash.
//
// Each writer is INDEPENDENTLY IDEMPOTENT: a retry that re-confirms the same
// Meta id updates the same row rather than inserting a second, which is what
// makes resuming a half-built campaign safe.
//
// `setLocalStatus` TAKES `confirmedAt` AS A REQUIRED ARGUMENT (D1). There is no
// overload that writes a status without asserting a platform call succeeded at
// that instant — the reference's own incident was a local `paused` write whose
// platform call never landed.
// ─────────────────────────────────────────────────────────────────────────────

export async function listMetaCampaigns(
  workspaceId: string,
  limit = 50,
): Promise<MetaCampaignAttrs[]> {
  await connectMongo();
  return MetaCampaign.find({ workspaceId })
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(limit, 1), 200))
    .lean<MetaCampaignAttrs[]>();
}

export async function findMetaCampaignForPipeline(
  workspaceId: string,
  metaPipelineId: string,
): Promise<MetaCampaignAttrs | null> {
  await connectMongo();
  return MetaCampaign.findOne({ workspaceId, metaPipelineId }).lean<MetaCampaignAttrs>();
}

/**
 * Is this Meta campaign id already recorded for this workspace?
 *
 * The other half of the reconcile: `findMetaCampaignForPipeline` answers "did we
 * record a launch for this pipeline"; this catches a reconcile read finding a
 * campaign at Meta that belongs to a DIFFERENT pipeline of the same workspace,
 * so it is refused rather than adopted into the wrong one.
 */
export async function findMetaCampaignByMetaId(
  workspaceId: string,
  metaCampaignId: string,
): Promise<MetaCampaignAttrs | null> {
  await connectMongo();
  return MetaCampaign.findOne({ workspaceId, metaCampaignId }).lean<MetaCampaignAttrs>();
}

// ── checkpoint 1: the campaign ──────────────────────────────────────────────

export interface RecordMetaCampaignInput {
  metaPipelineId: string;
  metaCampaignId: string;
  campaignName: string;
  objective: string;
  budgetDailyMinorUnits: number;
  currencyCode: string;
  locationCode: number | null;
}

/**
 * Record a campaign Meta has ALREADY confirmed.
 *
 * An upsert on `{workspaceId, metaCampaignId}` so a resumed launch that
 * re-discovers the same campaign updates rather than colliding with its own
 * unique index.
 */
export async function recordMetaCampaign(
  workspaceId: string,
  input: RecordMetaCampaignInput,
): Promise<MetaCampaignAttrs> {
  await connectMongo();
  const now = new Date();
  const doc = await MetaCampaign.findOneAndUpdate(
    { workspaceId, metaCampaignId: input.metaCampaignId },
    {
      $set: {
        metaPipelineId: input.metaPipelineId,
        campaignName: input.campaignName,
        objective: input.objective,
        budgetDailyMinorUnits: input.budgetDailyMinorUnits,
        currencyCode: input.currencyCode,
        locationCode: input.locationCode,
        // PAUSED because that is the status in the create call we just sent —
        // an assertion about our own request, not an assumption about Meta.
        localStatus: "paused",
        statusConfirmedAt: now,
        updatedAt: now,
      },
      $setOnInsert: {
        workspaceId,
        metaCampaignId: input.metaCampaignId,
        launchedAt: now,
        createdAt: now,
      },
    },
    { new: true, upsert: true },
  ).lean<MetaCampaignAttrs>();
  return doc as MetaCampaignAttrs;
}

// ── checkpoint 2: the ad set ────────────────────────────────────────────────

export async function recordMetaAdSet(
  workspaceId: string,
  input: {
    campaignId: string;
    metaAdSetId: string;
    name: string;
    optimizationGoal: string;
    billingEvent: string;
    budgetDailyMinorUnits: number;
    targetingSummary: { countryCode: string; ageMin: number; ageMax: number };
  },
): Promise<MetaAdSetAttrs> {
  await connectMongo();
  const now = new Date();
  const doc = await MetaAdSet.findOneAndUpdate(
    { workspaceId, campaignId: input.campaignId, metaAdSetId: input.metaAdSetId },
    {
      $set: {
        name: input.name,
        optimizationGoal: input.optimizationGoal,
        billingEvent: input.billingEvent,
        budgetDailyMinorUnits: input.budgetDailyMinorUnits,
        targetingSummary: input.targetingSummary,
        localStatus: "paused",
        statusConfirmedAt: now,
      },
      $setOnInsert: {
        workspaceId,
        campaignId: input.campaignId,
        metaAdSetId: input.metaAdSetId,
        createdAt: now,
      },
    },
    { new: true, upsert: true },
  ).lean<MetaAdSetAttrs>();
  return doc as MetaAdSetAttrs;
}

export async function findMetaAdSetForCampaign(
  workspaceId: string,
  campaignId: string,
): Promise<MetaAdSetAttrs | null> {
  await connectMongo();
  return MetaAdSet.findOne({ workspaceId, campaignId }).lean<MetaAdSetAttrs>();
}

// ── checkpoint 3: the ad (and the creative it points at) ────────────────────

export async function recordMetaAd(
  workspaceId: string,
  input: {
    campaignId: string;
    adSetId: string;
    metaAdId: string;
    metaAdCreativeId: string;
    name: string;
    pageId: string;
    callToAction: string;
    primaryTextChars: number;
    headlineChars: number;
  },
): Promise<MetaAdAttrs> {
  await connectMongo();
  const now = new Date();
  const doc = await MetaAd.findOneAndUpdate(
    { workspaceId, campaignId: input.campaignId, metaAdId: input.metaAdId },
    {
      $set: {
        adSetId: input.adSetId,
        metaAdCreativeId: input.metaAdCreativeId,
        name: input.name,
        pageId: input.pageId,
        callToAction: input.callToAction,
        primaryTextChars: input.primaryTextChars,
        headlineChars: input.headlineChars,
        localStatus: "paused",
        statusConfirmedAt: now,
      },
      $setOnInsert: {
        workspaceId,
        campaignId: input.campaignId,
        metaAdId: input.metaAdId,
        createdAt: now,
      },
    },
    { new: true, upsert: true },
  ).lean<MetaAdAttrs>();
  return doc as MetaAdAttrs;
}

export async function findMetaAdForCampaign(
  workspaceId: string,
  campaignId: string,
): Promise<MetaAdAttrs | null> {
  await connectMongo();
  return MetaAd.findOne({ workspaceId, campaignId }).lean<MetaAdAttrs>();
}

/**
 * How many ad sets and ads AutoAds AI has recorded for one campaign — the
 * assistant's count answers. `{ workspaceId, campaignId }` in both filters.
 */
export async function countMetaCampaignObjects(
  workspaceId: string,
  campaignId: string,
): Promise<{ adSets: number; ads: number }> {
  await connectMongo();
  const [adSets, ads] = await Promise.all([
    MetaAdSet.countDocuments({ workspaceId, campaignId }),
    MetaAd.countDocuments({ workspaceId, campaignId }),
  ]);
  return { adSets, ads };
}

// ── status ──────────────────────────────────────────────────────────────────

/**
 * Update what we believe a Meta object's status is.
 *
 * `confirmedAt` IS REQUIRED (D1) — it is the instant a platform call SUCCEEDED.
 * There is no overload without one, so a local write cannot precede the call it
 * describes.
 */
export async function setMetaCampaignLocalStatus(
  workspaceId: string,
  campaignId: string,
  status: CampaignLocalStatus,
  confirmedAt: Date,
): Promise<MetaCampaignAttrs | null> {
  await connectMongo();
  return MetaCampaign.findOneAndUpdate(
    { _id: campaignId, workspaceId },
    { $set: { localStatus: status, statusConfirmedAt: confirmedAt, updatedAt: new Date() } },
    { new: true },
  ).lean<MetaCampaignAttrs>();
}

/**
 * A status read that FAILED. The campaign's status is now unknown, and the
 * confirmation is CLEARED — `statusConfirmedAt` names only the instant a read
 * succeeded, so a failed read must not leave an older instant beside `unknown`.
 * A failed read is never a finding: this never writes `removed`.
 */
export async function markMetaCampaignStatusUnconfirmed(
  workspaceId: string,
  campaignId: string,
): Promise<MetaCampaignAttrs | null> {
  await connectMongo();
  return MetaCampaign.findOneAndUpdate(
    { _id: campaignId, workspaceId },
    { $set: { localStatus: "unknown", statusConfirmedAt: null, updatedAt: new Date() } },
    { new: true },
  ).lean<MetaCampaignAttrs>();
}

/**
 * An ad set's / ad's status, CONFIRMED by a Meta call that just succeeded.
 * `confirmedAt` is required (D1): a local status never precedes the platform
 * call that justifies it.
 */
export async function setMetaAdSetLocalStatus(
  workspaceId: string,
  adSetId: string,
  status: CampaignLocalStatus,
  confirmedAt: Date,
): Promise<void> {
  await connectMongo();
  await MetaAdSet.updateOne(
    { _id: adSetId, workspaceId },
    { $set: { localStatus: status, statusConfirmedAt: confirmedAt, updatedAt: new Date() } },
  );
}

export async function setMetaAdLocalStatus(
  workspaceId: string,
  adId: string,
  status: CampaignLocalStatus,
  confirmedAt: Date,
): Promise<void> {
  await connectMongo();
  await MetaAd.updateOne(
    { _id: adId, workspaceId },
    { $set: { localStatus: status, statusConfirmedAt: confirmedAt, updatedAt: new Date() } },
  );
}

/**
 * A daily budget CONFIRMED by a Meta write that just succeeded — on the ad set
 * (where Meta holds it) and on the campaign row (the figure the screens show).
 * Called only after the Meta write; `confirmedAt` is required.
 */
export async function recordConfirmedMetaBudget(
  workspaceId: string,
  input: { campaignId: string; adSetId: string; minorUnits: number; confirmedAt: Date },
): Promise<void> {
  await connectMongo();
  const set = { budgetDailyMinorUnits: input.minorUnits, budgetConfirmedAt: input.confirmedAt, updatedAt: new Date() };
  await Promise.all([
    MetaAdSet.updateOne({ _id: input.adSetId, workspaceId, campaignId: input.campaignId }, { $set: set }),
    MetaCampaign.updateOne({ _id: input.campaignId, workspaceId }, { $set: set }),
  ]);
}

/** One launched campaign, by OUR id, scoped to the workspace. */
export async function findMetaCampaign(
  workspaceId: string,
  campaignId: string,
): Promise<MetaCampaignAttrs | null> {
  await connectMongo();
  return MetaCampaign.findOne({ _id: campaignId, workspaceId }).lean<MetaCampaignAttrs>();
}

/** One launched ad set, by OUR id, scoped to the workspace AND its campaign. */
export async function findMetaAdSet(
  workspaceId: string,
  campaignId: string,
  adSetId: string,
): Promise<MetaAdSetAttrs | null> {
  await connectMongo();
  return MetaAdSet.findOne({ _id: adSetId, workspaceId, campaignId }).lean<MetaAdSetAttrs>();
}

/** One launched ad, by OUR id, scoped to the workspace AND its campaign. */
export async function findMetaAd(
  workspaceId: string,
  campaignId: string,
  adId: string,
): Promise<MetaAdAttrs | null> {
  await connectMongo();
  return MetaAd.findOne({ _id: adId, workspaceId, campaignId }).lean<MetaAdAttrs>();
}

// ── the change log (shared collection, platform-discriminated) ─────────────

export interface MetaChangeLogEntry {
  campaignId?: string | null;
  metaPipelineId?: string | null;
  kind: ChangeKind;
  outcome: "applied" | "failed";
  metaResourceId?: string | null;
  actorUserId?: string | null;
  errorCode?: string | null;
  detail?: Record<string, unknown>;
}

/**
 * Record a mutation of a merchant's Meta account. **NEVER THROWS.**
 *
 * Same rule as the audit writer and the Google change-log writer: a log failure
 * must not fail the operation it describes — especially here, where the Meta
 * object already exists and losing the record of it is strictly worse than a
 * missing log line. Scrubbed with the SAME shared deny-list.
 */
export async function recordMetaChange(
  workspaceId: string,
  entry: MetaChangeLogEntry,
): Promise<void> {
  try {
    await connectMongo();
    await CampaignChangeLog.create({
      workspaceId,
      platform: "meta",
      campaignId: entry.campaignId ?? null,
      pipelineId: entry.metaPipelineId ?? null,
      kind: entry.kind,
      outcome: entry.outcome,
      metaResourceId: entry.metaResourceId ?? null,
      actorUserId: entry.actorUserId ?? null,
      errorCode: entry.errorCode ?? null,
      detail: entry.detail ? scrubDetail(entry.detail) : undefined,
      createdAt: new Date(),
    });
  } catch (err) {
    console.error(
      `[meta-change-log] failed to record ${entry.kind} (${entry.outcome}) for workspace ` +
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

export async function listMetaChanges(
  workspaceId: string,
  limit = 50,
): Promise<CampaignChangeLogAttrs[]> {
  await connectMongo();
  return CampaignChangeLog.find({ workspaceId, platform: "meta" })
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(limit, 1), 200))
    .lean<CampaignChangeLogAttrs[]>();
}

// ── the cascade ─────────────────────────────────────────────────────────────

export async function deleteMetaCampaignDataForWorkspace(
  workspaceId: string,
): Promise<{ campaigns: number; adSets: number; ads: number }> {
  await connectMongo();
  const [campaigns, adSets, ads] = await Promise.all([
    MetaCampaign.deleteMany({ workspaceId }),
    MetaAdSet.deleteMany({ workspaceId }),
    MetaAd.deleteMany({ workspaceId }),
  ]);
  return {
    campaigns: campaigns.deletedCount ?? 0,
    adSets: adSets.deletedCount ?? 0,
    ads: ads.deletedCount ?? 0,
  };
}

/**
 * Remove the launched Meta objects for ONE build.
 *
 * The Meta counterpart of `deleteLaunchRecordForPipeline`. Children first, so a
 * failure between the two leaves the campaign row — and therefore the only thing
 * that can find the ad set and the ad — rather than orphans nothing addresses.
 *
 * The 24-month change log is deliberately left alone: "we created a campaign on
 * your Meta account, and you later deleted the build" is exactly what that
 * record is for (D50).
 */
export async function deleteMetaLaunchRecordForPipeline(
  workspaceId: string,
  metaPipelineId: string,
): Promise<{ campaigns: number; adSets: number; ads: number }> {
  await connectMongo();

  const campaign = await MetaCampaign.findOne({ workspaceId, metaPipelineId })
    .select({ _id: 1 })
    .lean<{ _id: string }>();

  if (!campaign) return { campaigns: 0, adSets: 0, ads: 0 };

  const [adSets, ads] = await Promise.all([
    MetaAdSet.deleteMany({ workspaceId, campaignId: campaign._id }),
    MetaAd.deleteMany({ workspaceId, campaignId: campaign._id }),
  ]);
  const removed = await MetaCampaign.deleteOne({ _id: campaign._id, workspaceId });

  return {
    campaigns: removed.deletedCount ?? 0,
    adSets: adSets.deletedCount ?? 0,
    ads: ads.deletedCount ?? 0,
  };
}
