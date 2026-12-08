// Ported unchanged from the SaaS `components/campaigns/launched-rows.ts` (Phase 7) except
// `statsHref`, which no longer takes a workspace id (S3: URLs are `/app/...`).

// ─────────────────────────────────────────────────────────────────────────────
// WHICH SECTION A LAUNCHED CAMPAIGN BELONGS IN. **PURE.**
//
// ── THE LIST NEVER DECIDES THAT A CAMPAIGN WAS DELETED ──
//
// It reads `Campaign.localStatus`, which is written in exactly one place from a
// COMPLETED Google read (the reconcile route, whose `setLocalStatus` requires
// the instant the call succeeded — D1). So `removed` on this page traces back to
// Google having actually said so, and nothing here upgrades any other value
// into it.
//
// That is the whole reason this is a function with tests rather than a ternary
// in a table cell. The two failures it exists to prevent are opposites and both
// are expensive:
//
//   · `unknown` shown as `removed` — a merchant is told a live campaign is gone
//     and offered a relaunch, which creates a SECOND campaign on the same
//     budget. `unknown` means nobody has asked Google, or the read failed, and
//     "a failed read is never a finding".
//   · `removed` shown as a healthy launched campaign — which is the bug this
//     batch was reported for: the row sat in Launched looking normal while the
//     campaign no longer existed on the account.
//
// NO PLATFORM CALL IS MADE HERE OR ANYWHERE ON THE LIST PAGE. §3.6.5's rule is
// "no API call on page load", and a per-row presence read would be one Google
// call per campaign every time the page rendered. The merchant refreshes a
// campaign's status from its own overview, which is the existing mechanism and
// the only one.
// ─────────────────────────────────────────────────────────────────────────────

export interface LaunchedRow {
  id: string;
  /** The name to SHOW. Already through `displayCampaignName` by this point. */
  name: string;
  platform: "google" | "meta";
  type: string;
  /** `Campaign.localStatus` verbatim. Never re-derived. */
  status: string;
  statusConfirmedAt: Date | string | null;
  launchedAt: Date | string;
  /** One of the two, depending on the platform's stored unit. Never both. */
  budgetLabel:
    | { micros: number; currency: string | null }
    | { minorUnits: number; currency: string | null };
  pipelineId: string;
  /**
   * The build's own editable settings, for a row that offers Edit.
   *
   * Only populated for a Google row whose campaign is confirmed removed — a
   * live campaign's settings cannot be edited here (the route refuses it), so
   * carrying them would be shipping fields nothing can use. Absent on Meta
   * rows, which have no edit path at all.
   */
  editable?: {
    /**
     * The BUILD's own name, which is what the edit dialog writes.
     *
     * Not `name` above: that is the CAMPAIGN's name with the `[pipeline …]`
     * marker stripped, and after a relaunch it also carries "(relaunch 2)".
     * Pre-filling the edit field with it would rename the build to include a
     * suffix this app generates, and the next relaunch would then produce
     * "test00 (relaunch 2) (relaunch 3)".
     */
    name: string;
    objective: string;
    budgetDailyMicros: number;
    landingPageUrl: string | null;
    locationCode: number | null;
  } | null;
}

/**
 * Confirmed gone at the platform.
 *
 * ONE VALUE, and no synonyms. `unknown`, `paused`, `enabled` and anything a
 * future platform adds are all NOT this — a status we do not recognise is not
 * evidence that a campaign was deleted.
 */
export function isRemoved(row: Pick<LaunchedRow, "status">): boolean {
  return row.status === "removed";
}

export interface LaunchedPartition {
  /** Still a campaign to manage: serving, paused, or not yet confirmed. */
  active: LaunchedRow[];
  /** Confirmed removed at the platform. Needs attention. */
  removed: LaunchedRow[];
}

/**
 * Split the launched campaigns into the two sections the page renders.
 *
 * Newest first within each, by launch time — the same ordering the single list
 * had, so moving a row between sections is the only thing that changes about
 * where a merchant finds it.
 */
export function partitionLaunched(rows: readonly LaunchedRow[]): LaunchedPartition {
  const sorted = [...rows].sort(
    (a, b) => new Date(b.launchedAt).getTime() - new Date(a.launchedAt).getTime(),
  );
  return {
    active: sorted.filter((row) => !isRemoved(row)),
    removed: sorted.filter((row) => isRemoved(row)),
  };
}

/**
 * Where a launched campaign's stats live. Google and Meta have separate pages
 * because they read separate saved data; the row's `id` is OUR campaign id on
 * both, so it is always workspace-scoped.
 */
export function statsHref(row: Pick<LaunchedRow, "id" | "platform">): string {
  return row.platform === "meta"
    ? `/app/meta-campaigns/${row.id}/stats`
    : `/app/campaigns/${row.id}/stats`;
}
