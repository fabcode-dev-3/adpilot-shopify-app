import type { WorkspaceAttrs } from "../db/models";
import { findShopifyConnection } from "../db/repo/shopify-connections";
import { countShopifyProducts } from "../db/repo/shopify-products";
import { findJobRun } from "../db/repo/job-runs";
import { describeSyncStatus, type SyncStatusView } from "../shopify/sync-status";
import { hasSyncOutcome, installSyncBatchId } from "../shopify-auth/initial-sync";

// ─────────────────────────────────────────────────────────────────────────────
// THE PRODUCT SYNC VIEW (Phase 5): one loader for the `GET /api/shopify/sync` route and
// the settings page's first paint, so the two cannot disagree. FREE: database reads only,
// no Shopify call, nothing metered (a page load never spends).
//
// THE RUN BEING TRACKED. `JobRun` is written by the WORKER'S CLAIM, so its presence or
// absence tells a queued job from a running one from one nothing is consuming. When the
// client names no run and no outcome has ever been stored, the run tracked is the
// install's automatic first import (S10), timed from the install moment.
//
// WORKSPACE-SCOPED: `findJobRun` takes the workspace first, so a batch id from another
// tenant reads as missing rather than as somebody else's run.
// ─────────────────────────────────────────────────────────────────────────────

export type ShopifySyncResponse =
  | { connected: false; note: string }
  | {
      connected: true;
      shopDomain: string;
      status: string;
      hasCredential: boolean;
      syncStatus: SyncStatusView;
      trackedBatchId: string | null;
      sync: {
        status: string | null;
        lastSyncedAt: string | null;
        lastErrorCode: string | null;
        lastErrorMessage: string | null;
        pages: number | null;
      };
      products: { total: number; available: number };
      /** The last webhook product refresh that could not be applied (null when none). */
      refreshProblem: { code: string; message: string; at: string } | null;
    };

export async function loadShopifySyncView(
  workspace: Pick<WorkspaceAttrs, "_id" | "installedAt" | "lastInstalledAt">,
  input: { batchId: string | null; enqueuedAt: Date | null; now: Date },
): Promise<ShopifySyncResponse> {
  const connection = await findShopifyConnection(workspace._id);
  if (!connection) {
    return {
      connected: false,
      note: "AutoAds AI has no access to this store's products. Reopen the app from your Shopify admin.",
    };
  }

  const counts = await countShopifyProducts(workspace._id);

  const tracksInstall = !input.batchId && !hasSyncOutcome(connection.lastSyncStatus);
  const batchId = input.batchId ?? (tracksInstall ? installSyncBatchId(workspace) : null);
  const enqueuedAt = tracksInstall
    ? (workspace.lastInstalledAt ?? workspace.installedAt)
    : input.enqueuedAt && !Number.isNaN(input.enqueuedAt.getTime())
      ? input.enqueuedAt
      : null;

  const run = batchId ? await findJobRun(workspace._id, "shopify.product_sync", batchId) : null;

  const syncStatus = describeSyncStatus({
    run,
    stored: {
      status: connection.lastSyncStatus,
      lastSyncedAt: connection.lastProductSyncAt ?? null,
      errorCode: connection.lastSyncErrorCode ?? null,
      errorMessage: connection.lastSyncErrorMessage ?? null,
      productCount: connection.lastSyncProductCount ?? null,
    },
    enqueuedAt,
    now: input.now,
  });

  // PRESENCE IS COMPUTED HERE, NOT IN THE RESPONSE BODY (credential-boundary scan).
  const hasCredential = connection.accessTokenEnc != null;

  return {
    connected: true,
    shopDomain: connection.shopDomain,
    status: connection.status,
    hasCredential,
    // Named `syncStatus` rather than `status`: `status` is the CONNECTION's.
    syncStatus,
    trackedBatchId: batchId,
    sync: {
      status: connection.lastSyncStatus ?? null,
      // NULL MEANS NEVER SYNCED, never zero.
      lastSyncedAt: connection.lastProductSyncAt?.toISOString() ?? null,
      lastErrorCode: connection.lastSyncErrorCode ?? null,
      // OUR sentence, written by `classifyShopifyError`. Never Shopify's.
      lastErrorMessage: connection.lastSyncErrorMessage ?? null,
      pages: connection.lastSyncPageCount ?? null,
    },
    products: counts,
    refreshProblem:
      connection.lastRefreshErrorAt && connection.lastRefreshErrorMessage
        ? {
            code: connection.lastRefreshErrorCode ?? "unknown",
            message: connection.lastRefreshErrorMessage,
            at: connection.lastRefreshErrorAt.toISOString(),
          }
        : null,
  };
}
