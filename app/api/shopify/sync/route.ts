import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { findShopifyConnection } from "@/lib/db/repo/shopify-connections";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { enqueueWorkspaceJob } from "@/lib/queue/enqueue";
import { SHOPIFY_REQUIRED_SCOPES } from "@/lib/shopify/scopes";
import { loadShopifySyncView } from "@/lib/ui/shopify-sync-view";

// Ported from the SaaS `app/api/workspaces/[id]/connections/shopify/sync/route.ts`
// (Phase 5). Changes forced by S3/S4/S6/S10 only:
//   · the workspace comes from the verified session (`requireWorkspace`), not a URL id;
//   · `enqueuedByUserId` is the Shopify staff `sub` (S6);
//   · the "no connection" wording speaks of the install, not a connect step (S4);
//   · GET also tracks the AUTOMATIC first import (S10) when the client is not tracking
//     a run of its own and nothing has been recorded yet.

/**
 * Read the sync state. FREE — no Shopify call, no provider call, nothing
 * metered. Everything here is already stored (§3.6.5: a page load never spends).
 * The loader is shared with the settings page's first paint (`lib/ui/shopify-sync-view.ts`).
 */
export async function GET(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const { workspace } = auth;

  const url = new URL(request.url);
  const enqueuedAtRaw = url.searchParams.get("enqueuedAt");
  const view = await loadShopifySyncView(workspace, {
    batchId: url.searchParams.get("batchId"),
    enqueuedAt: enqueuedAtRaw ? new Date(enqueuedAtRaw) : null,
    now: new Date(),
  });
  return NextResponse.json(view);
}

/**
 * Start a product sync — every explicit re-sync (the first import is queued by the
 * install, S10).
 *
 * ── IT ENQUEUES; IT DOES NOT SYNC ── a catalogue is unbounded.
 * ── THE RUN ID IS THE JOB KEY ── a double-pressed Sync is ONE job.
 * ── IT REFUSES BEFORE IT ENQUEUES, AND SAYS WHY ──
 */
export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const { session, workspace } = auth;
  const userId = session.staffUserId ?? null;

  const connection = await findShopifyConnection(workspace._id);

  if (!connection || !connection.accessTokenEnc) {
    return NextResponse.json(
      {
        error:
          "AutoAds AI's access to this store has been removed or has expired. Reopen the app " +
          "from your Shopify admin to restore it.",
      },
      { status: 409 },
    );
  }

  // AS GRANTED, not as requested.
  const granted = new Set(connection.scopes ?? []);
  const missing = SHOPIFY_REQUIRED_SCOPES.filter((scope) => !granted.has(scope));
  if (missing.length > 0) {
    return NextResponse.json(
      {
        error:
          "AutoAds AI does not have permission to read this store's products. Reopen the app " +
          "from your Shopify admin and approve the requested access.",
        missingScopes: missing,
      },
      { status: 409 },
    );
  }

  const syncBatchId = crypto.randomUUID();
  // `initial` only when nothing has ever completed.
  const trigger = connection.lastProductSyncAt ? "manual" : "initial";

  const enqueued = await enqueueWorkspaceJob("shopify.product_sync", {
    workspaceId: workspace._id,
    jobKey: syncBatchId,
    enqueuedByUserId: userId,
    enqueuedAt: new Date().toISOString(),
    syncBatchId,
    trigger,
  });

  await appendAuditLog({
    workspaceId: workspace._id,
    userId,
    action: "connection.sync_requested",
    outcome: enqueued.enqueued ? "success" : "refused",
    platform: "shopify",
    detail: {
      trigger,
      syncBatchId,
      ...(enqueued.enqueued ? {} : { failure: enqueued.reason }),
    },
  });

  if (!enqueued.enqueued) {
    return NextResponse.json(
      {
        error:
          "The sync could not be started. Nothing about your products has changed — " +
          "the last successful sync still stands.",
        reason: enqueued.reason,
      },
      { status: 503 },
    );
  }

  return NextResponse.json(
    {
      queued: true,
      syncBatchId,
      trigger,
      note:
        "Reading your store's products. This runs in the background — nothing about " +
        "your campaigns or ads changes.",
    },
    { status: 202 },
  );
}
