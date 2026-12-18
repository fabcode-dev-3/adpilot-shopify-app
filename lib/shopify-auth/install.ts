import { upsertWorkspaceForShop, updateWorkspaceShopInfo, findWorkspaceAnyState } from "../db/repo/workspaces";
import { findShopifyConnection, storeExchangedTokens } from "../db/repo/shopify-connections";
import { appendAuditLog } from "../db/repo/audit";
import type { ShopifyConnectionAttrs, WorkspaceAttrs } from "../db/models";
import { encryptTokenSet } from "../shopify/credentials";
import { fetchShopInfo, type ShopifyApiDeps } from "../shopify/api";
import { loadShopifyAppConfig } from "./app-config";
import { exchangeForOfflineToken } from "./token-exchange";
import type { ShopSession } from "./session";
import { queueInstallSync, type QueueInstallSyncResult } from "./initial-sync";
import type { EnqueueResult } from "../queue/enqueue";
import type { ShopifyProductSyncPayload } from "../queue/payload";

// ─────────────────────────────────────────────────────────────────────────────
// INSTALLATION = CONNECTION (S4). Called on every app open with a VERIFIED session.
//
//   1. Upsert the workspace for the verified shop (atomic, unique shopDomain).
//   2. Run TOKEN EXCHANGE (`expiring=1`) ONLY when there is no usable credential: first
//      install, reinstall, needs-reauth, a decrypt failure, or a refresh token about to
//      expire. NEVER on every request — a new exchange retires the worker's tokens.
//   3. Fill the shop details from the Admin API once (S8).
//
// Idempotent. Cheap when already installed (two indexed reads).
//
// KNOWN NARROW RACE, accepted and self-healing: two tabs opening a brand-new install at
// the same instant may both exchange; the later write wins. If the surviving tokens were
// the retired pair, the next refresh fails terminally, the row is marked needs-reauth,
// and the next app open exchanges again.
// ─────────────────────────────────────────────────────────────────────────────

/** Re-exchange when the refresh token has less than this left (keeps a margin). */
const REFRESH_TOKEN_MIN_REMAINING_MS = 24 * 60 * 60_000;

export type EnsureInstalledResult =
  | {
      ok: true;
      workspace: WorkspaceAttrs;
      installOutcome: "installed" | "reinstalled" | "existing";
      exchanged: boolean;
      /** Phase 5 (S10): what happened to the automatic first product import. */
      initialSync: QueueInstallSyncResult;
    }
  | { ok: false; reason: "retry_session" | "exchange_failed" | "not_configured" };

export function needsTokenExchange(conn: ShopifyConnectionAttrs | null, now: Date): boolean {
  if (!conn) return true;
  if (!conn.refreshTokenEnc || !conn.accessTokenEnc) return true;
  if (conn.needsReauthAt) return true;
  if (conn.status === "revoked") return true;
  // A token the Admin API rejected is recorded as `invalid_grant` (a 401 or 404 on a call, see
  // `classifyShopifyError`) or `unauthenticated` (a token we could not decrypt). Both mean the
  // stored credential is unusable and only a fresh exchange can replace it. Before this
  // list included `invalid_grant`, a store whose token was refused stayed broken after the
  // merchant reopened the app (found tracing three failed product refreshes, 2026-12-18).
  // The exchange clears the error, so this cannot repeat on every open.
  if (conn.status === "error" && (conn.lastErrorCode === "unauthenticated" || conn.lastErrorCode === "invalid_grant")) {
    return true;
  }
  if (!(conn.refreshTokenExpiresAt instanceof Date)) return true;
  return conn.refreshTokenExpiresAt.getTime() - now.getTime() < REFRESH_TOKEN_MIN_REMAINING_MS;
}

export async function ensureInstalled(
  session: ShopSession,
  // Phase 3: the shop query is metered (rate limit + ledger), so its stores are injectable too.
  deps: Pick<ShopifyApiDeps, "fetchImpl" | "now" | "rateLimitStore" | "costLedger"> & {
    /** Phase 5: injectable so tests can observe the automatic first import without Redis. */
    enqueueSync?: (payload: ShopifyProductSyncPayload) => Promise<EnqueueResult>;
  } = {},
): Promise<EnsureInstalledResult> {
  const now = deps.now?.() ?? new Date();
  let app;
  try {
    app = loadShopifyAppConfig();
  } catch {
    return { ok: false, reason: "not_configured" };
  }

  const { workspace, outcome } = await upsertWorkspaceForShop(session.shop, now);
  const conn = await findShopifyConnection(workspace._id);

  let exchanged = false;
  if (outcome !== "existing" || needsTokenExchange(conn, now)) {
    const result = await exchangeForOfflineToken(session.shop, session.idToken, app, deps.fetchImpl);
    if (!result.ok) {
      // 400 = the ID token expired in flight: App Bridge retries with a fresh one.
      return { ok: false, reason: result.kind === "invalid_subject_token" ? "retry_session" : "exchange_failed" };
    }
    await storeExchangedTokens({
      workspaceId: workspace._id,
      shopDomain: session.shop,
      tokens: encryptTokenSet(result.tokens, workspace._id, now),
      scopes: result.tokens.scopes,
      connectedByUserId: session.staffUserId,
      now,
    });
    exchanged = true;
  }

  if (outcome === "installed" || outcome === "reinstalled") {
    await appendAuditLog({
      workspaceId: workspace._id,
      userId: session.staffUserId,
      action: outcome === "installed" ? "app.installed" : "app.reinstalled",
      outcome: "success",
      platform: "shopify",
    });
  }

  let current = workspace;
  if (!workspace.shopInfoFetchedAt) {
    // Best effort: a failed read leaves the fields absent ("—" in the UI), never guessed.
    const info = await fetchShopInfo(workspace._id, {
      fetchImpl: deps.fetchImpl,
      now: deps.now,
      rateLimitStore: deps.rateLimitStore,
      costLedger: deps.costLedger,
    });
    if (info.ok) {
      current =
        (await updateWorkspaceShopInfo(workspace._id, {
          name: info.value.name,
          websiteUrl: info.value.primaryDomainUrl,
          currencyCode: info.value.currencyCode,
          now,
        })) ?? workspace;
    } else {
      current = (await findWorkspaceAnyState(workspace._id)) ?? workspace;
    }
  }

  // S10 (Phase 5): the first product import is automatic. Never throws.
  const initialSync: QueueInstallSyncResult = await queueInstallSync(
    {
      workspace: current,
      connection: exchanged ? await findShopifyConnection(workspace._id) : conn,
      installOutcome: outcome,
      staffUserId: session.staffUserId,
      now,
    },
    { enqueue: deps.enqueueSync },
  );

  return { ok: true, workspace: current, installOutcome: outcome, exchanged, initialSync };
}
