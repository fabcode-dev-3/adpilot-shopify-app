import type { PlannerRow } from "../keywords/planner-parser";

// ─────────────────────────────────────────────────────────────────────────────
// THE STORE'S RESEARCHED KEYWORD POOL — reading it back out. **PURE.**
//
// The pool lives on `store_crawls.seedPool`, which is a `Mixed` path: the
// database hands back whatever was written, so NOTHING that comes out of it may
// be trusted to be a `PlannerRow[]` without checking. That matters more here than
// it looks — these rows flow straight into the shared pre-filter and then into
// `keywords` documents, so one malformed entry becomes a keyword row with an
// undefined bid, and the budget check then averages it into a verdict a merchant
// acts on.
//
// The pool belongs to the STORE, not to any one campaign. It describes the
// catalogue one crawl saw, so a second campaign for the same store draws from it
// rather than paying to research the same terms again — which is the whole reason
// this is a Workspace-level asset and `store` is a first-class keyword source.
//
// ── WHY THE DRAW IS THE FIRST N AND NOT A SAMPLE ──
//
// The expansion writes the pool in a PER-SEED ROUND ROBIN — seed 1's best
// keyword, then seed 2's best, and so on — precisely so no single theme takes the
// whole set. Taking a PREFIX of that ordering therefore preserves the spread
// across product lines automatically, while taking a random sample would destroy
// it.
//
// The prefix is also DETERMINISTIC, which is what the rest of the keyword
// pipeline already requires of itself: `compareByLaunchRank` breaks ties on the
// keyword text specifically so two runs over the same data launch the same
// keywords. A campaign that drew a different slice each time would make the
// launch set unreproducible for no gain — what actually varies per campaign is
// the CLASSIFICATION, which is run fresh against that campaign's own settings.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Whether a stored value is usable as a `PlannerRow`.
 *
 * `keyword` is the only genuinely required field. Every other one is nullable on
 * the real type, because a Keyword Planner export and a metrics API both
 * legitimately omit volumes and bids for long-tail terms — so this checks the
 * shape that would BREAK A CONSUMER, not a shape that would reject real data.
 */
export function isPlannerRow(value: unknown): value is PlannerRow {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return typeof row.keyword === "string" && row.keyword.trim().length > 0;
}

export interface PoolReadResult {
  rows: PlannerRow[];
  /** Entries the stored pool held that were not usable. REPORTED, never silent. */
  dropped: number;
}

/**
 * Normalises a stored pool into rows the keyword pipeline can consume.
 *
 * Missing optional fields are filled with the same `null` the CSV parser
 * produces, so a stored row and a freshly parsed one are INDISTINGUISHABLE
 * downstream. That is not tidiness: `preFilterRows` branches on
 * `avgMonthlySearches`, `competition`, `bidLow`, `bidHigh`, `trend3m` and
 * `trendYoy`, and `undefined` against `null` changes which branch it takes.
 */
export function toPlannerRows(stored: unknown): PoolReadResult {
  if (!Array.isArray(stored)) return { rows: [], dropped: 0 };

  const rows: PlannerRow[] = [];
  let dropped = 0;

  for (const entry of stored) {
    if (!isPlannerRow(entry)) {
      dropped += 1;
      continue;
    }
    const row = entry as unknown as Record<string, unknown>;
    rows.push({
      keyword: String(row.keyword).trim(),
      avgMonthlySearches: numberOrNull(row.avgMonthlySearches),
      competition: typeof row.competition === "string" ? row.competition : "Unknown",
      competitionIndex: numberOrNull(row.competitionIndex),
      bidLow: numberOrNull(row.bidLow),
      bidHigh: numberOrNull(row.bidHigh),
      trend3m: typeof row.trend3m === "string" ? row.trend3m : "",
      trendYoy: typeof row.trendYoy === "string" ? row.trendYoy : "",
    });
  }

  return { rows, dropped };
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export interface SeedPoolDraw {
  rows: PlannerRow[];
  /** How many usable rows the stored pool held in total. */
  poolSize: number;
  /** Unusable entries in the stored pool. */
  dropped: number;
  /**
   * True when the pool was SMALLER than the requested draw.
   *
   * Reported rather than padded, because there is nothing honest to pad with —
   * and a campaign that quietly got 40 keywords when it asked for 200 is one the
   * merchant will judge on its results without knowing why it was thin.
   */
  exhausted: boolean;
}

/** Most keywords one campaign draws from the pool. See `MAX_KEYWORDS_PER_LAUNCH`. */
export const DEFAULT_POOL_DRAW = 300;

/** Draws a campaign's keyword rows out of the store's pool. */
export function drawFromSeedPool(stored: unknown, limit = DEFAULT_POOL_DRAW): SeedPoolDraw {
  const { rows, dropped } = toPlannerRows(stored);
  const take = Math.max(0, limit);
  return {
    rows: rows.slice(0, take),
    poolSize: rows.length,
    dropped,
    exhausted: rows.length < take,
  };
}

/**
 * What the merchant is told about the draw.
 *
 * An empty pool is described as "nothing has looked yet", NOT as "your store has
 * no keywords". Those are different facts and only one of them is true — the pool
 * is advisory (see `ADVISORY_REQUIREMENTS`), so a store can be perfectly well set
 * up and simply not have had its expansion run.
 */
export function describePoolDraw(draw: SeedPoolDraw): string {
  if (draw.poolSize === 0) {
    return (
      "Your store's keyword pool is empty — the research step has not run for this store " +
      "yet, which is not the same as your store having no keyword demand. Run it from " +
      "store settings, or use a Keyword Planner CSV or your own list instead."
    );
  }
  const droppedNote =
    draw.dropped > 0
      ? ` ${draw.dropped} stored ${draw.dropped === 1 ? "entry was" : "entries were"} unreadable and skipped.`
      : "";
  if (draw.exhausted) {
    return (
      `Took all ${draw.poolSize} keywords from your store's pool — fewer than this campaign ` +
      `asked for.${droppedNote}`
    );
  }
  return (
    `Took the top ${draw.rows.length} of ${draw.poolSize} keywords in your store's pool, ` +
    `spread across your product lines rather than taken from one.${droppedNote}`
  );
}
