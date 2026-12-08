import { connectMongo } from "../mongo";
import {
  GoogleAdsConnection,
  MetaAdsConnection,
  type GoogleAdsConnectionAttrs,
  type MetaAdsConnectionAttrs,
  type ConnectionErrorCode,
} from "../models";
import type { CredentialEnvelope } from "../../crypto/envelope";
import { toSetUnset } from "../update";
import { setAndVerify, type VerifiableModel } from "../verify-write";

// Workspace-owned. EVERY function takes `workspaceId` first, and it is in every
// filter. See ./README.md.
//
// The write functions below were added in Step 3, alongside the OAuth flow that
// produces the values they store. Every one of them takes `workspaceId` first
// and puts it in the filter.
//
// NOTE ON `updatedAt`: every write sets it, so a connection's row always says
// when it last changed. `lastVerifiedAt` is a different fact — the last time a
// real authenticated read SUCCEEDED — and only the verify path sets it.

export async function findGoogleConnection(
  workspaceId: string,
): Promise<GoogleAdsConnectionAttrs | null> {
  await connectMongo();
  return GoogleAdsConnection.findOne({ workspaceId }).lean<GoogleAdsConnectionAttrs>();
}

export async function findMetaConnection(
  workspaceId: string,
): Promise<MetaAdsConnectionAttrs | null> {
  await connectMongo();
  return MetaAdsConnection.findOne({ workspaceId }).lean<MetaAdsConnectionAttrs>();
}

/**
 * Both connections in one round trip, for the pages that derive availability.
 * Absent is a legitimate, common answer and is not an error.
 */
export async function findConnections(workspaceId: string): Promise<{
  google: GoogleAdsConnectionAttrs | null;
  meta: MetaAdsConnectionAttrs | null;
}> {
  await connectMongo();
  const [google, meta] = await Promise.all([
    findGoogleConnection(workspaceId),
    findMetaConnection(workspaceId),
  ]);
  return { google, meta };
}

/**
 * Destroy a Workspace's Google credentials and the account context cached
 * beside them, keeping the row as a record that a connection once existed.
 *
 * `$unset` rather than `$set: null`, so the fields are genuinely gone rather
 * than present-and-null — a nulled envelope would still satisfy an
 * `isCredentialEnvelope`-shaped check somewhere downstream.
 *
 * `accountName` goes too: it is cached DISPLAY data about a merchant's Google
 * account, justified only by an active connection, so it has no basis to
 * survive one.
 */
export async function revokeGoogleConnectionCredentials(
  workspaceId: string,
): Promise<boolean> {
  await connectMongo();
  const res = await GoogleAdsConnection.updateOne(
    { workspaceId },
    {
      $unset: {
        refreshTokenEnc: "",
        merchantRefreshTokenEnc: "",
        scopes: "",
        merchantScopes: "",
        accountName: "",
      },
      $set: {
        status: "revoked",
        merchantStatus: "revoked",
        updatedAt: new Date(),
      },
    },
  );
  return (res.matchedCount ?? 0) > 0;
}

export async function revokeMetaConnectionCredentials(
  workspaceId: string,
): Promise<boolean> {
  await connectMongo();
  const res = await MetaAdsConnection.updateOne(
    { workspaceId },
    {
      // `pixelName` is display data like `accountName`; the Pixel id, like the
      // ad-account and Page ids, is configuration and stays with the row.
      $unset: { accessTokenEnc: "", scopes: "", accountName: "", tokenExpiresAt: "", pixelName: "" },
      $set: { status: "revoked", updatedAt: new Date() },
    },
  );
  return (res.matchedCount ?? 0) > 0;
}

/** Full removal. Called by the cascade after credentials are already destroyed. */
export async function deleteConnectionsForWorkspace(
  workspaceId: string,
): Promise<{ google: number; meta: number }> {
  await connectMongo();
  const [g, m] = await Promise.all([
    GoogleAdsConnection.deleteOne({ workspaceId }),
    MetaAdsConnection.deleteOne({ workspaceId }),
  ]);
  return { google: g.deletedCount ?? 0, meta: m.deletedCount ?? 0 };
}

// ─── Step 3 writes ──────────────────────────────────────────────────────────

export interface UpsertGoogleCredentialInput {
  workspaceId: string;
  refreshTokenEnc: CredentialEnvelope;
  scopes: readonly string[];
  connectedByUserId: string | null;
  now: Date;
}

/**
 * Store the `adwords` credential after a successful consent.
 *
 * UPSERT, because this is both "connect" and "reconnect". A reconnect REPLACES
 * the envelope and the recorded scopes — it never merges (spec §3.3.4,
 * requirement 12). `customerId` is deliberately NOT written here: the account
 * has not been picked yet, and a reconnect must keep the previously chosen
 * account so the user is not made to pick it again.
 *
 * `status` returns to `connected` and the previous error is CLEARED, because a
 * fresh consent is exactly the evidence that the old failure is resolved.
 */
export async function upsertGoogleAdsCredential(
  input: UpsertGoogleCredentialInput,
): Promise<GoogleAdsConnectionAttrs> {
  await connectMongo();

  const updated = await GoogleAdsConnection.findOneAndUpdate(
    { workspaceId: input.workspaceId },
    {
      $set: {
        refreshTokenEnc: input.refreshTokenEnc,
        scopes: [...input.scopes],
        consentedAt: input.now,
        status: "connected",
        connectedByUserId: input.connectedByUserId,
        updatedAt: input.now,
      },
      $unset: { lastErrorCode: "", lastErrorAt: "" },
      $setOnInsert: {
        workspaceId: input.workspaceId,
        // Empty until the picker runs. The picker is a separate, workspace-bound
        // step, and a connection with no customerId is a real, expected state.
        customerId: "",
        merchantStatus: "absent",
        connectedAt: input.now,
      },
    },
    { new: true, upsert: true },
  ).lean<GoogleAdsConnectionAttrs>();

  return updated as GoogleAdsConnectionAttrs;
}

/**
 * Record the account the user picked, plus the context cached beside it.
 *
 * Filtered on `workspaceId`, so a picker POST naming another Workspace's
 * connection cannot land here even if it got past the route's own check.
 */
export async function setGoogleAdsAccount(input: {
  workspaceId: string;
  customerId: string;
  loginCustomerId?: string | null;
  accountName?: string | null;
  currencyCode?: string | null;
  timeZone?: string | null;
  /**
   * The Ads customer CHANGED: the recorded Merchant Center id was chosen for
   * the previous customer and says nothing about this one, so it is cleared
   * (with its link confirmation). The `content` credential is NOT touched — it
   * belongs to the Google login, not to an Ads account.
   */
  resetMerchantSelection?: boolean;
  now: Date;
}): Promise<GoogleAdsConnectionAttrs | null> {
  await connectMongo();

  const set: Record<string, unknown> = {
    customerId: input.customerId,
    updatedAt: input.now,
    lastVerifiedAt: input.now,
    status: "connected",
  };
  const unset: Record<string, ""> = { lastErrorCode: "", lastErrorAt: "" };
  if (input.resetMerchantSelection) {
    unset.merchantCenterId = "";
    unset.merchantLinkVerifiedAt = "";
  }

  // `$unset` rather than storing null, so "not sourced" is genuinely absent —
  // the standing rule for every optional field in this project.
  for (const [key, value] of Object.entries({
    loginCustomerId: input.loginCustomerId,
    accountName: input.accountName,
    currencyCode: input.currencyCode,
    timeZone: input.timeZone,
  })) {
    if (value === undefined || value === null || value === "") unset[key] = "";
    else set[key] = value;
  }

  return GoogleAdsConnection.findOneAndUpdate(
    { workspaceId: input.workspaceId },
    { $set: set, $unset: unset },
    { new: true },
  ).lean<GoogleAdsConnectionAttrs>();
}

/** Stamped only when a real authenticated read succeeded. */
export async function markGoogleAdsVerified(
  workspaceId: string,
  now: Date,
): Promise<void> {
  await connectMongo();
  await GoogleAdsConnection.updateOne(
    { workspaceId },
    {
      $set: { status: "connected", lastVerifiedAt: now, updatedAt: now },
      $unset: { lastErrorCode: "", lastErrorAt: "" },
    },
  );
}

/**
 * Degrade a connection to `error` with a CLASSIFIED code.
 *
 * `requiresReconnect: false` failures — a rate limit, an outage, a disabled API
 * — leave `status` alone. That is the "a failed read is not a finding" rule
 * applied to the connection itself: an outage must not present to the user as
 * "your account is disconnected", because it is not, and reconnecting would not
 * help. The code and timestamp are still recorded so the failure is visible.
 */
export async function markGoogleAdsError(input: {
  workspaceId: string;
  code: ConnectionErrorCode;
  degradeStatus: boolean;
  now: Date;
}): Promise<void> {
  await connectMongo();
  const set: Record<string, unknown> = {
    lastErrorCode: input.code,
    lastErrorAt: input.now,
    updatedAt: input.now,
  };
  if (input.degradeStatus) set.status = "error";

  await GoogleAdsConnection.updateOne({ workspaceId: input.workspaceId }, { $set: set });
}

/**
 * Record a failure of the `content` (Merchant) credential — on the MERCHANT
 * fields only. Google Ads' own `status` / `lastErrorCode` are never touched: a
 * dead product-feed grant must not present as "Google Ads is disconnected"
 * (the two authorizations are separate, D3/D19).
 */
export async function markGoogleMerchantError(input: {
  workspaceId: string;
  code: ConnectionErrorCode;
  degradeStatus: boolean;
  now: Date;
}): Promise<void> {
  await connectMongo();
  const set: Record<string, unknown> = {
    merchantLastErrorCode: input.code,
    merchantLastErrorAt: input.now,
    updatedAt: input.now,
  };
  if (input.degradeStatus) set.merchantStatus = "error";

  // Only a row that still HOLDS a merchant credential can have its merchant
  // state degraded — a `revoked` row stays `revoked`.
  await GoogleAdsConnection.updateOne(
    { workspaceId: input.workspaceId, merchantRefreshTokenEnc: { $exists: true } },
    { $set: set },
  );
}

/** A successful `content`-grant read: clear a stale merchant error. */
export async function markGoogleMerchantVerified(workspaceId: string, now: Date): Promise<void> {
  await connectMongo();
  await GoogleAdsConnection.updateOne(
    { workspaceId, merchantRefreshTokenEnc: { $exists: true } },
    {
      $set: { merchantStatus: "connected", updatedAt: now },
      $unset: { merchantLastErrorCode: "", merchantLastErrorAt: "" },
    },
  );
}

/**
 * Store the SEPARATE `content` credential for Merchant Center.
 *
 * A distinct envelope in a distinct field, because it is a distinct
 * authorization with distinct scopes (decision D3). Requires the Google Ads
 * connection to exist — the filter enforces it — since Merchant access is an
 * incremental step on top of an existing connection, never a standalone one.
 */
export async function upsertGoogleMerchantCredential(input: {
  workspaceId: string;
  merchantRefreshTokenEnc: CredentialEnvelope;
  merchantScopes: readonly string[];
  now: Date;
}): Promise<GoogleAdsConnectionAttrs | null> {
  await connectMongo();
  return GoogleAdsConnection.findOneAndUpdate(
    { workspaceId: input.workspaceId },
    {
      $set: {
        merchantRefreshTokenEnc: input.merchantRefreshTokenEnc,
        merchantScopes: [...input.merchantScopes],
        merchantConsentedAt: input.now,
        merchantStatus: "connected",
        updatedAt: input.now,
      },
      $unset: { merchantLastErrorCode: "", merchantLastErrorAt: "" },
    },
    { new: true },
  ).lean<GoogleAdsConnectionAttrs>();
}

/**
 * Record the Merchant Center account id.
 *
 * SEPARATE from the credential on purpose: knowing the id is not the same as
 * being able to read the feed, and a Workspace can have the id (manually
 * entered) without the `content` consent. The gating reads both.
 */
export async function setMerchantCenterId(input: {
  workspaceId: string;
  merchantCenterId: string | null;
  linkVerifiedAt?: Date | null;
  now: Date;
}): Promise<GoogleAdsConnectionAttrs | null> {
  await connectMongo();

  if (input.merchantCenterId === null) {
    return GoogleAdsConnection.findOneAndUpdate(
      { workspaceId: input.workspaceId },
      {
        $unset: { merchantCenterId: "", merchantLinkVerifiedAt: "" },
        $set: { updatedAt: input.now },
      },
      { new: true },
    ).lean<GoogleAdsConnectionAttrs>();
  }

  const set: Record<string, unknown> = {
    merchantCenterId: input.merchantCenterId,
    updatedAt: input.now,
  };
  const unset: Record<string, ""> = {};
  if (input.linkVerifiedAt) set.merchantLinkVerifiedAt = input.linkVerifiedAt;
  else unset.merchantLinkVerifiedAt = "";

  return GoogleAdsConnection.findOneAndUpdate(
    { workspaceId: input.workspaceId },
    Object.keys(unset).length > 0 ? { $set: set, $unset: unset } : { $set: set },
    { new: true },
  ).lean<GoogleAdsConnectionAttrs>();
}

/**
 * Destroy ONLY the Merchant credential, leaving Google Ads connected.
 *
 * This is why the two tokens are kept separate rather than merged into one
 * incremental-authorization token: disconnecting Shopping must not revoke
 * campaign management. See the header of lib/google-ads/oauth.ts.
 */
export async function revokeMerchantCredential(workspaceId: string): Promise<boolean> {
  await connectMongo();
  const res = await GoogleAdsConnection.updateOne(
    { workspaceId },
    {
      $unset: {
        merchantRefreshTokenEnc: "",
        merchantScopes: "",
        merchantConsentedAt: "",
        merchantLinkVerifiedAt: "",
      },
      $set: { merchantStatus: "revoked", updatedAt: new Date() },
    },
  );
  return (res.matchedCount ?? 0) > 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// META WRITES (Step 6a). Mirrors the Google half above, with the two
// differences Meta imposes rather than any we chose:
//
//   · ONE credential, a long-lived access token, so there is no separate
//     "merchant" half and no second consent;
//   · that token EXPIRES (~60 days), so `tokenExpiresAt` is written and is a
//     real thing the UI can report before it becomes a broken connection.
// ─────────────────────────────────────────────────────────────────────────────

export interface UpsertMetaCredentialInput {
  workspaceId: string;
  accessTokenEnc: CredentialEnvelope;
  /** AS GRANTED by Meta, never as requested. See lib/meta-ads/scopes.ts. */
  scopes: readonly string[];
  tokenExpiresAt: Date | null;
  connectedByUserId: string | null;
  now: Date;
}

/**
 * Store (or replace) a Workspace's Meta credential.
 *
 * A RECONNECT REPLACES, IT DOES NOT MERGE. The scope list is overwritten with
 * what Meta granted this time, so a merchant who unticked a permission on the
 * consent screen ends up recorded as NOT having it — which is what makes the
 * capability gate honest. Merging would leave the app believing in an
 * authorization the new token does not carry.
 *
 * `status` returns to `connected` and the error fields are cleared, because a
 * fresh consent is exactly the thing that resolves a dead credential.
 */
export async function upsertMetaCredential(
  input: UpsertMetaCredentialInput,
): Promise<MetaAdsConnectionAttrs> {
  await connectMongo();

  const set: Record<string, unknown> = {
    accessTokenEnc: input.accessTokenEnc,
    scopes: [...input.scopes],
    consentedAt: input.now,
    status: "connected",
    updatedAt: input.now,
    lastErrorCode: null,
    lastErrorAt: null,
  };
  // `toSetUnset` would turn a null expiry into `$unset`, which is what we want:
  // a token Meta reports as non-expiring must not keep a stale date.
  const update = toSetUnset({ ...set, tokenExpiresAt: input.tokenExpiresAt });

  const doc = await MetaAdsConnection.findOneAndUpdate(
    { workspaceId: input.workspaceId },
    {
      ...update,
      $setOnInsert: {
        workspaceId: input.workspaceId,
        connectedAt: input.now,
        connectedByUserId: input.connectedByUserId,
      },
    },
    { new: true, upsert: true },
  ).lean<MetaAdsConnectionAttrs>();

  return doc as MetaAdsConnectionAttrs;
}

/**
 * Record which ad account and Page this Workspace uses.
 *
 * BOTH ARE PICKED, NEVER DEFAULTED. A Meta user commonly administers several ad
 * accounts and several Pages, and silently choosing the first would attach a
 * merchant's campaigns to whichever Meta happened to return first — the
 * multi-account equivalent of the geo-default bug (lib/google-ads/geo.ts).
 */
export async function setMetaAccount(input: {
  workspaceId: string;
  adAccountId: string;
  pageId: string;
  currencyCode?: string | null;
  timeZone?: string | null;
  accountName?: string | null;
  now: Date;
}): Promise<MetaAdsConnectionAttrs | null> {
  await connectMongo();

  const update = toSetUnset({
    adAccountId: input.adAccountId,
    pageId: input.pageId,
    currencyCode: input.currencyCode ?? null,
    timeZone: input.timeZone ?? null,
    accountName: input.accountName ?? null,
    updatedAt: input.now,
  });

  return MetaAdsConnection.findOneAndUpdate(
    { workspaceId: input.workspaceId },
    update,
    { new: true },
  ).lean<MetaAdsConnectionAttrs>();
}

/**
 * Record — or clear, with `pixelId: null` — the Meta Pixel a Sales ad set
 * optimises against. The route VERIFIES the id against `act_<id>/adspixels`
 * for `adAccountId` before calling this; the ad account is stored with it so
 * the Pixel stops counting the moment the ad account changes.
 *
 * Touches ONLY the three Pixel fields — the ad account and Page are untouched.
 */
export async function setMetaPixel(input: {
  workspaceId: string;
  pixelId: string | null;
  pixelName?: string | null;
  adAccountId?: string | null;
  now: Date;
}): Promise<MetaAdsConnectionAttrs | null> {
  await connectMongo();
  const filter = { workspaceId: input.workspaceId };

  if (input.pixelId === null) {
    return MetaAdsConnection.findOneAndUpdate(
      filter,
      { $unset: { pixelId: "", pixelName: "", pixelAdAccountId: "" }, $set: { updatedAt: input.now } },
      { new: true },
    ).lean<MetaAdsConnectionAttrs>();
  }

  // NEW OPTIONAL PATHS → VERIFY-AND-REPAIR (CLAUDE.md "Constraints & Gotchas"):
  // a dev server whose compiled model predates these fields silently DROPS
  // them. A Pixel that "saved" but is not there would leave Sales refused with
  // no visible cause, so the write is proven, and refused loudly if it did not land.
  const fields: Record<string, unknown> = {
    pixelId: input.pixelId,
    pixelAdAccountId: input.adAccountId ?? null,
    updatedAt: input.now,
    ...(input.pixelName ? { pixelName: input.pixelName } : {}),
  };
  const result = await setAndVerify(
    MetaAdsConnection as unknown as VerifiableModel,
    filter,
    fields,
  );
  if (!result.persisted) {
    throw new Error(
      "The Meta Pixel could not be saved (a stale server model dropped the field). " +
        "Restart the server and choose it again.",
    );
  }
  if (!input.pixelName) {
    await MetaAdsConnection.updateOne(filter, { $unset: { pixelName: "" } });
  }
  return MetaAdsConnection.findOne(filter).lean<MetaAdsConnectionAttrs>();
}

/** Stamped on every successful authenticated read (spec §3.4 "Verify"). */
export async function markMetaVerified(workspaceId: string, now: Date): Promise<void> {
  await connectMongo();
  await MetaAdsConnection.updateOne(
    { workspaceId },
    {
      $set: { lastVerifiedAt: now, status: "connected", updatedAt: now },
      $unset: { lastErrorCode: "", lastErrorAt: "" },
    },
  );
}

/**
 * Degrade a Meta connection after a classified failure.
 *
 * `degradeStatus` IS THE CALLER'S JUDGEMENT, not derived here. A rate limit and
 * a revoked token are both failures and only one of them means the connection
 * is broken — reporting an outage as "you are disconnected" is the error this
 * parameter exists to prevent. The CODE is stored, never a provider message.
 */
export async function markMetaError(input: {
  workspaceId: string;
  code: ConnectionErrorCode;
  degradeStatus: boolean;
  now: Date;
}): Promise<void> {
  await connectMongo();
  await MetaAdsConnection.updateOne(
    { workspaceId: input.workspaceId },
    {
      $set: {
        lastErrorCode: input.code,
        lastErrorAt: input.now,
        updatedAt: input.now,
        ...(input.degradeStatus ? { status: "error" } : {}),
      },
    },
  );
}
