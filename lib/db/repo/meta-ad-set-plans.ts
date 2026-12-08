import { connectMongo } from "../mongo";
import { MetaAdSetPlan, type MetaAdSetPlanAttrs } from "../models";
import type { MetaGenderTarget, MetaPlacementMode } from "../../domain/vocabulary";
import { toSetUnset } from "../update";

// ─────────────────────────────────────────────────────────────────────────────
// The ad set a merchant configured. `workspaceId` is the first argument of
// every function, which is what makes the tenancy filter impossible to forget
// (D9), and every read is `{ … , workspaceId }` rather than an id alone
// (invariant 3).
//
// THE WRITE IS A REPLACE, NOT A MERGE, and that is the shape the screen needs:
// the editor holds the whole ad set and Save means "this is the ad set now".
// A partial merge would make "the merchant cleared every placement" and "the
// merchant did not send placements" the same request, and one of those two must
// clear the field. `toSetUnset` is what turns an absent optional into `$unset`
// rather than a `$set: undefined` Mongo silently drops.
// ─────────────────────────────────────────────────────────────────────────────

export interface MetaAdSetPlanWrite {
  locationCodes: number[];
  ageMin: number;
  ageMax: number;
  genders: MetaGenderTarget;
  advantageAudience: boolean;
  placementMode: MetaPlacementMode;
  publisherPlatforms?: string[];
  facebookPositions?: string[];
  instagramPositions?: string[];
  messengerPositions?: string[];
  audienceNetworkPositions?: string[];
  devicePlatforms?: string[];
  startTime?: Date | null;
  endTime?: Date | null;
}

/** `{ metaPipelineId, workspaceId }` — never a pipeline id alone. */
export async function findMetaAdSetPlan(
  workspaceId: string,
  metaPipelineId: string,
): Promise<MetaAdSetPlanAttrs | null> {
  await connectMongo();
  return MetaAdSetPlan.findOne({ workspaceId, metaPipelineId }).lean<MetaAdSetPlanAttrs>();
}

/**
 * Write the ad set, creating it on first save.
 *
 * An upsert on `{workspaceId, metaPipelineId}` — the same key the unique index
 * covers, so two concurrent saves are serialised by the DATABASE into one row
 * rather than racing to insert a second. `$setOnInsert` keeps `createdAt` as
 * the moment the ad set first existed rather than the last time it was edited.
 */
export async function upsertMetaAdSetPlan(
  workspaceId: string,
  metaPipelineId: string,
  input: MetaAdSetPlanWrite,
): Promise<MetaAdSetPlanAttrs> {
  await connectMongo();
  const now = new Date();

  // An EMPTY position array is normalised to absent, so a manual spec that was
  // switched back to advantage does not leave positions behind that would read
  // as "set" in a review summary.
  const update = toSetUnset({
    locationCodes: input.locationCodes,
    ageMin: input.ageMin,
    ageMax: input.ageMax,
    genders: input.genders,
    advantageAudience: input.advantageAudience,
    placementMode: input.placementMode,
    publisherPlatforms: emptyToNull(input.publisherPlatforms),
    facebookPositions: emptyToNull(input.facebookPositions),
    instagramPositions: emptyToNull(input.instagramPositions),
    messengerPositions: emptyToNull(input.messengerPositions),
    audienceNetworkPositions: emptyToNull(input.audienceNetworkPositions),
    devicePlatforms: emptyToNull(input.devicePlatforms),
    startTime: input.startTime ?? null,
    endTime: input.endTime ?? null,
    updatedAt: now,
  });

  const doc = await MetaAdSetPlan.findOneAndUpdate(
    { workspaceId, metaPipelineId },
    {
      ...update,
      $setOnInsert: { workspaceId, metaPipelineId, createdAt: now },
    },
    { new: true, upsert: true },
  ).lean<MetaAdSetPlanAttrs>();

  return doc as MetaAdSetPlanAttrs;
}

/**
 * An empty selection is an ABSENCE, not a stored `[]`.
 *
 * `null` rather than `undefined` only for legibility — `toSetUnset` treats both
 * as `$unset`, so the two are interchangeable here and a probe swapping them
 * changes nothing. The value that matters is that neither is an empty array: a
 * stored `[]` reads as "set" to every reader, including a review summary.
 */
function emptyToNull(values: string[] | undefined): string[] | null {
  return values && values.length > 0 ? values : null;
}

// ── the cascades ────────────────────────────────────────────────────────────

export async function deleteMetaAdSetPlanForPipeline(
  workspaceId: string,
  metaPipelineId: string,
): Promise<number> {
  await connectMongo();
  const result = await MetaAdSetPlan.deleteMany({ workspaceId, metaPipelineId });
  return result.deletedCount ?? 0;
}

export async function deleteMetaAdSetPlansForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const result = await MetaAdSetPlan.deleteMany({ workspaceId });
  return result.deletedCount ?? 0;
}
