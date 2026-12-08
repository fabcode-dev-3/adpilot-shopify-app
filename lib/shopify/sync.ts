import { normalizeProductPage, type NormalizedProduct } from "./products";
import type { ClassifiedShopifyError } from "./error-details";
import type { RawProductPage, ShopifyApiResult } from "./api";

// ─────────────────────────────────────────────────────────────────────────────
// THE PRODUCT SYNC. **PORTS ARE INJECTED — no import of the transport, the
// repository or a clock.** That is what makes every path below reachable from a
// fixture: pagination, a mid-walk failure, a revoked token, an empty store.
//
// ── THE WALK IS BOUNDED, AND THE BOUND IS A REFUSAL RATHER THAN A STOP ──
//
// `MAX_PAGES` exists because a cursor that never reports `hasNextPage: false`
// — a provider bug, or a page size of zero — would otherwise loop until the job
// timed out, having spent the workspace's whole Admin API allowance. Hitting it
// is reported as an INCOMPLETE run, not a complete one, which matters because
// only a complete run is allowed to delete anything (see below).
//
// ── ONLY A COMPLETE RUN DELETES ──
//
// Every row a run writes carries that run's `syncBatchId`. Rows still carrying
// an older one are products the store no longer returned — but that is only
// true if the whole catalogue was walked. A run that failed on page 4 of 9 has
// not seen pages 5–9, so deleting their rows would wipe most of a merchant's
// catalogue because one request timed out. The partial pages it DID write are
// kept: fresher data is still better data.
//
// ── AN EMPTY STORE AND A FAILED READ ARE NOT THE SAME THING ──
//
// "A failed read is never a finding." A revoked token that came back as HTTP
// 200 with an `errors[]` body is refused in the transport, precisely so it
// cannot arrive here as zero products and be applied as "the merchant deleted
// everything".
// ─────────────────────────────────────────────────────────────────────────────

/** The ceiling on pages one run may walk. 100 × 100 products = 10,000. */
export const MAX_PAGES = 100;

export type SyncOutcome =
  | {
      ok: true;
      /** True when the whole catalogue was walked and the batch is authoritative. */
      complete: boolean;
      pages: number;
      /** Products written or updated. */
      written: number;
      /** Nodes the normaliser could not use — no id, or no title. */
      skipped: number;
      /** Rows removed because the store no longer lists them. 0 on a partial run. */
      removed: number;
      /** Set when the walk stopped at `MAX_PAGES` rather than at the end. */
      truncated: boolean;
    }
  | {
      ok: false;
      classified: ClassifiedShopifyError;
      /** Pages successfully written before it failed. Their rows are KEPT. */
      pages: number;
      written: number;
    };

export interface SyncPorts {
  fetchPage: (input: {
    workspaceId: string;
    after: string | null;
  }) => Promise<ShopifyApiResult<RawProductPage>>;
  upsertPage: (
    workspaceId: string,
    products: readonly NormalizedProduct[],
    syncBatchId: string,
    now: Date,
  ) => Promise<{ written: number }>;
  /**
   * `runStartedAt` (Phase 5, S10): rows a product webhook refreshed at or after it are
   * spared, so a product created during the walk is not deleted by its cleanup.
   */
  deleteNotInBatch: (workspaceId: string, syncBatchId: string, runStartedAt: Date) => Promise<number>;
}

export async function syncShopifyProducts(
  input: { workspaceId: string; syncBatchId: string; now: Date },
  ports: SyncPorts,
): Promise<SyncOutcome> {
  let after: string | null = null;
  let pages = 0;
  let written = 0;
  let skipped = 0;
  let truncated = false;

  for (;;) {
    if (pages >= MAX_PAGES) {
      truncated = true;
      break;
    }

    const page: ShopifyApiResult<RawProductPage> = await ports.fetchPage({
      workspaceId: input.workspaceId,
      after,
    });

    if (!page.ok) {
      // THE PAGES ALREADY WRITTEN STAY. They are current data, and throwing
      // them away because a later request failed would make every partial
      // outage a regression.
      return { ok: false, classified: page.classified, pages, written };
    }

    const { products, skipped: pageSkipped } = normalizeProductPage(page.value.nodes);
    skipped += pageSkipped;

    const result = await ports.upsertPage(
      input.workspaceId,
      products,
      input.syncBatchId,
      input.now,
    );
    written += result.written;
    pages += 1;

    if (!page.value.hasNextPage) break;

    // A CURSOR THAT DOES NOT ADVANCE ENDS THE WALK. `hasNextPage: true` with no
    // `endCursor`, or the same cursor twice, would otherwise re-read one page
    // forever. Treated as the end AND reported as truncated, because the
    // catalogue was not provably finished — so nothing is deleted on its word.
    if (!page.value.endCursor || page.value.endCursor === after) {
      truncated = true;
      break;
    }
    after = page.value.endCursor;
  }

  const complete = !truncated;

  // ── only a complete run may delete ──────────────────────────────────────
  const removed = complete
    ? await ports.deleteNotInBatch(input.workspaceId, input.syncBatchId, input.now)
    : 0;

  return { ok: true, complete, pages, written, skipped, removed, truncated };
}
