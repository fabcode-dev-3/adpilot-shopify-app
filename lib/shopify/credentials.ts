import { randomUUID } from "node:crypto";
import {
  decryptCredential,
  encryptCredential,
  type CredentialEnvelope,
  type EnvelopeContext,
} from "../crypto/envelope";
import {
  claimRefreshLock,
  findShopifyConnection,
  markShopifyError,
  markShopifyNeedsReauth,
  releaseRefreshLock,
  storeRefreshedTokens,
  type StoredTokenSet,
} from "../db/repo/shopify-connections";
import { appendAuditLog } from "../db/repo/audit";
import type { ShopifyConnectionAttrs } from "../db/models";
import { classifyShopifyError, type ClassifiedShopifyError } from "./error-details";
import { loadShopifyAppConfig, type ShopifyAppConfig } from "../shopify-auth/app-config";
import { refreshOfflineToken, type TokenSet } from "../shopify-auth/token-exchange";

// ─────────────────────────────────────────────────────────────────────────────
// THE SHOPIFY CREDENTIAL BOUNDARY (CLAUDE.md §6). The only module that encrypts, decrypts
// or refreshes a Shopify token. Ported from ../adpilot-saas and extended for EXPIRING
// offline tokens (S4, proved live in Phase 0b).
//
// Kept from the SaaS:
//   · AAD `shopify_connections:<workspaceId>:<field>`: a ciphertext copied into another
//     workspace's row fails to decrypt (D14).
//   · The token is handed to a callback and never returned. There is no getter.
//   · Only a failure that means the credential is finished degrades the row; a 429 or 503
//     never reads as "disconnected".
//
// New:
//   · The access token lives ~1 hour. It is refreshed REFRESH_MARGIN_MS before expiry.
//   · Refreshes for one shop are serialised by an atomic lock in MongoDB, shared by the
//     web app and the worker. A caller that loses the race WAITS for the winner's new
//     token instead of refreshing again (a second refresh would use a retired token).
//   · The new refresh token from every refresh replaces the stored one.
//   · A terminal refresh failure destroys the dead envelopes and marks needs-reauth; the
//     next app open runs token exchange (lib/shopify-auth/install.ts).
//   · Routine refreshes are not audited (D30); a terminal one is.
// ─────────────────────────────────────────────────────────────────────────────

const COLLECTION = "shopify_connections";
export const REFRESH_MARGIN_MS = 5 * 60_000;
export const LOCK_TTL_MS = 30_000;
const WAIT_FOR_PEER_MS = 12_000;
const POLL_MS = 250;

export type ShopifyCredentialField = "accessTokenEnc" | "refreshTokenEnc";

export function shopifyEnvelopeContext(workspaceId: string, field: ShopifyCredentialField): EnvelopeContext {
  return { collection: COLLECTION, workspaceId, field };
}

/** Encrypt a fresh token set for storage. The only place Shopify tokens are wrapped. */
export function encryptTokenSet(tokens: TokenSet, workspaceId: string, now: Date): StoredTokenSet {
  return {
    accessTokenEnc: encryptCredential(tokens.accessToken, shopifyEnvelopeContext(workspaceId, "accessTokenEnc")),
    accessTokenExpiresAt: new Date(now.getTime() + tokens.expiresIn * 1000),
    refreshTokenEnc: encryptCredential(tokens.refreshToken, shopifyEnvelopeContext(workspaceId, "refreshTokenEnc")),
    refreshTokenExpiresAt: new Date(now.getTime() + tokens.refreshTokenExpiresIn * 1000),
  };
}

export type ShopifyCredentialFailureCode =
  | "no_connection"
  | "no_credential"
  | "needs_reauth"
  | "decrypt_failed"
  | "not_configured"
  | "refresh_failed"
  | "refresh_busy"
  | "call_failed";

export interface ShopifyCredentialFailure {
  ok: false;
  code: ShopifyCredentialFailureCode;
  classified: ClassifiedShopifyError;
}

export interface ShopifyCallContext {
  /** Plaintext access token. Valid only inside the callback. */
  accessToken: string;
  shopDomain: string;
  apiVersion: string;
  grantedScopes: string[];
}

export type WithShopifyTokenResult<T> = { ok: true; value: T } | ShopifyCredentialFailure;

/** Injection points for tests. Production uses the defaults. */
export interface CredentialDeps {
  now?: () => Date;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const fail = (
  code: ShopifyCredentialFailureCode,
  message: string,
  opts: { requiresReconnect: boolean; retryable: boolean; classifiedCode?: ClassifiedShopifyError["code"] },
): ShopifyCredentialFailure => ({
  ok: false,
  code,
  classified: {
    code: opts.classifiedCode ?? "unknown",
    message,
    requiresReconnect: opts.requiresReconnect,
    retryable: opts.retryable,
  },
});

const REAUTH_MESSAGE =
  "AutoAds AI's access to your Shopify store has expired. Open AutoAds AI from your Shopify admin to restore it.";

function accessIsFresh(conn: ShopifyConnectionAttrs, now: Date): boolean {
  return (
    Boolean(conn.accessTokenEnc) &&
    conn.accessTokenExpiresAt instanceof Date &&
    conn.accessTokenExpiresAt.getTime() - now.getTime() > REFRESH_MARGIN_MS
  );
}

type FreshAccess =
  | { ok: true; accessToken: string; conn: ShopifyConnectionAttrs }
  | ShopifyCredentialFailure;

function decryptAccess(conn: ShopifyConnectionAttrs, workspaceId: string): string | null {
  try {
    return decryptCredential(
      conn.accessTokenEnc as CredentialEnvelope,
      shopifyEnvelopeContext(workspaceId, "accessTokenEnc"),
    );
  } catch {
    return null;
  }
}

/**
 * Refresh this workspace's token set under the per-shop lock. With `force`, refresh even
 * if the access token is still fresh (the Phase 4 refresh keeper, before the 90-day
 * refresh-token expiry).
 */
async function refreshUnderLock(
  workspaceId: string,
  app: ShopifyAppConfig,
  deps: Required<CredentialDeps>,
  force: boolean,
): Promise<FreshAccess> {
  const lockId = randomUUID();
  const claimed = await claimRefreshLock(workspaceId, lockId, deps.now(), LOCK_TTL_MS);

  if (!claimed) {
    // Someone else is refreshing. Wait for their result instead of refreshing again.
    const deadline = deps.now().getTime() + WAIT_FOR_PEER_MS;
    while (deps.now().getTime() < deadline) {
      await deps.sleep(POLL_MS);
      const conn = await findShopifyConnection(workspaceId);
      if (!conn) return fail("no_connection", "No Shopify store is connected.", { requiresReconnect: false, retryable: false });
      if (conn.needsReauthAt) return fail("needs_reauth", REAUTH_MESSAGE, { requiresReconnect: true, retryable: false, classifiedCode: "invalid_grant" });
      if (accessIsFresh(conn, deps.now()) && (!force || !conn.refreshLockId)) {
        const token = decryptAccess(conn, workspaceId);
        if (token) return { ok: true, accessToken: token, conn };
      }
    }
    return fail("refresh_busy", "Shopify access is being renewed. Try again in a moment.", {
      requiresReconnect: false,
      retryable: true,
      classifiedCode: "rate_limited",
    });
  }

  try {
    // Re-read under the lock: a peer may have refreshed just before we claimed it.
    const conn = await findShopifyConnection(workspaceId);
    if (!conn) return fail("no_connection", "No Shopify store is connected.", { requiresReconnect: false, retryable: false });
    if (!force && accessIsFresh(conn, deps.now())) {
      const token = decryptAccess(conn, workspaceId);
      if (token) return { ok: true, accessToken: token, conn };
    }
    if (!conn.refreshTokenEnc) {
      return fail("no_credential", REAUTH_MESSAGE, { requiresReconnect: true, retryable: false });
    }

    let refreshToken: string;
    try {
      refreshToken = decryptCredential(
        conn.refreshTokenEnc as CredentialEnvelope,
        shopifyEnvelopeContext(workspaceId, "refreshTokenEnc"),
      );
    } catch {
      await markShopifyError({ workspaceId, code: "unauthenticated", now: deps.now() });
      return fail("decrypt_failed", REAUTH_MESSAGE, { requiresReconnect: true, retryable: false, classifiedCode: "unauthenticated" });
    }

    const result = await refreshOfflineToken(conn.shopDomain, refreshToken, app, deps.fetchImpl);

    if (result.ok) {
      const now = deps.now();
      const stored = encryptTokenSet(result.tokens, workspaceId, now);
      const saved = await storeRefreshedTokens({
        workspaceId,
        lockId,
        tokens: stored,
        scopes: result.tokens.scopes.length > 0 ? result.tokens.scopes : null,
        now,
      });
      if (!saved) {
        // Our lock expired mid-refresh and the new tokens could not be saved. The old
        // refresh token is now retired, so the next refresh will fail terminally and the
        // next app open re-exchanges. Report it honestly rather than pretend success.
        return fail("refresh_failed", "Shopify access could not be renewed. Try again.", { requiresReconnect: false, retryable: true });
      }
      return { ok: true, accessToken: result.tokens.accessToken, conn: { ...conn, ...stored } as ShopifyConnectionAttrs };
    }

    if (result.kind === "terminal") {
      await markShopifyNeedsReauth(workspaceId, deps.now());
      await appendAuditLog({
        workspaceId,
        userId: null,
        action: "shopify.reauth_required",
        outcome: "failure",
        platform: "shopify",
        detail: { httpStatus: result.status },
      });
      return fail("needs_reauth", REAUTH_MESSAGE, { requiresReconnect: true, retryable: false, classifiedCode: "invalid_grant" });
    }

    // transient or malformed: keep the credential, report retryable.
    return fail("refresh_failed", "Shopify did not answer the access renewal. Try again shortly.", {
      requiresReconnect: false,
      retryable: true,
      classifiedCode: "network",
    });
  } finally {
    await releaseRefreshLock(workspaceId, lockId).catch(() => undefined);
  }
}

async function getFreshAccess(
  workspaceId: string,
  app: ShopifyAppConfig,
  deps: Required<CredentialDeps>,
): Promise<FreshAccess> {
  const conn = await findShopifyConnection(workspaceId);
  if (!conn) return fail("no_connection", "No Shopify store is connected.", { requiresReconnect: false, retryable: false });
  if (conn.needsReauthAt) {
    return fail("needs_reauth", REAUTH_MESSAGE, { requiresReconnect: true, retryable: false, classifiedCode: "invalid_grant" });
  }
  if (!conn.accessTokenEnc || !conn.refreshTokenEnc) {
    return fail("no_credential", REAUTH_MESSAGE, { requiresReconnect: true, retryable: false });
  }
  if (accessIsFresh(conn, deps.now())) {
    const token = decryptAccess(conn, workspaceId);
    if (token) return { ok: true, accessToken: token, conn };
    await markShopifyError({ workspaceId, code: "unauthenticated", now: deps.now() });
    return fail("decrypt_failed", REAUTH_MESSAGE, { requiresReconnect: true, retryable: false, classifiedCode: "unauthenticated" });
  }
  return refreshUnderLock(workspaceId, app, deps, false);
}

function withDefaults(deps: CredentialDeps): Required<CredentialDeps> {
  return {
    now: deps.now ?? (() => new Date()),
    fetchImpl: deps.fetchImpl ?? fetch,
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
  };
}

/**
 * Run `fn` with this workspace's Shopify access token, refreshing first if it is about to
 * expire. THE ONE DECRYPTION PATH. The shop domain comes from the same row as the token,
 * so a caller cannot pair one workspace's token with another's host.
 */
export async function withShopifyAccessToken<T>(
  workspaceId: string,
  fn: (ctx: ShopifyCallContext) => Promise<T>,
  depsIn: CredentialDeps = {},
): Promise<WithShopifyTokenResult<T>> {
  const deps = withDefaults(depsIn);
  let app: ShopifyAppConfig;
  try {
    app = loadShopifyAppConfig();
  } catch {
    return fail(
      "not_configured",
      "This app is not configured to call Shopify. Nothing about your store has been concluded and nothing was changed.",
      { requiresReconnect: false, retryable: false, classifiedCode: "service_disabled" },
    );
  }

  const access = await getFreshAccess(workspaceId, app, deps);
  if (!access.ok) return access;

  try {
    const value = await fn({
      accessToken: access.accessToken,
      shopDomain: access.conn.shopDomain,
      apiVersion: app.apiVersion,
      grantedScopes: access.conn.scopes ?? [],
    });
    return { ok: true, value };
  } catch (err) {
    const classified = classifyShopifyError(err);
    if (classified.requiresReconnect) {
      await markShopifyError({ workspaceId, code: classified.code, now: deps.now() });
    }
    return { ok: false, code: "call_failed", classified };
  }
  // The plaintext token goes out of scope here: not stored, cached, logged or returned.
}

/**
 * Force a refresh now (Phase 4 refresh keeper: keep the 90-day refresh token alive for
 * shops that have not opened the app). Returns only success/failure, never a token.
 */
export async function refreshShopifyCredentialNow(
  workspaceId: string,
  depsIn: CredentialDeps = {},
): Promise<{ ok: true } | ShopifyCredentialFailure> {
  const deps = withDefaults(depsIn);
  let app: ShopifyAppConfig;
  try {
    app = loadShopifyAppConfig();
  } catch {
    return fail("not_configured", "This app is not configured to call Shopify.", {
      requiresReconnect: false,
      retryable: false,
      classifiedCode: "service_disabled",
    });
  }
  const r = await refreshUnderLock(workspaceId, app, deps, true);
  return r.ok ? { ok: true } : r;
}
