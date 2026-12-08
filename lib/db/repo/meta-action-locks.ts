import { connectMongo } from "../mongo";
import { MetaActionLock } from "../models/MetaActionLock";

/** Long enough for a status read plus three writes at the transport's 30s cap each. */
export const META_ACTION_LOCK_MS = 3 * 60 * 1000;

function isDuplicateKey(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === 11000;
}

/**
 * Claim the campaign for one manual action. Returns the release token, or null
 * when another action holds it. An EXPIRED lock (a crashed holder) is reclaimed
 * atomically, so exactly one of two reclaimers wins.
 */
export async function acquireMetaActionLock(
  workspaceId: string,
  campaignId: string,
  action: string,
  now: Date = new Date(),
): Promise<string | null> {
  await connectMongo();
  const token = crypto.randomUUID();
  const expiresAt = new Date(now.getTime() + META_ACTION_LOCK_MS);
  try {
    await MetaActionLock.create({ workspaceId, campaignId, action, token, expiresAt });
    return token;
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
  }
  const reclaimed = await MetaActionLock.findOneAndUpdate(
    { workspaceId, campaignId, expiresAt: { $lte: now } },
    { $set: { action, token, expiresAt } },
    { new: true },
  ).lean();
  return reclaimed ? token : null;
}

/** Release — only by the holder of this token, so a stale holder cannot free a newer lock. */
export async function releaseMetaActionLock(workspaceId: string, campaignId: string, token: string): Promise<void> {
  await connectMongo();
  await MetaActionLock.deleteOne({ workspaceId, campaignId, token });
}

export async function deleteMetaActionLocksForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const result = await MetaActionLock.deleteMany({ workspaceId });
  return result.deletedCount ?? 0;
}
