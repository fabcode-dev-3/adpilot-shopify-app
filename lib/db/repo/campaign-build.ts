import { connectMongo } from "../mongo";
import { toSetUnset } from "../update";
import { Keyword, AdCopy, type KeywordAttrs, type AdCopyAttrs } from "../models";
import type {
  KeywordFunnelStage,
  KeywordMatchType,
  KeywordPriority,
  KeywordSource,
  KeywordVerdict,
} from "../../domain/vocabulary";
import {
  launchableScope,
  replaceScope,
  seedScope,
  staleClaimScope,
  unclassifiedScope,
  STALE_CLAIM_MS,
} from "../../keywords/keyword-source";

// ─────────────────────────────────────────────────────────────────────────────
// The two collections a pipeline accumulates before it can launch: its keywords
// and its ad copy. Both workspace-scoped on EVERY query, without exception.
//
// ── `replaceKeywordsForSource` IS SCOPED, AND THAT IS THE WHOLE POINT ──
//
// Keyword research is re-runnable and its output is a SET, not a stream of
// appends — appending would accumulate every generation a merchant ever asked
// for. So a fresh run replaces. What it must NOT replace is a DIFFERENT source's
// rows, and this is where the reference lost data: its import route ran
// `deleteMany({ pipelineId, isImported: true })`, which also matched generated
// rows, so uploading a CSV silently wiped an AI research run.
//
// Every delete here therefore goes through a scope from
// `lib/keywords/keyword-source.ts`, the four scopes are mutually disjoint, and
// the tenant clause is inside the scope rather than added by the caller.
// `deleteAllKeywordsForPipeline` still exists for the callers that genuinely mean
// "everything" (pipeline deletion, workspace cascade) and is named so nobody
// reaches for it by accident.
//
// None of this is a transaction, per the standing rule against raw
// multi-document transactions. A crash between a scoped delete and its insert
// leaves that ONE source empty, which is visible and recoverable by re-running
// it — unlike the alternative failure of two overlapping keyword sets, which
// Google would reject as duplicate criteria at launch.
// ─────────────────────────────────────────────────────────────────────────────

export interface KeywordInput {
  text: string;
  matchType: KeywordMatchType;
  /**
   * Whether this row records what research was BUILT FROM rather than something
   * to bid on. A seed is written `enabled: false` at the source — see the model.
   */
  isSeed?: boolean;
  avgMonthlySearches?: number;
  competition?: string;
  competitionIndex?: number;
  topOfPageBidLowMicros?: number;
  topOfPageBidHighMicros?: number;
  trend3m?: string;
  trendYoy?: string;
  /** A verdict already known at write time — the pre-filter's exclusions. */
  verdict?: KeywordVerdict;
  excludeReason?: string;
}

/** Rows read for the launch builder, the budget check and the screens. */
export async function listKeywords(
  workspaceId: string,
  pipelineId: string,
  limit = 1_000,
): Promise<KeywordAttrs[]> {
  await connectMongo();
  return Keyword.find({ workspaceId, pipelineId })
    // Score first — it is what the merchant ranks by once classified — then
    // volume, then a stable tiebreak so two reads order alike. The same ordering
    // `compareByLaunchRank` uses, so the table and the launch set agree.
    .sort({ priorityScore: -1, avgMonthlySearches: -1, _id: 1 })
    .limit(Math.min(Math.max(limit, 1), 5_000))
    .lean<KeywordAttrs[]>();
}

/** Only the rows that will actually be sent to Google. See `launchableScope`. */
export async function listLaunchableKeywords(
  workspaceId: string,
  pipelineId: string,
): Promise<KeywordAttrs[]> {
  await connectMongo();
  return Keyword.find(launchableScope(workspaceId, pipelineId))
    .sort({ priorityScore: -1, avgMonthlySearches: -1, _id: 1 })
    .lean<KeywordAttrs[]>();
}

export async function countKeywords(
  workspaceId: string,
  pipelineId: string,
): Promise<number> {
  await connectMongo();
  return Keyword.countDocuments({ workspaceId, pipelineId });
}

/** How many rows would be (or were) sent to Google — `launchableScope`, the launch's own rule. */
export async function countLaunchableKeywords(
  workspaceId: string,
  pipelineId: string,
): Promise<number> {
  await connectMongo();
  return Keyword.countDocuments(launchableScope(workspaceId, pipelineId));
}

/** How many rows are still waiting for a verdict. Drives the progress bar. */
export async function countUnclassified(
  workspaceId: string,
  pipelineId: string,
): Promise<number> {
  await connectMongo();
  return Keyword.countDocuments(unclassifiedScope(workspaceId, pipelineId));
}

export interface KeywordCounts {
  total: number;
  include: number;
  review: number;
  exclude: number;
  unclassified: number;
  enabled: number;
}

/**
 * Every count the keywords screen shows, in ONE aggregation.
 *
 * One round trip rather than six, and — more importantly — one CONSISTENT read.
 * Six separate counts taken while a classification run is writing would not add
 * up, and a merchant watching a total that does not equal the sum of its parts
 * has no way to know which number to believe.
 */
export async function keywordCounts(
  workspaceId: string,
  pipelineId: string,
): Promise<KeywordCounts> {
  await connectMongo();
  const rows = await Keyword.aggregate<{ _id: KeywordVerdict | null; count: number; enabled: number }>([
    { $match: { workspaceId, pipelineId, isSeed: false } },
    {
      $group: {
        _id: "$verdict",
        count: { $sum: 1 },
        enabled: { $sum: { $cond: ["$enabled", 1, 0] } },
      },
    },
  ]);

  const counts: KeywordCounts = {
    total: 0,
    include: 0,
    review: 0,
    exclude: 0,
    unclassified: 0,
    enabled: 0,
  };
  for (const row of rows) {
    counts.total += row.count;
    counts.enabled += row.enabled;
    switch (row._id) {
      case "include":
        counts.include += row.count;
        break;
      case "review":
        counts.review += row.count;
        break;
      case "exclude":
        counts.exclude += row.count;
        break;
      // `processing` is a CLAIM, not a verdict, so it still counts as pending —
      // which is what keeps a run's completion check honest while work is in
      // flight. Its stale-claim recovery is `claimStaleKeywords`.
      default:
        counts.unclassified += row.count;
    }
  }
  return counts;
}

/**
 * Replace ONE source's rows for this pipeline.
 *
 * The other three sources are untouched, by construction — `replaceScope` is
 * `{workspaceId, pipelineId, isSeed: false, source}` and the four scopes cannot
 * overlap. Seeds are replaced separately by `replaceSeeds`, so regenerating the
 * keywords does not delete the record of what they were generated from.
 *
 * Rows arrive ALREADY NORMALIZED AND DEDUPED by `prepareKeywords` — this function
 * does not normalize, because a repository that quietly rewrote a merchant's text
 * would make the reported "we changed these" list a lie.
 */
export async function replaceKeywordsForSource(
  workspaceId: string,
  pipelineId: string,
  source: KeywordSource,
  keywords: readonly KeywordInput[],
): Promise<number> {
  await connectMongo();
  await Keyword.deleteMany(replaceScope(workspaceId, pipelineId, source));
  return appendKeywordsForSource(workspaceId, pipelineId, source, keywords);
}

/**
 * Adds rows to a source WITHOUT clearing what is already there.
 *
 * The insert half of `replaceKeywordsForSource`, split out because a large manual
 * paste is saved in chunks: the first chunk replaces the cohort, every chunk
 * after it appends. Sending them all as replacements would leave only the last
 * five hundred keywords of a five-thousand-keyword paste, which is the shape of
 * bug that looks like a successful save.
 *
 * `replaceScope` is still what decides which rows a replacement clears — this
 * function never deletes anything, so a caller that wanted a replacement and
 * called this instead gets duplicates refused by the unique index rather than a
 * silent merge.
 */
export async function appendKeywordsForSource(
  workspaceId: string,
  pipelineId: string,
  source: KeywordSource,
  keywords: readonly KeywordInput[],
): Promise<number> {
  await connectMongo();
  if (keywords.length === 0) return 0;

  const now = new Date();
  const inserted = await Keyword.insertMany(
    keywords.map((keyword) => ({
      workspaceId,
      pipelineId,
      text: keyword.text,
      matchType: keyword.matchType,
      source,
      isSeed: keyword.isSeed === true,
      // NEVER enabled at write time. Nothing launches until the launch-set
      // selection or the merchant says it should — the reference's flag
      // defaulted true, which is how a forgotten field made a row silently
      // launchable.
      enabled: false,
      avgMonthlySearches: keyword.avgMonthlySearches,
      competition: keyword.competition,
      competitionIndex: keyword.competitionIndex,
      topOfPageBidLowMicros: keyword.topOfPageBidLowMicros,
      topOfPageBidHighMicros: keyword.topOfPageBidHighMicros,
      trend3m: keyword.trend3m,
      trendYoy: keyword.trendYoy,
      verdict: keyword.verdict,
      excludeReason: keyword.excludeReason,
      createdAt: now,
    })),
    // `ordered: false` so one duplicate does not abandon the rest. The unique
    // index is the backstop for a caller that skipped `prepareKeywords`.
    { ordered: false },
  ).catch((err: unknown) => {
    // A DUPLICATE MUST NOT FAIL THE WHOLE SAVE. `prepareKeywords` dedupes within
    // one request, but it cannot see the database — and the unique index is
    // `{workspaceId, pipelineId, text, matchType}`, which does NOT include the
    // source. So a keyword typed by hand that a CSV import already holds lands
    // here as E11000, and `insertMany` THROWS on it even with `ordered: false`
    // after inserting everything else.
    //
    // Treating that as a failure would 500 a manual save that had just written
    // most of its rows, and the merchant would be told nothing was added when
    // most of it was. The driver reports the partial success on the error;
    // reading it is the same thing `addNegatives` already does for the same
    // index-collision shape.
    //
    // The duplicate is SKIPPED, never overwritten: the existing row keeps its
    // verdict, score, group and enabled state, which is what makes adding
    // manual keywords additive rather than destructive.
    const partial = (err as { insertedDocs?: unknown[] }).insertedDocs;
    if (Array.isArray(partial)) return partial;
    throw err;
  });
  return inserted.length;
}

/** Replace the seed rows for one source. Never touches the keywords themselves. */
export async function replaceSeeds(
  workspaceId: string,
  pipelineId: string,
  source: KeywordSource,
  seeds: readonly string[],
): Promise<number> {
  await connectMongo();
  await Keyword.deleteMany(seedScope(workspaceId, pipelineId, source));
  if (seeds.length === 0) return 0;

  const now = new Date();
  const inserted = await Keyword.insertMany(
    seeds.map((text) => ({
      workspaceId,
      pipelineId,
      text,
      // A seed is not a bid, so its match type carries no meaning. `broad` is
      // stored because the field is required and broad is the widest, least
      // specific reading — and `enabled: false` plus `isSeed: true` mean nothing
      // will ever send it.
      matchType: "broad" as KeywordMatchType,
      source,
      isSeed: true,
      enabled: false,
      createdAt: now,
    })),
    { ordered: false },
  );
  return inserted.length;
}

/**
 * Claims a batch of unclassified rows for one worker.
 *
 * `findOneAndUpdate` in a loop rather than `updateMany`: the claim must be
 * ATOMIC PER ROW so two workers racing on the same pipeline cannot both take the
 * same keyword and pay to classify it twice. `updateMany` would set them all and
 * return a count, with no way to know WHICH rows this caller got.
 */
export async function claimKeywordsForAnalysis(
  workspaceId: string,
  pipelineId: string,
  limit: number,
): Promise<KeywordAttrs[]> {
  await connectMongo();
  const now = new Date();
  const claimed: KeywordAttrs[] = [];

  for (let i = 0; i < limit; i += 1) {
    const row = await Keyword.findOneAndUpdate(
      unclassifiedScope(workspaceId, pipelineId),
      { $set: { verdict: "processing", analysisClaimedAt: now } },
      { new: true, sort: { avgMonthlySearches: -1, _id: 1 } },
    ).lean<KeywordAttrs>();
    if (!row) break;
    claimed.push(row);
  }

  return claimed;
}

/**
 * Releases claims whose worker never came back, so the run can heal itself.
 *
 * Without this an interrupted run WEDGES: the rows stay `processing`, the claim
 * query skips them, and because a claimed row still counts as pending the run's
 * completion block never executes — no negatives, no budget refresh, no final
 * counts. The reference shipped exactly that and had to add a claim timestamp
 * afterwards.
 */
export async function releaseStaleClaims(
  workspaceId: string,
  pipelineId: string,
  staleMs = STALE_CLAIM_MS,
): Promise<number> {
  await connectMongo();
  const before = new Date(Date.now() - staleMs);
  const result = await Keyword.updateMany(
    staleClaimScope(workspaceId, pipelineId, before),
    { $unset: { verdict: "", analysisClaimedAt: "" } },
  );
  return result.modifiedCount ?? 0;
}

export interface ClassificationPatch {
  text: string;
  verdict: KeywordVerdict;
  excludeReason?: string | null;
  priorityScore?: number | null;
  priorityLabel?: KeywordPriority | null;
  matchType?: KeywordMatchType | null;
  funnelStage?: KeywordFunnelStage | null;
  adGroupName?: string | null;
}

/**
 * Writes a batch of verdicts back.
 *
 * `bulkWrite` because a batch is forty rows and forty round trips per batch, on
 * a run of several batches, is the difference between a responsive screen and a
 * timeout. Each operation is still individually tenant-scoped: the filter
 * carries `workspaceId`, so a wrong `pipelineId` cannot reach another Workspace's
 * row even in a bulk call.
 *
 * A NULL FIELD IS `$unset`, NOT `$set: null`. The model treats absent as "not
 * classified", and writing an explicit null would make a row that the classifier
 * gave no readable score for look like a row scored at nothing.
 */
export async function applyClassification(
  workspaceId: string,
  pipelineId: string,
  patches: readonly ClassificationPatch[],
): Promise<number> {
  await connectMongo();
  if (patches.length === 0) return 0;

  const operations = patches.map((patch) => {
    const set: Record<string, unknown> = { verdict: patch.verdict };
    const unset: Record<string, ""> = { analysisClaimedAt: "" };

    const assign = (key: string, value: unknown) => {
      if (value === null || value === undefined) unset[key] = "";
      else set[key] = value;
    };
    assign("excludeReason", patch.excludeReason);
    assign("priorityScore", patch.priorityScore);
    assign("priorityLabel", patch.priorityLabel);
    assign("funnelStage", patch.funnelStage);
    assign("adGroupName", patch.adGroupName);
    // ── THE MATCH TYPE IS DELIBERATELY NOT WRITTEN HERE ───────────────────
    //
    // Analysis decides what a keyword is WORTH — verdict, score, priority,
    // funnel stage, the reason, the ad group. It does not decide how the
    // keyword is TARGETED. That value is the merchant's: they pick it in the
    // manual entry card, and an imported row carries the import's placeholder
    // until they change it.
    //
    // THIS IS A DELIBERATE DIVERGENCE FROM THE REFERENCE, which writes
    // `c.match_type === "Phrase" ? "phrase" : "exact"` in its own analyze route
    // and so silently replaces whatever the merchant chose. That is defensible
    // there because the reference has no match-type control at all — every row
    // starts `exact` and the classifier is the only thing with an opinion. This
    // app DOES offer the choice, and a control whose value is overwritten by
    // the next Analyze run is worse than no control: the merchant sets Broad,
    // presses Analyze, and the table quietly reads Exact with nothing saying
    // why.
    //
    // `patch.matchType` is still PARSED from the model reply (see
    // `lib/keywords/analysis.ts`) rather than removed, because the prompt's
    // STEP 3 reasoning is worth keeping available — but it is advisory now, and
    // nothing persists it.

    return {
      updateOne: {
        filter: { workspaceId, pipelineId, text: patch.text },
        update: { $set: set, $unset: unset },
      },
    };
  });

  const result = await Keyword.bulkWrite(operations, { ordered: false });
  return result.modifiedCount ?? 0;
}

/**
 * Applies the launch-set selection.
 *
 * `enabled` and `verdict` are written TOGETHER, always, because they are allowed
 * to disagree exactly nowhere. The reference wrote only the flag and left the
 * verdict, so a ticked keyword's ad group went on reporting "0 included" for a
 * keyword that was in the campaign — see `verdictForInclusion`.
 */
export async function setKeywordInclusion(
  workspaceId: string,
  pipelineId: string,
  updates: readonly {
    _id: string;
    enabled: boolean;
    /**
     * `null` means LEAVE THE VERDICT AS IT IS.
     *
     * Load-bearing: `unclassifiedScope` selects rows by `verdict: null`, so
     * writing a verdict onto a never-analyzed row drops it out of the analysis
     * queue for good. A merchant's tick must be able to set `enabled` without
     * claiming the classifier reached a conclusion it never reached.
     */
    verdict: KeywordVerdict | null;
    excludeReason: string | null;
  }[],
): Promise<number> {
  await connectMongo();
  if (updates.length === 0) return 0;

  const result = await Keyword.bulkWrite(
    updates.map((update) => {
      const set: Record<string, unknown> = { enabled: update.enabled };
      if (update.verdict !== null) set.verdict = update.verdict;
      if (update.excludeReason) set.excludeReason = update.excludeReason;

      return {
        updateOne: {
          filter: { workspaceId, pipelineId, _id: update._id },
          update: update.excludeReason
            ? { $set: set }
            : { $set: set, $unset: { excludeReason: "" } },
        },
      };
    }),
    { ordered: false },
  );
  return result.modifiedCount ?? 0;
}

/** Assigns the planned ad group to each keyword. Ids are OURS, never Google's. */
export async function setKeywordAdGroups(
  workspaceId: string,
  pipelineId: string,
  assignments: readonly { _id: string; adGroupId: string | null; adGroupName: string | null }[],
): Promise<number> {
  await connectMongo();
  if (assignments.length === 0) return 0;

  const result = await Keyword.bulkWrite(
    assignments.map((assignment) => ({
      updateOne: {
        filter: { workspaceId, pipelineId, _id: assignment._id },
        update: {
          $set: {
            adGroupId: assignment.adGroupId,
            adGroupName: assignment.adGroupName,
          },
        },
      },
    })),
    { ordered: false },
  );
  return result.modifiedCount ?? 0;
}

/** The distinct ad-group names the classifier has already used on this pipeline. */
export async function existingAdGroupNames(
  workspaceId: string,
  pipelineId: string,
): Promise<string[]> {
  await connectMongo();
  const names = await Keyword.distinct("adGroupName", {
    workspaceId,
    pipelineId,
    adGroupName: { $nin: [null, ""] },
  });
  return (names as (string | null)[]).filter((name): name is string => Boolean(name));
}

/**
 * Removes the NAMED keywords, and only those.
 *
 * The merchant's "remove this row" action. Distinct from
 * `deleteAllKeywordsForPipeline` below, which is the cascade's hammer, and from
 * `replaceKeywordsForSource`, which swaps one research cohort wholesale: neither
 * can express "these four, which I have looked at and do not want".
 *
 * The id list is INSIDE the tenant filter rather than checked against it
 * afterwards, so an id belonging to another workspace matches nothing instead of
 * being caught by a comparison somebody could later forget to make.
 */
export async function deleteKeywordsByIds(
  workspaceId: string,
  pipelineId: string,
  ids: readonly string[],
): Promise<number> {
  await connectMongo();
  if (ids.length === 0) return 0;
  const result = await Keyword.deleteMany({
    workspaceId,
    pipelineId,
    _id: { $in: [...ids] },
  });
  return result.deletedCount ?? 0;
}

/**
 * EVERYTHING for this pipeline. Named so nobody reaches for it by accident.
 *
 * The scoped `replaceKeywordsForSource` is what a research run uses. This is for
 * deleting a pipeline and for the workspace cascade, where "everything" is
 * genuinely what is meant.
 */
export async function deleteAllKeywordsForPipeline(
  workspaceId: string,
  pipelineId: string,
): Promise<number> {
  await connectMongo();
  const result = await Keyword.deleteMany({ workspaceId, pipelineId });
  return result.deletedCount ?? 0;
}

export async function deleteKeywordsForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const result = await Keyword.deleteMany({ workspaceId });
  return result.deletedCount ?? 0;
}

// ── ad copy ─────────────────────────────────────────────────────────────────

export async function findAdCopy(
  workspaceId: string,
  pipelineId: string,
): Promise<AdCopyAttrs | null> {
  await connectMongo();
  return AdCopy.findOne({ workspaceId, pipelineId }).lean<AdCopyAttrs>();
}

/**
 * Upsert this pipeline's copy.
 *
 * `editedHeadlineIndexes` is PRESERVED across an upsert unless the caller passes
 * one, so a regeneration cannot silently discard the record of what a human
 * edited — that record is what stops the next regeneration overwriting their
 * work.
 */
export async function upsertAdCopy(
  workspaceId: string,
  pipelineId: string,
  input: {
    headlines: readonly string[];
    descriptions: readonly string[];
    /** Local store visits only. Omitted leaves the stored value alone. */
    longHeadlines?: readonly string[];
    editedHeadlineIndexes?: readonly number[];
    editedDescriptionIndexes?: readonly number[];
    groundedness?: {
      verdict: "grounded" | "flagged" | "blocked" | "unknown";
      claimsChecked: number;
      claimsBlocked: number;
      checkedAt?: Date;
    };
  },
): Promise<AdCopyAttrs | null> {
  await connectMongo();
  const now = new Date();

  const set: Record<string, unknown> = {
    headlines: [...input.headlines],
    descriptions: [...input.descriptions],
    updatedAt: now,
  };
  if (input.longHeadlines) set.longHeadlines = [...input.longHeadlines];
  if (input.editedHeadlineIndexes) set.editedHeadlineIndexes = [...input.editedHeadlineIndexes];
  if (input.editedDescriptionIndexes) {
    set.editedDescriptionIndexes = [...input.editedDescriptionIndexes];
  }
  if (input.groundedness) set.groundedness = input.groundedness;

  return AdCopy.findOneAndUpdate(
    { workspaceId, pipelineId },
    { $set: set, $setOnInsert: { workspaceId, pipelineId, createdAt: now } },
    { new: true, upsert: true },
  ).lean<AdCopyAttrs>();
}

/**
 * The result of a policy review, written onto the copy it describes.
 *
 * SEPARATE FROM `upsertAdCopy` ON PURPOSE. A merchant editing a headline must
 * not inherit a verdict about text the model produced — stamping one would be
 * claiming a review that never ran — so the editor's write path cannot reach
 * these fields, and this one cannot reach the text.
 *
 * `policyIssues` and the rest go through `toSetUnset`, so a run that CLEARS a
 * previous run's findings actually clears them. `{ $set: { field: undefined } }`
 * is silently ignored by Mongo, which is how a fixed issue outlives the run that
 * fixed it.
 */
export async function saveAdCopyPolicy(
  workspaceId: string,
  pipelineId: string,
  policy: {
    policyStatus: string;
    policyIssues?: readonly unknown[] | null;
    policyAttempts: number;
    policySummary?: string | null;
    policyQualityRating?: string | null;
    policyQualityReasoning?: string | null;
    policyPerformanceChecks?: readonly unknown[] | null;
    policyHistory?: readonly unknown[] | null;
    policyCheckedAt?: Date | null;
  },
): Promise<AdCopyAttrs | null> {
  await connectMongo();

  const { $set, $unset } = toSetUnset({
    policyStatus: policy.policyStatus,
    // An empty list is a CLEARED list, not an absent one — `toSetUnset` turns
    // the null into `$unset`, so last run's findings do not survive this one.
    policyIssues: policy.policyIssues && policy.policyIssues.length > 0 ? [...policy.policyIssues] : null,
    policyAttempts: policy.policyAttempts,
    policySummary: policy.policySummary ?? null,
    policyQualityRating: policy.policyQualityRating ?? null,
    policyQualityReasoning: policy.policyQualityReasoning ?? null,
    policyPerformanceChecks:
      policy.policyPerformanceChecks && policy.policyPerformanceChecks.length > 0
        ? [...policy.policyPerformanceChecks]
        : null,
    policyHistory: policy.policyHistory && policy.policyHistory.length > 0 ? [...policy.policyHistory] : null,
    policyCheckedAt: policy.policyCheckedAt ?? null,
    updatedAt: new Date(),
  });

  return AdCopy.findOneAndUpdate(
    { workspaceId, pipelineId },
    { ...($set ? { $set } : {}), ...($unset ? { $unset } : {}) },
    { new: true },
  ).lean<AdCopyAttrs>();
}

/**
 * Store the verdict on the campaign's EXTENSIONS, with the fingerprint of the
 * assets it judged.
 *
 * ── THIS ONE UPSERTS, AND `saveAdCopyPolicy` DOES NOT ──
 *
 * A verdict about the RSA must never create an `ad_copy` row, because a row
 * with a verdict and no copy is a contradiction. Assets are different: they are
 * campaign-wide and live in their own collection, so a GROUP-BASED campaign can
 * legitimately have approved extensions and no campaign-level RSA at all. This
 * document is simply the one place that exists once per campaign, and the row
 * it creates carries empty headlines — which is what a group-based campaign's
 * `ad_copy` looks like by design.
 */
export async function saveAdCopyAssetPolicy(
  workspaceId: string,
  pipelineId: string,
  policy: {
    assetPolicyStatus: string;
    assetPolicyIssues?: readonly unknown[] | null;
    assetPolicySummary?: string | null;
    assetPolicyCheckedAt?: Date | null;
    /** The fingerprint of the assets this verdict describes. */
    assetReviewFingerprint: string;
  },
): Promise<AdCopyAttrs | null> {
  await connectMongo();
  const now = new Date();

  const { $set, $unset } = toSetUnset({
    assetPolicyStatus: policy.assetPolicyStatus,
    assetPolicyIssues:
      policy.assetPolicyIssues && policy.assetPolicyIssues.length > 0
        ? [...policy.assetPolicyIssues]
        : null,
    assetPolicySummary: policy.assetPolicySummary ?? null,
    assetPolicyCheckedAt: policy.assetPolicyCheckedAt ?? null,
    assetReviewFingerprint: policy.assetReviewFingerprint,
    updatedAt: now,
  });

  return AdCopy.findOneAndUpdate(
    { workspaceId, pipelineId },
    {
      ...($set ? { $set } : {}),
      ...($unset ? { $unset } : {}),
      $setOnInsert: { workspaceId, pipelineId, createdAt: now },
    },
    { new: true, upsert: true },
  ).lean<AdCopyAttrs>();
}

export async function deleteAdCopyForPipeline(
  workspaceId: string,
  pipelineId: string,
): Promise<number> {
  await connectMongo();
  const result = await AdCopy.deleteMany({ workspaceId, pipelineId });
  return result.deletedCount ?? 0;
}

export async function deleteAdCopyForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const result = await AdCopy.deleteMany({ workspaceId });
  return result.deletedCount ?? 0;
}
