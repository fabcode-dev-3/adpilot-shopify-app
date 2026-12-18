import { connectMongo } from "../mongo";
import { ShopifyConnection, type ShopifyConnectionAttrs } from "../models";
import { toSetUnset } from "../update";
import type { CredentialEnvelope } from "../../crypto/envelope";
import type { ConnectionErrorCode } from "../../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// The Shopify credential row. Every function takes `workspaceId` first (tenancy
// invariant 1). Adapted from ../adpilot-saas for EXPIRING offline tokens (S4):
// two envelopes, two expiries, a per-shop refresh lock, and a terminal "needs reauth"
// state. Envelopes arrive already encrypted: lib/shopify/credentials.ts is the only
// module that wraps or unwraps them.
// ─────────────────────────────────────────────────────────────────────────────

export async function findShopifyConnection(workspaceId: string): Promise<ShopifyConnectionAttrs | null> {
  await connectMongo();
  return ShopifyConnection.findOne({ workspaceId }).lean<ShopifyConnectionAttrs>();
}

export interface StoredTokenSet {
  accessTokenEnc: CredentialEnvelope;
  accessTokenExpiresAt: Date;
  refreshTokenEnc: CredentialEnvelope;
  refreshTokenExpiresAt: Date;
}

/**
 * Store the result of a TOKEN EXCHANGE (first install, reinstall, or recovery from
 * needs-reauth). Upsert: replaces both envelopes and the granted scopes, never merges.
 * Clears any error, reauth marker and lock, because a fresh credential supersedes them.
 */
export async function storeExchangedTokens(input: {
  workspaceId: string;
  shopDomain: string;
  tokens: StoredTokenSet;
  scopes: readonly string[];
  connectedByUserId: string | null;
  now: Date;
}): Promise<ShopifyConnectionAttrs> {
  await connectMongo();
  const update = toSetUnset({
    shopDomain: input.shopDomain,
    accessTokenEnc: input.tokens.accessTokenEnc,
    accessTokenExpiresAt: input.tokens.accessTokenExpiresAt,
    refreshTokenEnc: input.tokens.refreshTokenEnc,
    refreshTokenExpiresAt: input.tokens.refreshTokenExpiresAt,
    scopes: [...input.scopes],
    consentedAt: input.now,
    status: "connected",
    updatedAt: input.now,
    connectedByUserId: input.connectedByUserId,
    needsReauthAt: null,
    lastErrorCode: null,
    lastErrorAt: null,
    refreshLockUntil: null,
    refreshLockId: null,
  });
  const doc = await ShopifyConnection.findOneAndUpdate(
    { workspaceId: input.workspaceId },
    { ...update, $setOnInsert: { workspaceId: input.workspaceId, installedAt: input.now } },
    { new: true, upsert: true },
  ).lean<ShopifyConnectionAttrs>();
  return doc as ShopifyConnectionAttrs;
}

/**
 * ATOMIC per-shop refresh lock. True when THIS caller now holds it. A lock past
 * `refreshLockUntil` is free again, so a crashed holder cannot block refreshes forever.
 */
export async function claimRefreshLock(
  workspaceId: string,
  lockId: string,
  now: Date,
  ttlMs: number,
): Promise<boolean> {
  await connectMongo();
  const res = await ShopifyConnection.updateOne(
    {
      workspaceId,
      $or: [{ refreshLockUntil: null }, { refreshLockUntil: { $lte: now } }],
    },
    { $set: { refreshLockUntil: new Date(now.getTime() + ttlMs), refreshLockId: lockId } },
  );
  return (res.modifiedCount ?? 0) === 1;
}

/**
 * ATOMIC per-shop full-sync lock (Phase 5). True when THIS run now holds it. Re-claiming
 * with the same id (a retry of the same run after a crash) succeeds.
 */
export async function claimProductSyncLock(
  workspaceId: string,
  lockId: string,
  now: Date,
  ttlMs: number,
): Promise<boolean> {
  await connectMongo();
  const res = await ShopifyConnection.updateOne(
    {
      workspaceId,
      $or: [
        { productSyncLockUntil: null },
        { productSyncLockUntil: { $lte: now } },
        { productSyncLockId: lockId },
      ],
    },
    { $set: { productSyncLockUntil: new Date(now.getTime() + ttlMs), productSyncLockId: lockId } },
  );
  return (res.matchedCount ?? 0) === 1;
}

/** Release the full-sync lock only if this run still holds it. */
export async function releaseProductSyncLock(workspaceId: string, lockId: string): Promise<void> {
  await connectMongo();
  await ShopifyConnection.updateOne(
    { workspaceId, productSyncLockId: lockId },
    { $unset: { productSyncLockUntil: "", productSyncLockId: "" } },
  );
}

/** Release the lock only if we still hold it. */
export async function releaseRefreshLock(workspaceId: string, lockId: string): Promise<void> {
  await connectMongo();
  await ShopifyConnection.updateOne(
    { workspaceId, refreshLockId: lockId },
    { $unset: { refreshLockUntil: "", refreshLockId: "" } },
  );
}

/**
 * Store a REFRESHED token set, only while holding the lock. The new refresh token always
 * replaces the old one (Shopify retires the old one). Returns false if the lock was lost,
 * in which case the caller must not assume its tokens were saved.
 */
export async function storeRefreshedTokens(input: {
  workspaceId: string;
  lockId: string;
  tokens: StoredTokenSet;
  scopes: readonly string[] | null;
  now: Date;
}): Promise<boolean> {
  await connectMongo();
  const set: Record<string, unknown> = {
    accessTokenEnc: input.tokens.accessTokenEnc,
    accessTokenExpiresAt: input.tokens.accessTokenExpiresAt,
    refreshTokenEnc: input.tokens.refreshTokenEnc,
    refreshTokenExpiresAt: input.tokens.refreshTokenExpiresAt,
    lastRefreshedAt: input.now,
    status: "connected",
    updatedAt: input.now,
  };
  if (input.scopes) set.scopes = [...input.scopes];
  const res = await ShopifyConnection.updateOne(
    { workspaceId: input.workspaceId, refreshLockId: input.lockId },
    {
      $set: set,
      $unset: { refreshLockUntil: "", refreshLockId: "", lastErrorCode: "", lastErrorAt: "" },
    },
  );
  return (res.modifiedCount ?? 0) === 1;
}

/**
 * Terminal refresh failure: the refresh token is expired or revoked. The dead envelopes
 * are DESTROYED (never retain an unusable credential) and the row is marked so the next
 * app open runs token exchange.
 */
export async function markShopifyNeedsReauth(workspaceId: string, now: Date): Promise<boolean> {
  await connectMongo();
  const res = await ShopifyConnection.updateOne(
    { workspaceId },
    {
      $set: { status: "error", lastErrorCode: "invalid_grant", lastErrorAt: now, needsReauthAt: now, updatedAt: now },
      $unset: {
        accessTokenEnc: "",
        accessTokenExpiresAt: "",
        refreshTokenEnc: "",
        refreshTokenExpiresAt: "",
        refreshLockUntil: "",
        refreshLockId: "",
      },
    },
  );
  return (res.matchedCount ?? 0) > 0;
}

/**
 * Record a classified failure. `status: "error"` does NOT mean disconnected (see the SaaS
 * note): the credential is still here. Only failures that end the credential call
 * `markShopifyNeedsReauth` instead.
 */
export async function markShopifyError(input: {
  workspaceId: string;
  code: ConnectionErrorCode;
  now: Date;
}): Promise<boolean> {
  await connectMongo();
  const res = await ShopifyConnection.updateOne(
    { workspaceId: input.workspaceId },
    { $set: { status: "error", lastErrorCode: input.code, lastErrorAt: input.now, updatedAt: input.now } },
  );
  return (res.matchedCount ?? 0) > 0;
}

/**
 * app/uninstalled (S5): destroy every credential immediately, keep the row so a reinstall
 * before redaction can show what was connected. The shop domain is not a credential.
 */
export async function destroyShopifyCredentials(workspaceId: string, now: Date): Promise<boolean> {
  await connectMongo();
  const res = await ShopifyConnection.updateOne(
    { workspaceId },
    {
      $unset: {
        accessTokenEnc: "",
        accessTokenExpiresAt: "",
        refreshTokenEnc: "",
        refreshTokenExpiresAt: "",
        scopes: "",
        refreshLockUntil: "",
        refreshLockId: "",
        needsReauthAt: "",
      },
      $set: { status: "revoked", updatedAt: now },
    },
  );
  return (res.matchedCount ?? 0) > 0;
}

/** app/scopes_update: record the scopes Shopify now reports as granted. */
export async function updateShopifyScopes(workspaceId: string, scopes: readonly string[], now: Date): Promise<boolean> {
  await connectMongo();
  const res = await ShopifyConnection.updateOne(
    { workspaceId },
    { $set: { scopes: [...scopes], updatedAt: now } },
  );
  return (res.matchedCount ?? 0) > 0;
}

/** Full removal. Called by the cascade. */
export async function deleteShopifyConnectionForWorkspace(workspaceId: string): Promise<number> {
  await connectMongo();
  const res = await ShopifyConnection.deleteOne({ workspaceId });
  return res.deletedCount ?? 0;
}

/**
 * Connections whose refresh token expires before `cutoff`, for the refresh keeper
 * (Phase 4). Ids only.
 */
export async function listConnectionsWithRefreshExpiringBefore(cutoff: Date): Promise<string[]> {
  await connectMongo();
  const rows = await ShopifyConnection.find(
    { refreshTokenExpiresAt: { $ne: null, $lte: cutoff }, needsReauthAt: null },
    { workspaceId: 1 },
  ).lean<{ workspaceId: string }[]>();
  return rows.map((r) => r.workspaceId);
}

// ── product sync status (S10). Unchanged from the SaaS; first caller in Phase 3. ──

export async function recordShopifySyncSuccess(input: {
  workspaceId: string;
  complete: boolean;
  productCount: number;
  pageCount: number;
  now: Date;
}): Promise<boolean> {
  await connectMongo();
  const update = toSetUnset({
    lastSyncStatus: input.complete ? "success" : "partial",
    lastSyncProductCount: input.productCount,
    lastSyncPageCount: input.pageCount,
    lastSyncErrorCode: null,
    lastSyncErrorMessage: null,
    updatedAt: input.now,
    ...(input.complete ? { lastProductSyncAt: input.now } : {}),
    // A complete walk re-reads every product, so an earlier single-refresh failure is moot.
    ...(input.complete
      ? { lastRefreshErrorCode: null, lastRefreshErrorMessage: null, lastRefreshErrorAt: null }
      : {}),
  });
  const res = await ShopifyConnection.updateOne({ workspaceId: input.workspaceId }, update);
  return (res.matchedCount ?? 0) > 0;
}

/** A webhook product refresh could not be applied. OUR sentence, never Shopify's text. */
export async function recordShopifyRefreshFailure(input: {
  workspaceId: string;
  code: ConnectionErrorCode;
  message: string;
  now: Date;
}): Promise<boolean> {
  await connectMongo();
  const res = await ShopifyConnection.updateOne(
    { workspaceId: input.workspaceId },
    {
      $set: {
        lastRefreshErrorCode: input.code,
        lastRefreshErrorMessage: input.message,
        lastRefreshErrorAt: input.now,
      },
    },
  );
  return (res.matchedCount ?? 0) > 0;
}

/** A refresh or a full sync worked: forget the earlier refresh failure (only when one is stored). */
export async function clearShopifyRefreshFailure(workspaceId: string): Promise<void> {
  await connectMongo();
  await ShopifyConnection.updateOne(
    { workspaceId, lastRefreshErrorAt: { $exists: true } },
    { $unset: { lastRefreshErrorCode: "", lastRefreshErrorMessage: "", lastRefreshErrorAt: "" } },
  );
}

export async function recordShopifySyncFailure(input: {
  workspaceId: string;
  code: ConnectionErrorCode;
  message: string;
  now: Date;
}): Promise<boolean> {
  await connectMongo();
  const res = await ShopifyConnection.updateOne(
    { workspaceId: input.workspaceId },
    {
      $set: {
        lastSyncStatus: "failed",
        lastSyncErrorCode: input.code,
        lastSyncErrorMessage: input.message,
        updatedAt: input.now,
      },
    },
  );
  return (res.matchedCount ?? 0) > 0;
}
