import { connectMongo } from "../mongo";
import { AdGroupCopy, type AdGroupCopyAttrs } from "../models";

// ─────────────────────────────────────────────────────────────────────────────
// PER-AD-GROUP AD COPY. One row per `{workspaceId, pipelineId, adGroupId}`.
//
// Separate from `campaign-build.ts`'s `AdCopy` functions on purpose: the two
// collections answer different questions ("what does this campaign say" versus
// "what does this ad group say"), they are read by different screens, and
// keeping them apart is what stops a future edit reaching for the wrong one.
//
// ── THE AD GROUP ID IS PART OF THE FILTER, NEVER CHECKED AFTERWARDS ──
//
// Every function takes `workspaceId` first and every query filters on all three
// ids together. A row belonging to another tenant, another campaign or another
// ad group does not match — it is not fetched and then compared, which is the
// pattern tenancy invariant 3 exists to forbid. The unique index makes the same
// statement at the database.
//
// ── THIS MODULE DOES NOT WRITE A POLICY VERDICT ──
//
// The policy fields and `reviewFingerprint` exist on the model, and nothing here
// sets them: per-group review is its own phase, and a writer with no caller is
// the dead code this project has twice recorded regretting. The one thing these
// functions must NOT do is clear them on a save — see `upsertAdGroupCopy`.
// ─────────────────────────────────────────────────────────────────────────────

/** Every ad group's copy for one campaign, for a screen that renders them all. */
export async function listAdGroupCopy(
  workspaceId: string,
  pipelineId: string,
): Promise<AdGroupCopyAttrs[]> {
  await connectMongo();
  return AdGroupCopy.find({ workspaceId, pipelineId })
    .sort({ adGroupId: 1 })
    .lean<AdGroupCopyAttrs[]>();
}

export async function findAdGroupCopy(
  workspaceId: string,
  pipelineId: string,
  adGroupId: string,
): Promise<AdGroupCopyAttrs | null> {
  await connectMongo();
  return AdGroupCopy.findOne({ workspaceId, pipelineId, adGroupId }).lean<AdGroupCopyAttrs>();
}

/**
 * Write one ad group's copy, creating the row if this is its first.
 *
 * ── THE STORED VERDICT IS LEFT EXACTLY WHERE IT IS ──
 *
 * A save does not touch `policyStatus`, `policyIssues` or `reviewFingerprint`,
 * and that is deliberate rather than an omission. Clearing them would destroy
 * the record of what was last reviewed and WHICH TEXT it described — which is
 * the only thing that can later prove the verdict no longer applies. The
 * fingerprint comparison is what reports a stale review; erasing the evidence
 * would replace a knowable "out of date" with an indistinguishable "never
 * reviewed". `campaign-build.ts:upsertAdCopy` already makes the same choice for
 * campaign-level copy.
 */
export async function upsertAdGroupCopy(
  workspaceId: string,
  pipelineId: string,
  adGroupId: string,
  input: {
    headlines: readonly string[];
    descriptions: readonly string[];
    editedHeadlineIndexes?: readonly number[];
    editedDescriptionIndexes?: readonly number[];
    groundedness?: {
      verdict: "grounded" | "flagged" | "blocked" | "unknown";
      claimsChecked: number;
      claimsBlocked: number;
      checkedAt?: Date;
    };
  },
): Promise<AdGroupCopyAttrs | null> {
  await connectMongo();
  const now = new Date();

  const set: Record<string, unknown> = {
    headlines: [...input.headlines],
    descriptions: [...input.descriptions],
    updatedAt: now,
  };
  if (input.editedHeadlineIndexes) set.editedHeadlineIndexes = [...input.editedHeadlineIndexes];
  if (input.editedDescriptionIndexes) {
    set.editedDescriptionIndexes = [...input.editedDescriptionIndexes];
  }
  if (input.groundedness) set.groundedness = input.groundedness;

  return AdGroupCopy.findOneAndUpdate(
    { workspaceId, pipelineId, adGroupId },
    {
      $set: set,
      $setOnInsert: { workspaceId, pipelineId, adGroupId, createdAt: now },
    },
    { new: true, upsert: true },
  ).lean<AdGroupCopyAttrs>();
}

/**
 * Store the verdict a generation run produced, with the fingerprint of the
 * text it judged.
 *
 * ── THE FINGERPRINT IS OF THE REVIEWED TEXT, NOT THE SAVED TEXT ──
 *
 * The caller passes what the REVIEWER saw. If the saved copy is the same, a
 * later `reviewFreshness` reads `current`; if a human's edited line was merged
 * back in afterwards, the two differ and it reads `stale` — which is the
 * truth, because nothing reviewed that line. Fingerprinting the saved text
 * instead would make the row claim a verdict covering text no reviewer ever
 * saw, and the mechanism would be worth nothing.
 *
 * Separate from `upsertAdGroupCopy` on purpose: the copy write must succeed
 * before a verdict is attached to it, and a verdict must never create a row
 * that has no copy — `upsert: false`, so it updates or does nothing.
 */
export async function saveAdGroupCopyPolicy(
  workspaceId: string,
  pipelineId: string,
  adGroupId: string,
  policy: {
    policyStatus: string;
    policyIssues?: readonly {
      field: string;
      index: number;
      text: string;
      reason: string;
      severity: string;
    }[];
    policyAttempts?: number;
    policySummary?: string;
    policyQualityRating?: string;
    policyQualityReasoning?: string;
    policyPerformanceChecks?: readonly { check: string; passed: boolean; note: string }[];
    policyHistory?: unknown;
    policyCheckedAt?: Date | null;
    /** The fingerprint of the text this verdict describes. */
    reviewFingerprint: string;
  },
): Promise<AdGroupCopyAttrs | null> {
  await connectMongo();

  return AdGroupCopy.findOneAndUpdate(
    { workspaceId, pipelineId, adGroupId },
    {
      $set: {
        policyStatus: policy.policyStatus,
        policyIssues: policy.policyIssues ? [...policy.policyIssues] : [],
        policyAttempts: policy.policyAttempts ?? 0,
        policySummary: policy.policySummary ?? "",
        policyQualityRating: policy.policyQualityRating ?? "",
        policyQualityReasoning: policy.policyQualityReasoning ?? "",
        policyPerformanceChecks: policy.policyPerformanceChecks
          ? [...policy.policyPerformanceChecks]
          : [],
        policyHistory: policy.policyHistory,
        policyCheckedAt: policy.policyCheckedAt ?? null,
        reviewFingerprint: policy.reviewFingerprint,
        updatedAt: new Date(),
      },
    },
    { new: true },
  ).lean<AdGroupCopyAttrs>();
}

/**
 * Remove the copy of ad groups that are no longer in the plan.
 *
 * BY ID, never by name: a renamed group keeps its id and must keep its copy,
 * and a name is not an identity here (see `AdGroupCopy`'s header). Called by
 * `replaceAdGroupPlan`, which is the one place a planned group is removed.
 */
export async function deleteAdGroupCopyForGroupIds(
  workspaceId: string,
  pipelineId: string,
  adGroupIds: readonly string[],
): Promise<number> {
  await connectMongo();
  if (adGroupIds.length === 0) return 0;
  const result = await AdGroupCopy.deleteMany({
    workspaceId,
    pipelineId,
    adGroupId: { $in: [...adGroupIds] },
  });
  return result.deletedCount ?? 0;
}

/** Remove one ad group's copy — used when the group itself is gone. */
export async function deleteAdGroupCopy(
  workspaceId: string,
  pipelineId: string,
  adGroupId: string,
): Promise<number> {
  await connectMongo();
  const result = await AdGroupCopy.deleteMany({ workspaceId, pipelineId, adGroupId });
  return result.deletedCount ?? 0;
}

export async function deleteAdGroupCopyForPipeline(
  workspaceId: string,
  pipelineId: string,
): Promise<number> {
  await connectMongo();
  const result = await AdGroupCopy.deleteMany({ workspaceId, pipelineId });
  return result.deletedCount ?? 0;
}

export async function deleteAdGroupCopyForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const result = await AdGroupCopy.deleteMany({ workspaceId });
  return result.deletedCount ?? 0;
}
