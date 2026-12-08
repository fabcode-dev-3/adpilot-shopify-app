import type { KeywordSource } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// KEYWORD PROVENANCE — the ONE place `keywords.source` becomes a query. **PURE.**
//
// WHY THIS FILE EXISTS
//
// With one research source, "rows the analyser may classify" and "rows a fresh
// run replaces" are the same predicate, and the reference wrote that predicate
// out by hand in six places. With four sources the two ideas come apart, and they
// come apart in a way that SILENTLY DESTROYS DATA if any one copy is missed: a
// fresh CSV import's `deleteMany` would keep matching generated rows, so
// uploading a CSV would wipe an AI run, while the analyser's claim query would
// keep skipping them, so a generated set would never be classified at all. Both
// of those are invisible from the outside — a row nothing can claim is also a row
// nothing counts as pending.
//
// So the predicates are defined once, here, every caller imports them, and they
// are deliberately NOT interchangeable. There is one "may be classified" scope
// and one "what a fresh run of this source replaces" scope per source, and THE
// FOUR REPLACE SCOPES ARE MUTUALLY DISJOINT. That property is what lets a
// merchant keep a CSV import, a generated set, their own pasted list and a draw
// from the store pool on one pipeline at the same time.
//
// ── EVERY SCOPE TAKES `workspaceId` AND IT IS ALWAYS FIRST ──
//
// Tenancy invariant 1, and it is not decoration here: these fragments are spread
// into `deleteMany` calls. A delete scope missing its tenant clause is the single
// most destructive shape a query in this codebase can have, so the argument is
// required rather than optional-with-a-default, and there is no overload without
// it. The repository layer is the only caller.
//
// ── NO LEGACY BRANCH ──
//
// The reference's scopes each carry an `$or` for rows written before `source`
// existed (`{ source: null, isImported: true }`). This project's `source` is
// REQUIRED with a default, and Step 5 shipped `planner`/`manual`/`seed` before
// any row existed, so there is no unstamped row to rescue and no `$or` to plan
// around. If that ever stops being true the fix is a backfill, not a branch here.
// ─────────────────────────────────────────────────────────────────────────────

/** A Mongo filter fragment. Loose by design — these compose into model queries. */
type Filter = Record<string, unknown>;

/**
 * The sources whose rows the analysis driver may claim, classify and count.
 *
 * `seed` is absent and that is the load-bearing part. Seed rows record what the
 * research was BUILT FROM; sending them to the classifier would pay to classify
 * the seeds themselves. The reference omitted the equivalent guard from its first
 * version and ten onboarding seed terms reached a live campaign.
 */
export const ANALYZABLE_SOURCES: readonly KeywordSource[] = [
  "planner",
  "manual",
  "store",
  "generated",
];

/**
 * Rows the analysis driver may claim.
 *
 * `isSeed: false` as well as the source list, because the two say different
 * things: `source` is where a row came from, `isSeed` is what KIND of row it is,
 * and a seed row can carry any source. Belt and braces on the one query whose
 * mistake costs a model call per row.
 */
export function analyzableScope(workspaceId: string, pipelineId: string): Filter {
  return {
    workspaceId,
    pipelineId,
    isSeed: false,
    source: { $in: ANALYZABLE_SOURCES },
  };
}

/** Rows still awaiting a verdict — the pending count and the claim read this. */
export function unclassifiedScope(workspaceId: string, pipelineId: string): Filter {
  return { ...analyzableScope(workspaceId, pipelineId), verdict: { $in: [null] } };
}

/**
 * Rows whose claim has gone stale and may be re-claimed.
 *
 * This is what makes an interrupted run heal itself. A claim sets `verdict:
 * "processing"`, and without a staleness rule any row whose worker died mid-batch
 * — a timeout, a closed tab, a dropped connection — is permanently unclaimable.
 * Because a claimed row still counts as pending, the run's completion block then
 * never executes: no final counts, no negatives, no budget refresh. The reference
 * wedged exactly that way and had to add `claimedAt` afterwards.
 */
export function staleClaimScope(
  workspaceId: string,
  pipelineId: string,
  before: Date,
): Filter {
  return {
    ...analyzableScope(workspaceId, pipelineId),
    verdict: "processing",
    analysisClaimedAt: { $lt: before },
  };
}

/**
 * How long a claim is honoured before another worker may take the row.
 *
 * Longer than any single classification batch and shorter than a merchant's
 * patience. A value below the batch time would let two workers classify the same
 * rows and pay twice; a value far above it turns a crashed run into a wedge the
 * merchant has to wait out.
 */
export const STALE_CLAIM_MS = 5 * 60 * 1000;

/**
 * Rows a fresh run of ONE source replaces.
 *
 * Scoped to `source` alone (plus the tenant and pipeline), which is precisely
 * what makes the four scopes disjoint: re-importing a CSV cannot touch a pasted
 * list, and regenerating cannot touch either.
 *
 * `isSeed: false` keeps a regeneration of the KEYWORDS from deleting the SEEDS
 * that produced them — `seedScope` replaces those, and separating the two is what
 * lets a merchant regenerate seeds without losing a classified keyword set, which
 * the reference could not do (its seed delete dropped every keyword in the
 * pipeline).
 */
export function replaceScope(
  workspaceId: string,
  pipelineId: string,
  source: KeywordSource,
): Filter {
  return { workspaceId, pipelineId, isSeed: false, source };
}

/** The seed rows for one source — replaced when seeds are regenerated. */
export function seedScope(
  workspaceId: string,
  pipelineId: string,
  source: KeywordSource,
): Filter {
  return { workspaceId, pipelineId, isSeed: true, source };
}

/**
 * Rows that may be sent to Google Ads as real campaign keywords.
 *
 * `enabled: true` is the launch flag. `isSeed: { $ne: true }` is a GUARANTEE
 * layered on top of it rather than a second opinion — seed rows are written
 * `enabled: false` at the source, so this clause should never match anything.
 * It is here because the cost of the one insert that forgets the field is a live
 * Google Ads mutation and real spend on a merchant's account, and `$ne: true`
 * catches an absent field as well as a false one.
 *
 * Deliberately NOT applied to the other readers of `enabled` (the copy prompt,
 * the budget check, the stats joins). Fixing the WRITE corrects all of them at
 * once; this guard is placed at the one path whose mistake costs money.
 */
export function launchableScope(workspaceId: string, pipelineId: string): Filter {
  return { workspaceId, pipelineId, enabled: true, isSeed: { $ne: true } };
}

/**
 * Which provenance cohort a row belongs to.
 *
 * Used by the analysis driver to decide whether a claimed batch is the FIRST
 * batch of its OWN research run, rather than merely "not the first thing this
 * pipeline ever classified". That distinction is load-bearing: only the first
 * batch of a cohort generates negative keywords, so treating a new generated run
 * on top of an existing CSV import as a continuation means the keywords are
 * classified and zero negatives are produced — which is exactly what the
 * reference shipped and had to fix.
 */
export function cohortOf(row: { source: KeywordSource }): KeywordSource {
  return row.source;
}

/** Merchant-facing label for a source. One wording, so the UI cannot invent one. */
export function describeSource(source: KeywordSource): string {
  switch (source) {
    case "planner":
      return "Keyword Planner CSV";
    case "manual":
      return "Added by you";
    case "seed":
      return "Research seed";
    case "store":
      return "Your store's keyword pool";
    case "generated":
      return "Generated for this campaign";
  }
}
