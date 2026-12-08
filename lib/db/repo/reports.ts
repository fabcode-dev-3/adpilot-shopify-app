import { connectMongo } from "../mongo";
import { CampaignReport, type CampaignReportAttrs } from "../models";

// ─────────────────────────────────────────────────────────────────────────────
// Derived daily aggregates. One row per campaign per day, upserted.
//
// UPSERT, NOT INSERT, and the unique index is what makes it safe: a re-sync of
// the same day must UPDATE rather than append a second, contradictory row. A
// day read twice with different figures (Google's numbers settle over ~3 days)
// would otherwise leave two rows and no rule about which is true.
//
// `dateKey` IS ACCOUNT-LOCAL AND IS THE ONLY THING READS COMPARE. See the
// model header: a Vercel function runs in UTC, and bucketing a merchant's day
// in UTC shifts every figure against what their own Google Ads UI shows.
//
// AN ABSENT DAY IS NOT A ZERO DAY. There is deliberately no "fill missing days
// with zeros" helper here — "a failed read is never a finding", and a gap in
// this collection means we did not read, not that nothing happened.
// ─────────────────────────────────────────────────────────────────────────────

export interface DailyMetrics {
  dateKey: string;
  /** The account-local day's start, as the TTL anchor only. */
  date: Date;
  impressions?: number;
  clicks?: number;
  costMicros?: number;
  conversions?: number;
  conversionValueMicros?: number;
  topKeywords?: {
    text: string;
    matchType: string;
    impressions?: number;
    clicks?: number;
    costMicros?: number;
    conversions?: number;
  }[];
}

export async function upsertDailyReport(
  workspaceId: string,
  campaignId: string,
  metrics: DailyMetrics,
): Promise<void> {
  await connectMongo();

  const set: Record<string, unknown> = {
    date: metrics.date,
    impressions: metrics.impressions,
    clicks: metrics.clicks,
    costMicros: metrics.costMicros,
    conversions: metrics.conversions,
    conversionValueMicros: metrics.conversionValueMicros,
    fetchedAt: new Date(),
  };

  // OMITTED MEANS "LEAVE WHAT IS THERE", NOT "CLEAR IT". A refresh writes the
  // spend-ranked keyword list against ONE day of the window rather than
  // repeating it on every day, so every other day arrives here with the field
  // absent — and `?? []` would blank the one day that has it on the next
  // refresh. An explicit empty array still clears, because a caller that means
  // "this campaign has no keywords" can say so.
  if (metrics.topKeywords !== undefined) set.topKeywords = metrics.topKeywords;

  await CampaignReport.updateOne(
    { workspaceId, campaignId, dateKey: metrics.dateKey },
    { $set: set, $setOnInsert: { workspaceId, campaignId, dateKey: metrics.dateKey } },
    { upsert: true },
  );
}

/**
 * The account-local day's start, as an instant, for the TTL anchor.
 *
 * MIDNIGHT UTC OF THAT CALENDAR DAY, deliberately, and it is not a timezone bug.
 * This value is read by exactly one thing — Mongo's TTL index, which expires a
 * row roughly 396 days later — and being a few hours out on a 13-month boundary
 * changes nothing. Every READ and every comparison uses `dateKey`, which is the
 * account-local calendar day and carries no zone at all. Deriving the anchor
 * here rather than asking every caller for it removes the opportunity to pass an
 * instant from the wrong zone.
 */
export function ttlAnchorFor(dateKey: string): Date {
  return new Date(`${dateKey}T00:00:00.000Z`);
}

export async function listReports(
  workspaceId: string,
  campaignId: string,
  limit = 90,
): Promise<CampaignReportAttrs[]> {
  await connectMongo();
  return CampaignReport.find({ workspaceId, campaignId })
    .sort({ dateKey: -1 })
    .limit(Math.min(Math.max(limit, 1), 400))
    .lean<CampaignReportAttrs[]>();
}

/**
 * The rows for a date RANGE, ascending.
 *
 * A range rather than a count, because a stats window is defined by its
 * boundaries and "the last 30 rows" is a different set the moment a day is
 * missing — which is exactly the case the coverage report exists to surface. The
 * string comparison is correct and is why `dateKey` is stored as `YYYY-MM-DD`:
 * that format sorts lexically in date order.
 */
export async function listReportsBetween(
  workspaceId: string,
  campaignId: string,
  from: string,
  to: string,
): Promise<CampaignReportAttrs[]> {
  await connectMongo();
  return CampaignReport.find({
    workspaceId,
    campaignId,
    dateKey: { $gte: from, $lte: to },
  })
    .sort({ dateKey: 1 })
    // Bounded even though the range already is: a caller passing a wild range
    // must not be able to pull an unbounded result set out of a shared database.
    .limit(800)
    .lean<CampaignReportAttrs[]>();
}

/**
 * Every stored report row for this workspace, for the budget check's history.
 *
 * WORKSPACE-WIDE, not per campaign: "has this business ever proven it converts"
 * is a question about the account, and a merchant's second campaign should be
 * paced by what their first one actually did.
 *
 * Bounded like every other read here. The cap is generous against a 13-month
 * retention window and exists so a caller cannot pull an unbounded set out of a
 * shared database, not because a real workspace is expected to reach it.
 */
export async function listReportsForWorkspace(
  workspaceId: string,
  limit = 5_000,
): Promise<CampaignReportAttrs[]> {
  await connectMongo();
  return CampaignReport.find({ workspaceId })
    .sort({ dateKey: -1 })
    .limit(Math.min(Math.max(limit, 1), 20_000))
    .lean<CampaignReportAttrs[]>();
}

/** The §3.5.4 13-month sweep (D2), per workspace. */
export async function purgeReportsForWorkspace(
  workspaceId: string,
  cutoff: Date,
): Promise<number> {
  await connectMongo();
  const result = await CampaignReport.deleteMany({ workspaceId, date: { $lt: cutoff } });
  return result.deletedCount ?? 0;
}

/** Part of the workspace-deletion cascade. */
export async function deleteReportsForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const result = await CampaignReport.deleteMany({ workspaceId });
  return result.deletedCount ?? 0;
}
