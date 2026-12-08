import { connectMongo } from "../mongo";
import { Workspace, type WorkspaceAttrs } from "../models";
import { toSetUnset, isEmptyUpdate } from "../update";
import type { BusinessKind } from "../../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// `Workspace` IS the tenant boundary, so this repository keys on the SHOP DOMAIN (or, for
// workers and the cascade, the workspace id). Rewritten from ../adpilot-saas, which keyed
// on `ownerId` (S3): there is no owner, member or workspace list here.
//
// THE SHOP DOMAIN PASSED IN MUST ALREADY BE VERIFIED: it comes from a session token's
// `dest` (lib/shopify-auth/session-token.ts) or an HMAC-verified webhook header. This file
// cannot tell, so callers outside lib/shopify-auth/ and the webhook route have no reason
// to call the shop-keyed functions at all.
// ─────────────────────────────────────────────────────────────────────────────

/** "Installed" = no uninstall recorded. */
const INSTALLED = { uninstalledAt: null } as const;

/** The installed workspace for a verified shop, or null. */
export async function findInstalledWorkspaceByShop(shopDomain: string): Promise<WorkspaceAttrs | null> {
  await connectMongo();
  return Workspace.findOne({ shopDomain, ...INSTALLED }).lean<WorkspaceAttrs>();
}

/** The workspace for a shop in ANY state (installed or uninstalled-not-yet-redacted). */
export async function findWorkspaceByShopAnyState(shopDomain: string): Promise<WorkspaceAttrs | null> {
  await connectMongo();
  return Workspace.findOne({ shopDomain }).lean<WorkspaceAttrs>();
}

export type InstallOutcome = "installed" | "reinstalled" | "existing";

/**
 * Create the workspace for a shop, or reactivate it after an uninstall. Idempotent.
 *
 * ONE atomic upsert on the UNIQUE shopDomain, so two concurrent first loads cannot create
 * two workspaces: the database refuses the second insert, and we re-read.
 */
export async function upsertWorkspaceForShop(
  shopDomain: string,
  now: Date,
): Promise<{ workspace: WorkspaceAttrs; outcome: InstallOutcome }> {
  await connectMongo();

  const before = await Workspace.findOne({ shopDomain }).lean<WorkspaceAttrs>();
  if (before && !before.uninstalledAt) return { workspace: before, outcome: "existing" };

  if (before) {
    // Reinstall before redaction: the data is kept (S5). Google/Meta must be reconnected,
    // because uninstall destroyed every credential.
    const workspace = await Workspace.findOneAndUpdate(
      { _id: before._id },
      { $unset: { uninstalledAt: "" }, $set: { lastInstalledAt: now, updatedAt: now } },
      { new: true },
    ).lean<WorkspaceAttrs>();
    return { workspace: workspace as WorkspaceAttrs, outcome: "reinstalled" };
  }

  try {
    const created = await Workspace.create({
      shopDomain,
      businessKind: "unknown",
      status: "onboarding",
      installedAt: now,
      lastInstalledAt: now,
      createdAt: now,
      updatedAt: now,
    });
    return { workspace: created.toObject() as WorkspaceAttrs, outcome: "installed" };
  } catch (err) {
    // E11000 on shopDomain: a concurrent first load won the insert. Use its row.
    if ((err as { code?: number }).code === 11000) {
      const winner = await Workspace.findOne({ shopDomain }).lean<WorkspaceAttrs>();
      if (winner) return { workspace: winner, outcome: "existing" };
    }
    throw err;
  }
}

/** Record the shop details read from the Admin API (S8). */
export async function updateWorkspaceShopInfo(
  workspaceId: string,
  info: { name: string; websiteUrl: string | null; currencyCode: string | null; now: Date },
): Promise<WorkspaceAttrs | null> {
  await connectMongo();
  const update = toSetUnset({
    name: info.name,
    websiteUrl: info.websiteUrl,
    currencyCode: info.currencyCode,
    shopInfoFetchedAt: info.now,
    updatedAt: info.now,
  });
  if (isEmptyUpdate(update)) return Workspace.findOne({ _id: workspaceId }).lean<WorkspaceAttrs>();
  return Workspace.findOneAndUpdate({ _id: workspaceId }, update, { new: true }).lean<WorkspaceAttrs>();
}

/**
 * The business-type hint, re-derived when store knowledge is activated (Phase 5). Replaces
 * the SaaS `updateWorkspaceForOwner(ownerId, id, { businessKind })` call there: there is no
 * owner (S3), and the route has already resolved this workspace from the verified session.
 * Installed workspaces only. Returns whether a row was updated.
 */
export async function updateWorkspaceBusinessKind(
  workspaceId: string,
  businessKind: BusinessKind,
  now = new Date(),
): Promise<boolean> {
  await connectMongo();
  const res = await Workspace.updateOne(
    { _id: workspaceId, ...INSTALLED },
    { $set: { businessKind, updatedAt: now } },
    { runValidators: true },
  );
  return (res.matchedCount ?? 0) > 0;
}

/** app/uninstalled. Returns the workspace id, or null if the shop has none. */
export async function markWorkspaceUninstalled(shopDomain: string, now: Date): Promise<string | null> {
  await connectMongo();
  const row = await Workspace.findOneAndUpdate(
    { shopDomain },
    { $set: { uninstalledAt: now, updatedAt: now } },
    { new: true, projection: { _id: 1 } },
  ).lean<{ _id: string }>();
  return row?._id ?? null;
}

/**
 * The workspace by id, in any state. For workers and the cascade only (no shop or user to
 * check against). Not reachable from a request: routes resolve the workspace from the
 * verified session via lib/workspace/access.ts.
 */
export async function findWorkspaceAnyState(workspaceId: string): Promise<WorkspaceAttrs | null> {
  await connectMongo();
  return Workspace.findOne({ _id: workspaceId }).lean<WorkspaceAttrs>();
}

/** Installed workspaces' ids, for a cron fan-out. IDS ONLY (see the SaaS note). */
export async function listInstalledWorkspaceIds(limit = 10_000): Promise<string[]> {
  await connectMongo();
  const rows = await Workspace.find({ ...INSTALLED }, { _id: 1 })
    .sort({ createdAt: 1 })
    .limit(Math.min(Math.max(limit, 1), 50_000))
    .lean<{ _id: string }[]>();
  return rows.map((r) => r._id);
}

/** The S5 backstop: shops uninstalled at or before `cutoff` (ids + domains for the cascade). */
export async function listUninstalledBefore(
  cutoff: Date,
): Promise<{ _id: string; shopDomain: string; uninstalledAt: Date }[]> {
  await connectMongo();
  return Workspace.find(
    { uninstalledAt: { $ne: null, $lte: cutoff } },
    { _id: 1, shopDomain: 1, uninstalledAt: 1 },
  ).lean<{ _id: string; shopDomain: string; uninstalledAt: Date }[]>();
}

/** The final removal. Called by the cascade, never directly. */
export async function removeWorkspaceDocument(workspaceId: string): Promise<number> {
  await connectMongo();
  const res = await Workspace.deleteOne({ _id: workspaceId });
  return res.deletedCount ?? 0;
}
