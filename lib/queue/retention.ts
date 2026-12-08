// ─────────────────────────────────────────────────────────────────────────────
// THE RETENTION POLICY, AS CODE (spec §3.5.4, decision D2).
//
// §2.1: "Retention is a first-class part of every schema. No collection
// carrying Google- or Meta-derived data ships without a stated retention window
// and the mechanism that enforces it."
//
// A TABLE IN A MARKDOWN FILE IS NOT A MECHANISM. This is the same table, in
// TypeScript, with a test asserting each window equals the number the spec
// states — so a window cannot be quietly changed here without the test failing,
// and cannot be changed in the spec without this file disagreeing.
//
// `present` IS THE HONEST PART. Most of these collections do not exist yet:
// they arrive in Step 5. Registering them NOW, with their windows, means:
//   · the numbers are recorded before the schema that needs them is written,
//     which is the order §2.1 asks for;
//   · a Step-5 collection that ships without a sweep is a FAILING TEST here
//     (`every present collection has an executable sweep`), not something
//     discovered thirteen months later when nothing has ever been pruned;
//   · nothing in this file pretends to sweep a collection that does not exist.
//     A sweep reporting "0 removed" for a nonexistent collection would be a
//     fabricated all-clear, which is the same class of error as treating a
//     failed read as a finding.
//
// ONE WINDOW IS NOT FROM THE SPEC AND SAYS SO: `job_runs`. It is our own
// operational bookkeeping, holds no Google- or Meta-authored data, and is
// marked `source: "step-4"` so it can never be mistaken for a policy row.
// ─────────────────────────────────────────────────────────────────────────────

/** Calendar-ish months. 30.44 days is the mean Gregorian month. */
const MONTH_MS = 30.436875 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function monthsAgo(now: Date, months: number): Date {
  return new Date(now.getTime() - months * MONTH_MS);
}

export function daysAgo(now: Date, days: number): Date {
  return new Date(now.getTime() - days * DAY_MS);
}

/**
 * How a window is enforced. Not every window is a cron sweep, and conflating
 * them would mean writing a sweep for data that has no age column.
 */
export type RetentionMechanism =
  /** Delete rows older than the cutoff. */
  | "age_sweep"
  /** Delete rows older than the cutoff, but only once they are settled. */
  | "settled_age_sweep"
  /** Keep the newest N per Workspace; delete the rest. */
  | "prune_to_latest"
  /** Overwritten by the next fetch; removed by the disconnect handler. */
  | "overwrite_on_fetch"
  /** Removed by the Workspace-deletion cascade, not by age. */
  | "workspace_cascade"
  /** A Mongo TTL index removes it with no application involvement. */
  | "ttl_index"
  /** Never written in the first place — the strongest mechanism there is. */
  | "never_written";

export interface RetentionRule {
  /** The Mongo collection name, or a description for a non-collection rule. */
  collection: string;
  /** Months, days, a keep-count, or null where the window is not age-based. */
  window:
    | { kind: "months"; months: number }
    | { kind: "days"; days: number }
    | { kind: "latest"; keep: number }
    | { kind: "minutes"; minutes: number }
    | { kind: "event"; description: string };
  mechanism: RetentionMechanism;
  /**
   * Does this collection exist in the codebase today? A rule for a collection
   * that does not exist is a recorded decision, never a claim that it is being
   * enforced.
   */
  present: boolean;
  /**
   * Is it workspace-scoped for the sweep? `audit_logs` is NOT, deliberately —
   * see `AUDIT_SWEEP_NOTE`.
   */
  workspaceScoped: boolean;
  /** Where the number comes from. `"step-4"` means it is not a spec row. */
  source: "spec-3.5.4" | "spec-3.6.4" | "decision-S5" | "step-4";
  reason: string;
}

/**
 * `audit_logs` is swept BY AGE ALONE, without a `workspaceId` filter, and that
 * looks like a breach of tenancy invariant 1 until you say why it is not.
 *
 * The audit log is the one collection that OUTLIVES its Workspace (spec §5.2
 * step 6): after a cascade, its rows point at a workspace id that no longer
 * resolves. A per-workspace sweep could therefore never reach them, and they
 * are exactly the rows the 24-month window exists to bound.
 *
 * What makes it safe is the shape of the operation rather than the filter: it
 * is a `deleteMany({ createdAt: { $lt: cutoff } })` that returns a COUNT and
 * never a document. It reads no tenant data, returns no tenant data, and cannot
 * be used to read across tenants. The repository function says so at its
 * definition too.
 */
export const AUDIT_SWEEP_NOTE =
  "Swept by age with no workspaceId filter: audit rows outlive their Workspace by design " +
  "(spec §5.2 step 6), so a per-workspace sweep could never reach the rows the 24-month " +
  "window is for. The operation returns a count and never a document.";

export const RETENTION_POLICY: readonly RetentionRule[] = [
  // ── the §3.5.4 rows, in the spec's order ─────────────────────────────────
  {
    collection: "oauth_flow_states",
    window: { kind: "minutes", minutes: 10 },
    mechanism: "ttl_index",
    // Phase 6: OAuthFlowState returned with S7 (TTL index + the cron's expired-flow purge).
    present: true,
    workspaceScoped: false,
    source: "spec-3.5.4",
    reason:
      "Authorization codes, state, nonce and PKCE verifiers: 10 minutes. A TTL index " +
      "removes an abandoned flow even if the application layer were bypassed; the " +
      "sweep below is a backstop for an environment where the index has not been built.",
  },
  // `password_reset_tokens` (a SaaS step-4 row) is NOT PORTED: there are no passwords in
  // this app (S13, S6). Removed in Phase 4 together with the cron's purge of it.
  {
    collection: "campaign_reports",
    window: { kind: "months", months: 13 },
    mechanism: "age_sweep",
    present: true,
    workspaceScoped: true,
    source: "spec-3.5.4",
    reason: "13 months (D2) covers year-on-year comparison and nothing beyond it.",
  },
  {
    collection: "meta_insights",
    window: { kind: "months", months: 13 },
    mechanism: "age_sweep",
    present: true,
    workspaceScoped: true,
    source: "step-4",
    reason:
      "Saved Meta Insights aggregates — the Meta counterpart of `campaign_reports`, on the " +
      "same 13-month window (D2). Not a §3.5.4 row: that table predates Meta stats. A Mongo " +
      "TTL on `date` is the floor under this sweep.",
  },
  {
    collection: "assistant_conversations",
    window: { kind: "months", months: 13 },
    mechanism: "age_sweep",
    present: true,
    workspaceScoped: true,
    source: "step-4",
    reason:
      "AI assistant conversations, 13 months from their LAST activity — the same window as " +
      "the reports (D2). Not a §3.5.4 row: our own records of the merchant's own words, no " +
      "platform data. Workspace deletion and a user's own delete stay immediate; a Mongo TTL " +
      "on `updatedAt` is the floor under this sweep.",
  },
  {
    collection: "assistant_messages",
    window: { kind: "months", months: 13 },
    mechanism: "age_sweep",
    present: true,
    workspaceScoped: true,
    source: "step-4",
    reason:
      "AI assistant messages, 13 months from when each was written, so an active " +
      "conversation's oldest turns still age out. Not a §3.5.4 row: our own data. A Mongo TTL " +
      "on `createdAt` is the floor under this sweep.",
  },
  {
    collection: "assistant_action_proposals",
    window: { kind: "months", months: 13 },
    mechanism: "age_sweep",
    present: true,
    workspaceScoped: true,
    source: "step-4",
    reason:
      "AI assistant guided-action proposals (Phase 4), 13 months from creation — the same " +
      "window as the messages that present them. Not a §3.5.4 row: our own records (a target " +
      "reference, a hash and the action's own result sentence), no platform data. What was " +
      "actually changed on Meta is kept in the change log. A Mongo TTL on `createdAt` is the floor.",
  },
  {
    collection: "meta_recommendations",
    window: { kind: "days", days: 90 },
    mechanism: "settled_age_sweep",
    present: true,
    workspaceScoped: true,
    source: "step-4",
    reason:
      "Meta recommendations: the same 90 days §3.5.4 gives settled campaign recommendations. " +
      "Only DECIDED or superseded rows age out; a pending one stays until it is decided or replaced.",
  },
  {
    collection: "optimizer_logs",
    window: { kind: "months", months: 13 },
    mechanism: "age_sweep",
    present: true,
    workspaceScoped: true,
    source: "spec-3.5.4",
    reason:
      "13 months (D2), the same window as the reports it explains — an optimizer log " +
      "outliving the CampaignReport it was computed from would be a conclusion with no " +
      "recoverable basis.",
  },
  {
    collection: "optimizer_decision_logs",
    window: { kind: "months", months: 13 },
    mechanism: "age_sweep",
    present: false,
    workspaceScoped: true,
    source: "spec-3.5.4",
    reason:
      "13 months (D2), and NEVER unpruned. The reference's 'append-mostly and never " +
      "pruned' does not survive multi-tenancy.",
  },
  {
    collection: "campaign_recommendations",
    window: { kind: "days", days: 90 },
    mechanism: "settled_age_sweep",
    present: false,
    workspaceScoped: true,
    source: "spec-3.5.4",
    reason:
      "Working set is kept; SETTLED rows go at 90 days. The sweep must not remove an " +
      "open recommendation however old it is — hence a distinct mechanism.",
  },
  {
    collection: "campaign_change_logs",
    window: { kind: "months", months: 24 },
    mechanism: "age_sweep",
    present: true,
    workspaceScoped: true,
    source: "spec-3.5.4",
    reason: "24 months — it is the record of what we changed on a merchant's account.",
  },
  {
    collection: "store_crawls",
    window: { kind: "latest", keep: 3 },
    mechanism: "prune_to_latest",
    // Flipped to true in Step 5 (store knowledge), together with the sweep in
    // `retention-sweep.ts` that executes it. The two move in one commit on
    // purpose: `present: true` with no sweep makes the rule EXECUTABLE and
    // unexecuted, and `present: false` with the collection live is a table that
    // no longer describes the schema.
    present: true,
    workspaceScoped: true,
    source: "spec-3.5.4",
    reason:
      "Life of the Workspace, superseded snapshots pruned to the latest 3. Age-based " +
      "pruning would be wrong: a Workspace that has not been crawled in two years still " +
      "needs its most recent crawl.",
  },
  {
    collection: "pipelines.shoppingFeedSnapshot",
    window: { kind: "event", description: "until the next fetch; deleted on disconnect" },
    mechanism: "overwrite_on_fetch",
    present: false,
    workspaceScoped: true,
    source: "spec-3.5.4",
    reason:
      "Derived snapshot, overwritten by the next fetch. No cron sweep: there is at most " +
      "one, and the disconnect handler removes it.",
  },
  {
    collection: "audit_logs",
    window: { kind: "months", months: 24 },
    mechanism: "age_sweep",
    present: true,
    workspaceScoped: false,
    source: "spec-3.6.4",
    reason:
      "24 months — deliberately longer than the data it describes, which is its job. " +
      AUDIT_SWEEP_NOTE,
  },
  {
    collection: "raw search terms",
    window: { kind: "event", description: "none — not written" },
    mechanism: "never_written",
    present: false,
    workspaceScoped: false,
    source: "spec-3.5.4",
    reason:
      "D8: search-term mining is a live read; only the normalized decision is stored. " +
      "Blocked on register item V4 for any change. The strongest retention mechanism " +
      "there is, and the reason this row exists is so that it is a CHECKED absence.",
  },
  {
    collection: "generated images / S3 objects",
    window: { kind: "event", description: "life of the Workspace" },
    mechanism: "workspace_cascade",
    // FLIPPED IN STEP 6d: generated images now exist. `workspace_cascade` is
    // not an age sweep, so this is still (correctly) not in `executableRules` —
    // the mechanism is `deleteWorkspaceObjects(workspaceId)` inside
    // `deleteWorkspaceCascade`, plus the `creative_assets` rows that point at
    // them. Nothing prunes them by age, and that is the recorded decision (D57):
    // an age window here would delete the image out of a merchant's live ad.
    present: true,
    workspaceScoped: true,
    source: "spec-3.5.4",
    reason:
      "Removed with the adpilot-shopify/workspaces/{workspaceId}/ prefix by the deletion " +
      "cascade (D39), together with the creative_assets rows that address them. Not " +
      "pruned by age: the bytes are referenced by a live Meta ad through an image_hash " +
      "Meta holds, so deleting them on a timer would degrade a running campaign.",
  },
  {
    collection: "shopify_products",
    window: { kind: "event", description: "life of the Workspace" },
    mechanism: "workspace_cascade",
    present: true,
    workspaceScoped: true,
    // NOT FROM §3.5.4 — that table predates the Shopify integration. Recorded
    // with its own source so the number is a decision somebody made rather than
    // one inferred from a neighbouring row.
    source: "step-4",
    reason:
      "The merchant's own product listings, overwritten in place by each sync and removed " +
      "by the shop erasure (S5: Shopify's shop/redact, or the 25-day backstop after an " +
      "uninstall). No age window: a product that has not changed in two years is still on " +
      "the merchant's shelf, and pruning it would silently shrink the catalogue a future ad " +
      "can reference.",
  },
  {
    collection: "refresh / long-lived tokens",
    window: { kind: "event", description: "life of the connection" },
    mechanism: "workspace_cascade",
    present: true,
    workspaceScoped: true,
    source: "spec-3.5.4",
    reason:
      "Destroyed on a Google/Meta disconnect and immediately on app/uninstalled (S5), never " +
      "on a timer. Enforced by the credential destroyers, not by a sweep. The Shopify " +
      "refresh token is kept alive (not deleted) by the daily refresh-token keeper.",
  },

  // ── decision S5 (replaces the SaaS D11 soft-delete row, Phase 4) ─────────
  {
    collection: "workspaces (uninstalled)",
    window: { kind: "days", days: 25 },
    mechanism: "age_sweep",
    present: true,
    workspaceScoped: false,
    source: "decision-S5",
    reason:
      "Shopify sends shop/redact about 48 hours after an uninstall and requires erasure " +
      "within 30 days. The erasure runs when shop/redact arrives; this row is the BACKSTOP " +
      "for a webhook that never arrives: every shop uninstalled more than 25 days ago is " +
      "enumerated by the cron (listUninstalledBefore) and fanned out as shop.redact jobs. " +
      "Credentials were already destroyed at the uninstall, so the window holds inert data.",
  },

  // ── this project's own operational data. NOT a spec row. ─────────────────
  {
    collection: "job_runs",
    window: { kind: "days", days: 30 },
    mechanism: "age_sweep",
    present: true,
    workspaceScoped: true,
    source: "step-4",
    reason:
      "Our own claim/idempotency bookkeeping. 30 days: long enough to investigate a " +
      "wedge, short enough that the collection does not grow without bound. Holds no " +
      "Google- or Meta-authored data, which is why it is not a §3.5.4 row.",
  },
  {
    collection: "workspace_usage",
    window: { kind: "months", months: 13 },
    mechanism: "age_sweep",
    present: true,
    workspaceScoped: true,
    source: "step-4",
    reason:
      "Cost and operation counters. 13 months to match the reporting window, so a " +
      "year-on-year usage question can be answered for as long as a year-on-year " +
      "performance question can. Our own figures, not platform data.",
  },
];

/** Every rule that a cron sweep can actually execute today. */
export function executableRules(): RetentionRule[] {
  return RETENTION_POLICY.filter(
    (rule) =>
      rule.present &&
      (rule.mechanism === "age_sweep" ||
        rule.mechanism === "settled_age_sweep" ||
        rule.mechanism === "prune_to_latest" ||
        rule.mechanism === "ttl_index"),
  );
}

export interface RetentionCutoff {
  collection: string;
  cutoff: Date | null;
  keep: number | null;
  mechanism: RetentionMechanism;
  workspaceScoped: boolean;
}

/**
 * Turn the policy into concrete cutoffs for a given instant.
 *
 * Separate from the sweep itself so the arithmetic is testable without a
 * database — the numbers are the part that must be right.
 */
export function planRetentionSweep(now: Date): RetentionCutoff[] {
  return executableRules().map((rule) => {
    switch (rule.window.kind) {
      case "months":
        return {
          collection: rule.collection,
          cutoff: monthsAgo(now, rule.window.months),
          keep: null,
          mechanism: rule.mechanism,
          workspaceScoped: rule.workspaceScoped,
        };
      case "days":
        return {
          collection: rule.collection,
          cutoff: daysAgo(now, rule.window.days),
          keep: null,
          mechanism: rule.mechanism,
          workspaceScoped: rule.workspaceScoped,
        };
      case "minutes":
        return {
          collection: rule.collection,
          cutoff: new Date(now.getTime() - rule.window.minutes * 60_000),
          keep: null,
          mechanism: rule.mechanism,
          workspaceScoped: rule.workspaceScoped,
        };
      case "latest":
        return {
          collection: rule.collection,
          cutoff: null,
          keep: rule.window.keep,
          mechanism: rule.mechanism,
          workspaceScoped: rule.workspaceScoped,
        };
      case "event":
        return {
          collection: rule.collection,
          cutoff: null,
          keep: null,
          mechanism: rule.mechanism,
          workspaceScoped: rule.workspaceScoped,
        };
    }
  });
}

export function findRule(collection: string): RetentionRule | undefined {
  return RETENTION_POLICY.find((rule) => rule.collection === collection);
}
