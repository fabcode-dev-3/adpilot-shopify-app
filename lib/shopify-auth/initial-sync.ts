import type { ShopifyConnectionAttrs, WorkspaceAttrs } from "../db/models";
import { appendAuditLog } from "../db/repo/audit";
import { enqueueWorkspaceJob, type EnqueueResult } from "../queue/enqueue";
import type { ShopifyProductSyncPayload } from "../queue/payload";
import { SHOPIFY_REQUIRED_SCOPES } from "../shopify/scopes";

// ─────────────────────────────────────────────────────────────────────────────
// THE AUTOMATIC FIRST IMPORT (S10, Phase 5). Installing the app IS connecting the
// store (S4), so the product sync the SaaS merchant started by hand is queued here.
//
// ONE RUN PER INSTALL. The run id (which is also the job key, see payload.ts) is
// derived from the install moment: `install-<ms>`. Opening the app again before the
// worker has finished re-enqueues the SAME id, which BullMQ (and, after the claim, the
// `JobRun` unique index) refuses as a duplicate, so a merchant clicking around never
// starts a second walk. A reinstall is a new moment and gets one fresh sync, because
// product webhooks were not delivered while the app was uninstalled.
//
// WHEN IT RUNS:
//   · on the install or reinstall itself; and
//   · on a later open while NO sync outcome has ever been recorded for the
//     connection — the recovery path for an install that happened while Redis was
//     down. Once any outcome is stored (success, partial or failed) it never fires
//     again; a failed import is retried by the merchant's Re-sync, not on every open.
//
// It never throws into the install: a queue problem leaves the app usable, and the
// settings page says the import has not started.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * True once any sync outcome (success, partial, failed) has been recorded on the
 * connection. The model's default `"idle"` (and an absent value) means never.
 */
export function hasSyncOutcome(lastSyncStatus: string | null | undefined): boolean {
  return Boolean(lastSyncStatus) && lastSyncStatus !== "idle";
}

export function installSyncBatchId(workspace: Pick<WorkspaceAttrs, "installedAt" | "lastInstalledAt">): string {
  const moment = workspace.lastInstalledAt ?? workspace.installedAt;
  return `install-${moment.getTime()}`;
}

export function shouldQueueInstallSync(
  installOutcome: "installed" | "reinstalled" | "existing",
  connection: Pick<ShopifyConnectionAttrs, "accessTokenEnc" | "scopes" | "lastSyncStatus"> | null,
): boolean {
  if (!connection || !connection.accessTokenEnc) return false;
  const granted = new Set(connection.scopes ?? []);
  if (!SHOPIFY_REQUIRED_SCOPES.every((scope) => granted.has(scope))) return false;
  if (installOutcome !== "existing") return true;
  return !hasSyncOutcome(connection.lastSyncStatus);
}

export type QueueInstallSyncResult = EnqueueResult | { enqueued: false; reason: "skipped" | "error" };

export async function queueInstallSync(
  input: {
    workspace: WorkspaceAttrs;
    connection: ShopifyConnectionAttrs | null;
    installOutcome: "installed" | "reinstalled" | "existing";
    staffUserId: string | null;
    now: Date;
  },
  deps: { enqueue?: (payload: ShopifyProductSyncPayload) => Promise<EnqueueResult> } = {},
): Promise<QueueInstallSyncResult> {
  if (!shouldQueueInstallSync(input.installOutcome, input.connection)) {
    return { enqueued: false, reason: "skipped" };
  }
  const syncBatchId = installSyncBatchId(input.workspace);
  const enqueue =
    deps.enqueue ??
    ((p: ShopifyProductSyncPayload) =>
      enqueueWorkspaceJob("shopify.product_sync", { ...p, workspaceId: p.workspaceId }));
  try {
    const result = await enqueue({
      workspaceId: input.workspace._id,
      jobKey: syncBatchId,
      enqueuedByUserId: input.staffUserId,
      enqueuedAt: input.now.toISOString(),
      syncBatchId,
      // "initial" = started by the install, not by the merchant's Re-sync button.
      trigger: "initial",
    });
    // AUDITED AT THE INSTALL OR REINSTALL MOMENT ONLY (exactly once: the workspace upsert
    // reports that outcome to one caller). Later opens are not audited, enqueued or not:
    // found live, the queue reports a re-add of a WAITING job as freshly enqueued (its
    // duplicate check is time-based), so auditing every open wrote one row per page load.
    if (input.installOutcome !== "existing" && (result.enqueued || result.reason !== "duplicate")) {
      await appendAuditLog({
        workspaceId: input.workspace._id,
        userId: input.staffUserId,
        action: "connection.sync_requested",
        outcome: result.enqueued ? "success" : "refused",
        platform: "shopify",
        detail: {
          trigger: "initial",
          syncBatchId,
          ...(result.enqueued ? {} : { failure: result.reason }),
        },
      });
    }
    return result;
  } catch {
    return { enqueued: false, reason: "error" };
  }
}
