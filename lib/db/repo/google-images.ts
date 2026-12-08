import { connectMongo } from "../mongo";
import { GoogleImageAsset, type GoogleImageAssetAttrs } from "../models";

// The ONLY caller of the GoogleImageAsset model. Every function takes the
// workspace id first and every query filters on it (tenancy invariant 1), and
// a single row is always addressed as `{ _id, workspaceId, pipelineId }`.

export type GoogleImageRole = "landscape" | "square" | "logo";
export type GoogleImageSource = "upload" | "generated" | "product_photo";

export async function recordGoogleImage(
  workspaceId: string,
  input: {
    id: string;
    pipelineId: string;
    role: GoogleImageRole;
    source: GoogleImageSource;
    sourceImageUrl?: string | null;
    storageKey: string;
    contentType: string;
    byteSize: number;
    width: number;
    height: number;
    createdByUserId?: string | null;
  },
): Promise<GoogleImageAssetAttrs> {
  await connectMongo();
  const created = await GoogleImageAsset.create({
    _id: input.id,
    workspaceId,
    pipelineId: input.pipelineId,
    role: input.role,
    source: input.source,
    sourceImageUrl: input.sourceImageUrl ?? null,
    storageKey: input.storageKey,
    contentType: input.contentType,
    byteSize: input.byteSize,
    width: input.width,
    height: input.height,
    createdByUserId: input.createdByUserId ?? null,
    createdAt: new Date(),
  });
  return created.toObject() as GoogleImageAssetAttrs;
}

export async function listGoogleImages(
  workspaceId: string,
  pipelineId: string,
): Promise<GoogleImageAssetAttrs[]> {
  await connectMongo();
  return GoogleImageAsset.find({ workspaceId, pipelineId })
    .sort({ createdAt: 1 })
    .lean<GoogleImageAssetAttrs[]>();
}

export async function findGoogleImage(
  workspaceId: string,
  pipelineId: string,
  imageId: string,
): Promise<GoogleImageAssetAttrs | null> {
  await connectMongo();
  return GoogleImageAsset.findOne({ _id: imageId, workspaceId, pipelineId }).lean<GoogleImageAssetAttrs>();
}

/** Remove one image row. The caller deletes its storage object by key. */
export async function deleteGoogleImage(
  workspaceId: string,
  pipelineId: string,
  imageId: string,
): Promise<GoogleImageAssetAttrs | null> {
  await connectMongo();
  return GoogleImageAsset.findOneAndDelete({ _id: imageId, workspaceId, pipelineId }).lean<GoogleImageAssetAttrs>();
}

/** The storage keys of one draft's images — read BEFORE the rows are deleted. */
export async function listGoogleImageStorageKeys(workspaceId: string, pipelineId: string): Promise<string[]> {
  await connectMongo();
  const rows = await GoogleImageAsset.find({ workspaceId, pipelineId }, { storageKey: 1 }).lean<
    { storageKey: string }[]
  >();
  return rows.map((row) => row.storageKey);
}

export async function deleteGoogleImagesForPipeline(workspaceId: string, pipelineId: string): Promise<number> {
  await connectMongo();
  const result = await GoogleImageAsset.deleteMany({ workspaceId, pipelineId });
  return result.deletedCount ?? 0;
}

export async function deleteGoogleImagesForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const result = await GoogleImageAsset.deleteMany({ workspaceId });
  return result.deletedCount ?? 0;
}
