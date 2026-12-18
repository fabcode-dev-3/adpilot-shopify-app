import { fetchProductPage } from "../../shopify/api";
import { syncShopifyProducts } from "../../shopify/sync";
import {
  upsertProductPage,
  deleteProductsNotInBatch,
  countShopifyProducts,
} from "../../db/repo/shopify-products";
import {
  claimProductSyncLock,
  recordShopifySyncFailure,
  recordShopifySyncSuccess,
  releaseProductSyncLock,
} from "../../db/repo/shopify-connections";
import { JOB_TIMEOUT_MS } from "../claims";
import type { ShopifyProductSyncPayload } from "../payload";
import type { JobHandler, JobHandlerResult } from "./types";

/** Longer than one attempt may run, so a live walk never loses its lock. */
export const PRODUCT_SYNC_LOCK_TTL_MS = JOB_TIMEOUT_MS["shopify.product_sync"] + 60_000;

// ─────────────────────────────────────────────────────────────────────────────
// Sync a Workspace's Shopify catalogue, from the worker. Thin — every decision
// is in `lib/shopify/sync.ts`, which takes injectable ports and is
// fixture-tested, and in `lib/shopify/api.ts`, which is the metered door.
//
// THE TRANSLATION IS THE JUDGEMENT THIS FILE MAKES, and there are two:
//
//   · **A REVOKED OR MISSING CREDENTIAL IS NOT A RETRYABLE FAILURE.** The
//     classification already says so (`requiresReconnect`), and retrying would
//     spend three attempts learning the same thing while the merchant sees
//     nothing. It returns `not_authorized`, which the queue does not retry, and
//     the reason is already on the connection row.
//   · **A PARTIAL RUN IS A SUCCESS FOR THE QUEUE AND A `partial` FOR THE
//     MERCHANT.** Its pages were written and are current; retrying the whole
//     walk would not improve them. What it must not do is claim the catalogue
//     is complete, because only a complete run is allowed to delete.
// ─────────────────────────────────────────────────────────────────────────────

export const shopifyProductSyncHandler: JobHandler<"shopify.product_sync"> = async (ctx) =>
  runShopifyProductSync({
    workspaceId: ctx.payload.workspaceId,
    syncBatchId: ctx.payload.syncBatchId,
    trigger: ctx.payload.trigger,
    now: ctx.now,
  });

export interface RunProductSyncInput {
  workspaceId: string;
  syncBatchId: string;
  trigger: ShopifyProductSyncPayload["trigger"];
  now: Date;
  /**
   * How long the per-shop lock is held. Defaults to the worker's figure. The inline
   * fallback (see `app/api/shopify/sync/route.ts`) passes its function's own limit, so a
   * run the platform kills cannot hold the lock for the worker's ten minutes.
   */
  lockTtlMs?: number;
}

/**
 * The whole product sync, as one function. The worker's handler calls it, and so does the
 * Sync button's inline fallback when no worker is running: ONE implementation, so the two
 * paths cannot drift (lock, walk, stored outcome, partial/complete rules).
 */
export async function runShopifyProductSync(input: RunProductSyncInput): Promise<JobHandlerResult> {
  const { workspaceId, syncBatchId, trigger } = input;
  const ctx = { now: input.now };
  const lockTtlMs = input.lockTtlMs ?? PRODUCT_SYNC_LOCK_TTL_MS;

  // ── ONE FULL SYNC AT A TIME PER SHOP (Phase 5) ──────────────────────────────
  // Two walks under different batch ids would each delete the other's rows in their
  // end-of-run cleanup. A second run waits (`claim_held` is retried with backoff);
  // the run already walking reads the whole catalogue anyway.
  if (!(await claimProductSyncLock(workspaceId, syncBatchId, ctx.now, lockTtlMs))) {
    return { ok: false, failure: { kind: "claim_held" }, detail: { trigger, waitingFor: "product_sync" } };
  }

  let outcome: Awaited<ReturnType<typeof syncShopifyProducts>>;
  try {
    outcome = await syncShopifyProducts(
      { workspaceId, syncBatchId, now: ctx.now },
      {
        fetchPage: (input) => fetchProductPage(input),
        upsertPage: upsertProductPage,
        deleteNotInBatch: deleteProductsNotInBatch,
      },
    );
  } finally {
    await releaseProductSyncLock(workspaceId, syncBatchId).catch(() => undefined);
  }

  if (!outcome.ok) {
    await recordShopifySyncFailure({
      workspaceId,
      code: outcome.classified.code,
      message: outcome.classified.message,
      now: ctx.now,
    });

    // COUNTS AND CODES ONLY. `scrubAuditDetail` runs over this on the way to
    // the audit log, and nothing here is a provider payload anyway.
    const detail = {
      trigger,
      pagesWritten: outcome.pages,
      productsWritten: outcome.written,
      code: outcome.classified.code,
    };

    if (outcome.classified.requiresReconnect) {
      return { ok: false, failure: { kind: "not_authorized" }, detail };
    }
    if (outcome.classified.retryable) {
      return {
        ok: false,
        failure: { kind: "platform", code: outcome.classified.code },
        detail,
      };
    }
    return { ok: false, failure: { kind: "not_authorized" }, detail };
  }

  // The count is read back from the database rather than taken from the run, so
  // the number a merchant sees is what is actually stored — a partial run's
  // `written` would understate a catalogue that already had rows.
  const counts = await countShopifyProducts(workspaceId);

  await recordShopifySyncSuccess({
    workspaceId,
    complete: outcome.complete,
    productCount: counts.total,
    pageCount: outcome.pages,
    now: ctx.now,
  });

  return {
    ok: true,
    detail: {
      trigger,
      complete: outcome.complete,
      truncated: outcome.truncated,
      pages: outcome.pages,
      written: outcome.written,
      skipped: outcome.skipped,
      removed: outcome.removed,
      total: counts.total,
      available: counts.available,
    },
  };
};
