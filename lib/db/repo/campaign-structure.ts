import { connectMongo } from "../mongo";
import { toSetUnset } from "../update";
import { deleteAdGroupCopyForGroupIds } from "./ad-group-copy";
import {
  NegativeKeyword,
  PipelineAdGroup,
  AdAsset,
  type NegativeKeywordAttrs,
  type PipelineAdGroupAttrs,
  type AdAssetAttrs,
} from "../models";
import type {
  AdAssetKind,
  KeywordMatchType,
  ListingDimension,
  NegativeLevel,
  NegativeSource,
} from "../../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// The three collections that describe a campaign's STRUCTURE before it launches:
// its planned ad groups, its negative keywords, and its ad extensions.
//
// Separate from `campaign-build.ts` (keywords and copy) because the two are read
// at different moments and by different screens, and because a single repository
// module holding six collections is one nobody reads before editing.
//
// Workspace-scoped on every query, without exception, and the tenant clause is
// in the filter rather than added by a caller.
//
// ── ONE RULE RUNS THROUGH ALL THREE ──
//
// A row here is something WE INTEND TO CREATE. Nothing in this file holds a
// Google id, a Google-authored value, or anything read back from a merchant's
// account — those live on `Campaign`, `CampaignAdGroup` and `CampaignAd`, which
// only ever describe things that already exist on the account. Keeping the plan
// and the reality in different collections is what makes "what will this launch
// do?" and "what did this launch do?" two answerable questions instead of one
// ambiguous one.
// ─────────────────────────────────────────────────────────────────────────────

// ── planned ad groups ────────────────────────────────────────────────────────

export interface AdGroupInput {
  name: string;
  position?: number;
  finalUrl?: string | null;
  budgetShareMicros?: number;
  listingDimension?: ListingDimension;
  listingValue?: string;
  cpcBidMicros?: number;
}

export async function listAdGroupPlan(
  workspaceId: string,
  pipelineId: string,
): Promise<PipelineAdGroupAttrs[]> {
  await connectMongo();
  return PipelineAdGroup.find({ workspaceId, pipelineId })
    .sort({ position: 1, _id: 1 })
    .lean<PipelineAdGroupAttrs[]>();
}

/**
 * Replaces the whole plan for this pipeline, KEEPING THE `_id` OF EVERY GROUP
 * THAT SURVIVES IT.
 *
 * WHOLE, and unlike the keyword sources that is right: ad groups are not four
 * independent research runs, they are one structure, and a partial replacement
 * would leave groups from a previous plan holding keywords the new plan has
 * reassigned. The keyword rows' `adGroupId` values are re-pointed by
 * `setKeywordAdGroups` immediately afterwards, from the ids this returns.
 *
 * ── WHY THIS IS AN UPSERT AND NOT A DELETE-AND-REINSERT ──
 *
 * It was `deleteMany` + `insertMany`, which minted a NEW `_id` for every group
 * on every save — including groups whose name, keywords and settings had not
 * changed at all. Nothing referenced those ids durably, so nothing broke; the
 * first thing that does will break silently, because the group is still on
 * screen under the same name while the row it used to be is gone.
 *
 * Identity is therefore the NAME within the pipeline, which is what the unique
 * index has always said it is. A name still in the plan keeps its row and its
 * id; a name that is new gets a row; a name that is gone is deleted.
 *
 * A RENAME IS STILL A DELETE PLUS AN INSERT, deliberately — the same semantics
 * as before. `updateAdGroupPlan` is the operation that renames a group in
 * place; a plan submitted here that no longer contains the old name is not
 * saying "this was renamed", it is saying "this group is not in my plan".
 *
 * ── THE ORDER IS CHOSEN FOR THE FAILURE, NOT THE SUCCESS ──
 *
 * Upserts first, removals second, and NOT a transaction per the standing rule.
 * A crash between the two leaves a group the new plan does not name: visible
 * (the planner reports the mismatch) and repaired by a re-save. The other order
 * leaves a submitted group missing and its keywords pointing at nothing, which
 * is the same hole the old delete-first version had.
 */
export async function replaceAdGroupPlan(
  workspaceId: string,
  pipelineId: string,
  groups: readonly AdGroupInput[],
): Promise<PipelineAdGroupAttrs[]> {
  await connectMongo();

  const names = groups.map((group) => group.name);

  // REFUSED BEFORE ANYTHING IS TOUCHED. A planner proposing two groups with one
  // name is a bug upstream, and the old version discovered it from the unique
  // index — i.e. AFTER its `deleteMany` had already emptied the plan, so a
  // duplicate name both failed and wiped the pipeline's existing ad groups.
  // Upserting would be worse still: the two would silently collapse into one
  // row and the plan would report itself complete.
  const duplicate = names.find((name, index) => names.indexOf(name) !== index);
  if (duplicate !== undefined) {
    throw new Error(
      `This plan contains two ad groups named "${duplicate}". Ad group names must be unique ` +
        "within a campaign — Google refuses a duplicate, and nothing was saved.",
    );
  }

  const now = new Date();

  if (groups.length > 0) {
    await PipelineAdGroup.bulkWrite(
      groups.map((group, index) => {
        // An optional field the plan OMITS is cleared rather than left behind.
        // Under the old delete-and-reinsert it was simply absent from the new
        // row; an upsert that only ever `$set`s would silently keep a bid or a
        // listing value the merchant had removed.
        const { $set: cleared = {}, $unset } = toSetUnset({
          budgetShareMicros: group.budgetShareMicros ?? null,
          listingDimension: group.listingDimension ?? null,
          listingValue: group.listingValue ?? null,
          cpcBidMicros: group.cpcBidMicros ?? null,
        });

        return {
          updateOne: {
            filter: { workspaceId, pipelineId, name: group.name },
            update: {
              $set: {
                ...cleared,
                position: group.position ?? index,
                // `finalUrl` is nullable-on-purpose rather than absent, exactly
                // as in `updateAdGroupPlan`: null means "fall back to the
                // campaign's own landing page", which is a choice worth storing.
                finalUrl: group.finalUrl ?? null,
                updatedAt: now,
              },
              // The id is generated HERE rather than left to the schema default,
              // because an upsert's insert is performed by Mongo from the filter
              // plus these operators — the model's `default` never runs.
              $setOnInsert: { _id: crypto.randomUUID(), createdAt: now },
              ...($unset ? { $unset } : {}),
            },
            upsert: true,
          },
        };
      }),
      { ordered: false },
    );
  }

  // ── REMOVALS, AND THE COPY THAT BELONGED TO THEM ────────────────────────
  //
  // Resolved BEFORE the delete, because the ids are the only handle on the copy
  // rows and they are gone once the groups are. `$nin: []` matches every row,
  // so an empty plan clears the pipeline.
  //
  // Ad groups first, their copy second. Not a transaction: a crash between the
  // two leaves an ad-group-copy row nothing addresses, which is invisible dead
  // weight the pipeline cascade removes anyway. The other order would leave a
  // group still IN the plan whose copy had vanished, which is visible data loss
  // a merchant would have to notice and redo.
  const removed = await PipelineAdGroup.find({
    workspaceId,
    pipelineId,
    name: { $nin: names },
  })
    .select({ _id: 1 })
    .lean<{ _id: string }[]>();

  await PipelineAdGroup.deleteMany({ workspaceId, pipelineId, name: { $nin: names } });

  if (removed.length > 0) {
    await deleteAdGroupCopyForGroupIds(
      workspaceId,
      pipelineId,
      removed.map((row) => String(row._id)),
    );
  }

  // Read back rather than assembled from the write: the ids of the rows that
  // survived are not in the bulk result, and `listAdGroupPlan` is already the
  // one definition of plan order.
  return listAdGroupPlan(workspaceId, pipelineId);
}

/**
 * Renames or re-points ONE planned ad group.
 *
 * A rename is a real edit a merchant makes — the planner's names come from a
 * model and are frequently improvable — and it must not require re-planning,
 * which would discard every other edit they had made. The unique index refuses a
 * name collision, which is Google's own rule enforced here first.
 */
export async function updateAdGroupPlan(
  workspaceId: string,
  pipelineId: string,
  adGroupId: string,
  patch: {
    name?: string;
    finalUrl?: string | null;
    position?: number;
    budgetShareMicros?: number | null;
    cpcBidMicros?: number | null;
    listingDimension?: ListingDimension;
    listingValue?: string | null;
  },
): Promise<PipelineAdGroupAttrs | null> {
  await connectMongo();

  const set: Record<string, unknown> = { updatedAt: new Date() };
  const unset: Record<string, ""> = {};
  const assign = (key: string, value: unknown) => {
    if (value === undefined) return;
    if (value === null) unset[key] = "";
    else set[key] = value;
  };

  if (patch.name !== undefined) set.name = patch.name;
  if (patch.position !== undefined) set.position = patch.position;
  // `finalUrl` is nullable-on-purpose rather than absent: null means "fall back
  // to the campaign's own landing page", which is a choice, so it is stored as a
  // value rather than unset.
  if (patch.finalUrl !== undefined) set.finalUrl = patch.finalUrl;
  assign("budgetShareMicros", patch.budgetShareMicros);
  assign("cpcBidMicros", patch.cpcBidMicros);
  assign("listingDimension", patch.listingDimension);
  assign("listingValue", patch.listingValue);

  return PipelineAdGroup.findOneAndUpdate(
    { workspaceId, pipelineId, _id: adGroupId },
    Object.keys(unset).length > 0 ? { $set: set, $unset: unset } : { $set: set },
    { new: true },
  ).lean<PipelineAdGroupAttrs>();
}

export async function deleteAdGroupPlanForPipeline(
  workspaceId: string,
  pipelineId: string,
): Promise<number> {
  await connectMongo();
  const result = await PipelineAdGroup.deleteMany({ workspaceId, pipelineId });
  return result.deletedCount ?? 0;
}

export async function deleteAdGroupPlanForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const result = await PipelineAdGroup.deleteMany({ workspaceId });
  return result.deletedCount ?? 0;
}

// ── negative keywords ────────────────────────────────────────────────────────

export interface NegativeInputRow {
  text: string;
  matchType: KeywordMatchType;
  level: NegativeLevel;
  adGroupId?: string | null;
  source: NegativeSource;
  reason?: string;
}

export async function listNegatives(
  workspaceId: string,
  pipelineId: string,
): Promise<NegativeKeywordAttrs[]> {
  await connectMongo();
  return NegativeKeyword.find({ workspaceId, pipelineId })
    .sort({ level: 1, createdAt: 1 })
    .lean<NegativeKeywordAttrs[]>();
}

/**
 * Adds negatives, skipping any that already exist.
 *
 * APPEND, NOT REPLACE, and that is the opposite choice from the keyword sources
 * — deliberately. A negative is a merchant's standing decision about traffic
 * they do not want, accumulated over the life of a campaign as they see what
 * arrives. Replacing the set on each generation run would silently undo every
 * exclusion they had added by hand, and the cost of that is invisible: the
 * campaign simply starts matching wrong queries again, with nothing to show why.
 *
 * `ordered: false` plus the unique index means a duplicate is skipped rather
 * than abandoning the rest — and the caller is told how many landed, because a
 * merchant who added twelve and sees "9 added" can go and look at the other
 * three.
 *
 * THE SELF-BLOCKING CHECK IS NOT HERE. It needs the campaign's own keywords and
 * the merchant's product titles, which are a read this repository has no business
 * doing on the caller's behalf. `filterSelfBlocking` runs first, in the route,
 * and this function stores what survived it.
 */
export async function addNegatives(
  workspaceId: string,
  pipelineId: string,
  negatives: readonly NegativeInputRow[],
): Promise<{ added: number; skipped: number }> {
  await connectMongo();
  if (negatives.length === 0) return { added: 0, skipped: 0 };

  const now = new Date();
  const docs = negatives.map((negative) => ({
    workspaceId,
    pipelineId,
    text: negative.text,
    matchType: negative.matchType,
    level: negative.level,
    // A row with `level: "ad_group"` and no id is a row nothing can send, so it
    // is normalized here rather than allowed to fail at the mutate. The plan
    // builder refuses one too — two checks, because this one cannot explain and
    // that one can.
    adGroupId: negative.level === "ad_group" ? (negative.adGroupId ?? null) : null,
    source: negative.source,
    reason: negative.reason,
    createdAt: now,
  }));

  try {
    const inserted = await NegativeKeyword.insertMany(docs, { ordered: false });
    return { added: inserted.length, skipped: docs.length - inserted.length };
  } catch (err) {
    // `insertMany` with `ordered: false` THROWS on a duplicate even though it
    // inserted everything else, and the count of what did land is on the error.
    // Reading it is not a workaround — it is how the driver reports a partial
    // success, and treating it as a total failure would tell a merchant nothing
    // was added when most of it was.
    const inserted = (err as { insertedDocs?: unknown[] }).insertedDocs?.length;
    if (typeof inserted === "number") {
      return { added: inserted, skipped: docs.length - inserted };
    }
    throw err;
  }
}

/**
 * Edit one stored negative. Scoped by `{_id, workspaceId, pipelineId}`.
 *
 * ALL THREE IN THE FILTER, not just the id. A document id is never an
 * authorization check (tenancy invariant 3), and here it would be the only
 * thing standing between one workspace and another's blocked traffic. Returns
 * null for "not yours or not there" — the same answer for both, so the route
 * cannot be used to probe which ids exist.
 *
 * The CALLER validates the new text. This writes what it is given, exactly as
 * `addNegatives` does, so there is one place the self-blocking firewall runs
 * rather than two that could disagree.
 */
export async function updateNegative(
  workspaceId: string,
  pipelineId: string,
  negativeId: string,
  changes: {
    text: string;
    matchType: NegativeInputRow["matchType"];
    level: NegativeInputRow["level"];
    adGroupId: string | null;
    reason?: string | null;
  },
): Promise<NegativeKeywordAttrs | null> {
  await connectMongo();
  return NegativeKeyword.findOneAndUpdate(
    { _id: negativeId, workspaceId, pipelineId },
    toSetUnset({
      text: changes.text,
      matchType: changes.matchType,
      level: changes.level,
      adGroupId: changes.adGroupId,
      reason: changes.reason ?? null,
      // An edited negative is the MERCHANT'S decision, whatever proposed the
      // original. Leaving it `generated` would keep presenting their own words
      // back to them as a suggestion.
      source: "manual" as const,
    }),
    { new: true },
  ).lean<NegativeKeywordAttrs>();
}

export async function removeNegative(
  workspaceId: string,
  pipelineId: string,
  negativeId: string,
): Promise<boolean> {
  await connectMongo();
  const result = await NegativeKeyword.deleteOne({
    workspaceId,
    pipelineId,
    _id: negativeId,
  });
  return (result.deletedCount ?? 0) > 0;
}

export async function deleteNegativesForPipeline(
  workspaceId: string,
  pipelineId: string,
): Promise<number> {
  await connectMongo();
  const result = await NegativeKeyword.deleteMany({ workspaceId, pipelineId });
  return result.deletedCount ?? 0;
}

export async function deleteNegativesForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const result = await NegativeKeyword.deleteMany({ workspaceId });
  return result.deletedCount ?? 0;
}

// ── ad assets: sitelinks, callouts, structured snippets ─────────────────────

export interface AdAssetInput {
  kind: AdAssetKind;
  position?: number;
  approved?: boolean;
  linkText?: string;
  description1?: string;
  description2?: string;
  finalUrl?: string;
  calloutText?: string;
  snippetHeader?: string;
  snippetValues?: readonly string[];
}

export async function listAdAssets(
  workspaceId: string,
  pipelineId: string,
): Promise<AdAssetAttrs[]> {
  await connectMongo();
  return AdAsset.find({ workspaceId, pipelineId })
    .sort({ kind: 1, position: 1, _id: 1 })
    .lean<AdAssetAttrs[]>();
}

/** Only the assets a human has approved. The launch builder reads this one. */
export async function listApprovedAdAssets(
  workspaceId: string,
  pipelineId: string,
): Promise<AdAssetAttrs[]> {
  await connectMongo();
  return AdAsset.find({ workspaceId, pipelineId, approved: true })
    .sort({ kind: 1, position: 1, _id: 1 })
    .lean<AdAssetAttrs[]>();
}

/**
 * Replaces the GENERATED, UNEDITED assets of one kind.
 *
 * Three things survive a regeneration and each for its own reason:
 *
 *   • an EDITED asset, because a human wrote that text and regenerating over it
 *     would discard their work with no record it existed;
 *   • an APPROVED asset, because approval is a decision about a specific string
 *     and silently swapping the string underneath it would carry the approval
 *     onto text nobody approved;
 *   • assets of every OTHER kind, because regenerating sitelinks is not a
 *     request to regenerate callouts.
 *
 * The reference generates and attaches in one step with no approval state at
 * all, which is how a sitelink pointing at a page discovered during a crawl —
 * and since removed — reached a live campaign.
 */
export async function replaceGeneratedAssets(
  workspaceId: string,
  pipelineId: string,
  kind: AdAssetKind,
  assets: readonly AdAssetInput[],
): Promise<number> {
  await connectMongo();

  await AdAsset.deleteMany({
    workspaceId,
    pipelineId,
    kind,
    edited: false,
    approved: false,
  });
  if (assets.length === 0) return 0;

  const kept = await AdAsset.countDocuments({ workspaceId, pipelineId, kind });
  const now = new Date();
  const inserted = await AdAsset.insertMany(
    assets.map((asset, index) => ({
      workspaceId,
      pipelineId,
      kind,
      position: asset.position ?? kept + index,
      // GENERATED ASSETS ARE NOT APPROVED. Nothing is attached because it exists.
      approved: asset.approved === true,
      edited: false,
      linkText: asset.linkText,
      description1: asset.description1,
      description2: asset.description2,
      finalUrl: asset.finalUrl,
      calloutText: asset.calloutText,
      snippetHeader: asset.snippetHeader,
      snippetValues: asset.snippetValues ? [...asset.snippetValues] : undefined,
      createdAt: now,
      updatedAt: now,
    })),
    { ordered: false },
  );
  return inserted.length;
}

/**
 * Adds ONE asset, at the end of its kind.
 *
 * Separate from `replaceGeneratedAssets` because the two mean different things:
 * that one is "here is the new generated set for this kind", this one is "add
 * this to what is already there". A single-asset add expressed as a replacement
 * would wipe the merchant's other rows of that kind — the shape of bug that
 * looks like a successful save.
 *
 * `edited` is the caller's to set: a human's hand-typed asset is theirs and must
 * survive the next regeneration, while a one-at-a-time AI suggestion is not.
 */
export async function addAdAsset(
  workspaceId: string,
  pipelineId: string,
  input: AdAssetInput & { edited?: boolean },
): Promise<AdAssetAttrs> {
  await connectMongo();

  const existing = await AdAsset.countDocuments({ workspaceId, pipelineId, kind: input.kind });
  const now = new Date();

  const created = await AdAsset.create({
    workspaceId,
    pipelineId,
    kind: input.kind,
    position: input.position ?? existing,
    // NOT APPROVED BY DEFAULT, whoever added it. Approval is a separate,
    // explicit decision — nothing is attached because it exists.
    approved: input.approved === true,
    edited: input.edited === true,
    linkText: input.linkText,
    description1: input.description1,
    description2: input.description2,
    finalUrl: input.finalUrl,
    calloutText: input.calloutText,
    snippetHeader: input.snippetHeader,
    snippetValues: input.snippetValues ? [...input.snippetValues] : undefined,
    createdAt: now,
    updatedAt: now,
  });

  return created.toObject() as AdAssetAttrs;
}

/**
 * Edits one asset.
 *
 * Any content change sets `edited: true`, which is what protects it from the next
 * regeneration. Approving or unapproving does NOT set it — that is a decision
 * about the text, not a change to it, and marking it edited would freeze a
 * generated asset the merchant merely ticked.
 */
export async function updateAdAsset(
  workspaceId: string,
  pipelineId: string,
  assetId: string,
  patch: Partial<Omit<AdAssetInput, "kind">> & { approved?: boolean },
): Promise<AdAssetAttrs | null> {
  await connectMongo();

  const contentKeys = [
    "linkText",
    "description1",
    "description2",
    "finalUrl",
    "calloutText",
    "snippetHeader",
    "snippetValues",
  ] as const;

  const set: Record<string, unknown> = { updatedAt: new Date() };
  let contentChanged = false;
  for (const key of contentKeys) {
    const value = patch[key];
    if (value === undefined) continue;
    set[key] = Array.isArray(value) ? [...value] : value;
    contentChanged = true;
  }
  if (patch.position !== undefined) set.position = patch.position;
  if (patch.approved !== undefined) set.approved = patch.approved;
  if (contentChanged) set.edited = true;

  return AdAsset.findOneAndUpdate(
    { workspaceId, pipelineId, _id: assetId },
    { $set: set },
    { new: true },
  ).lean<AdAssetAttrs>();
}

export async function deleteAdAsset(
  workspaceId: string,
  pipelineId: string,
  assetId: string,
): Promise<boolean> {
  await connectMongo();
  const result = await AdAsset.deleteOne({ workspaceId, pipelineId, _id: assetId });
  return (result.deletedCount ?? 0) > 0;
}

export async function deleteAdAssetsForPipeline(
  workspaceId: string,
  pipelineId: string,
): Promise<number> {
  await connectMongo();
  const result = await AdAsset.deleteMany({ workspaceId, pipelineId });
  return result.deletedCount ?? 0;
}

export async function deleteAdAssetsForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const result = await AdAsset.deleteMany({ workspaceId });
  return result.deletedCount ?? 0;
}
