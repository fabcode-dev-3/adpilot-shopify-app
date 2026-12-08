import type {
  KeywordFunnelStage,
  KeywordPriority,
  KeywordVerdict,
} from "@/lib/domain/vocabulary";

// Ported from ../adpilot-saas/components/campaigns/keywords/helpers.ts (Phase 7). Every
// formatter and verdict/priority rule is unchanged. CHANGED (forced by Rule 1): the SaaS
// imported `BadgeTone` from its own `components/ui/Badge`, which is not ported; the same
// union is declared here, and `polarisBadgeTone` maps it onto an `s-badge` tone at render.

/** The SaaS badge tones, kept as the helpers' vocabulary (the tests pin these values). */
export type BadgeTone = "neutral" | "brand" | "success" | "warning" | "danger" | "info" | "outline";

/** The Polaris `s-badge` tone that draws a SaaS tone. */
export type PolarisBadgeTone = "neutral" | "info" | "success" | "warning" | "critical";

export function polarisBadgeTone(tone: BadgeTone): PolarisBadgeTone {
  switch (tone) {
    case "danger":
      return "critical";
    case "brand":
      return "info";
    case "outline":
      return "neutral";
    default:
      return tone;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// How a stored keyword row is READ. **PURE — no I/O, no React.**
//
// Separate from the table that renders it, because every one of these is a
// decision about honesty rather than about layout, and each is a place the
// reference's table quietly lied:
//
//   • ABSENCE IS NOT ZERO. A keyword nobody measured has no volume — not a
//     volume of 0. Rendering `null` as `0` puts an unmeasured term at the bottom
//     of a sort beside genuinely dead ones, and a merchant drops it for a reason
//     that was never measured. Every formatter here returns an em dash for null
//     and a number only for a number.
//
//   • A BID RANGE NEEDS BOTH ENDS. One end alone is not a range, and showing it
//     as though it were invites reading a low bid as the whole story.
//
//   • A TREND IS A STRING FROM GOOGLE, not a computed figure. It is passed
//     through and never parsed into a number we would then be responsible for.
// ─────────────────────────────────────────────────────────────────────────────

/** Nothing measured this. Not zero, not "0", not blank. */
export const NOT_MEASURED = "—";

export function formatVolume(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return NOT_MEASURED;
  return value.toLocaleString("en-US");
}

/**
 * Micros to a displayed amount.
 *
 * No currency symbol: the account's currency comes from the Google connection
 * and is shown once in the column header rather than repeated on every row,
 * where a wrong symbol would be repeated a thousand times.
 */
export function formatBid(micros: number | null | undefined): string {
  if (typeof micros !== "number" || !Number.isFinite(micros)) return NOT_MEASURED;
  return (micros / 1_000_000).toFixed(2);
}

/** Both ends, or nothing. Half a range is not a range. */
export function formatBidRange(
  low: number | null | undefined,
  high: number | null | undefined,
): string {
  const lowText = formatBid(low);
  const highText = formatBid(high);
  if (lowText === NOT_MEASURED || highText === NOT_MEASURED) return NOT_MEASURED;
  return `${lowText} – ${highText}`;
}

/** Google's own word. Passed through, never re-bucketed into our own scale. */
export function formatCompetition(value: string | null | undefined): string {
  if (!value) return NOT_MEASURED;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "unknown") return NOT_MEASURED;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase();
}

/**
 * A trend string as Google gave it — `"+90%"`, `"-100%"`.
 *
 * `"0%"` IS SHOWN AS ABSENCE, and that is not an arbitrary choice: in this
 * codebase `"0%"` IS the no-data shape. `parsePlannerCsv` turns an EMPTY trend
 * cell into `"0%"` (planner-parser.ts, `parseTrend`), and `unmeasuredRow` in
 * `manual-keywords.ts` fills both trend fields with `"0%"` for a keyword nobody
 * measured. So a genuinely flat keyword and a keyword with no trend data reach
 * this function as the same string, and nothing downstream can separate them.
 *
 * Given that, the two possible displays are not symmetric. Showing `"0%"` on an
 * unmeasured row asserts "demand is flat, and we measured it" about a term a
 * merchant typed thirty seconds ago — a claim the data cannot support, on the
 * column most likely to make them drop a keyword. Showing an em dash on a truly
 * flat one says only "we do not know", which is the weaker and recoverable
 * error. So the ambiguity resolves to absence.
 *
 * Fixing this properly means keeping null and `"0%"` apart at the two ingest
 * points rather than here — recorded as a gap rather than done, because both
 * are shared with the classifier prompt, which reads `"0%"` deliberately.
 */
export function formatTrend(value: string | null | undefined): string {
  if (value === null || value === undefined) return NOT_MEASURED;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "0%") return NOT_MEASURED;
  return trimmed;
}

export function formatScore(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return NOT_MEASURED;
  return String(Math.round(value));
}

// ── the three classifier verdicts, and what they look like ──────────────────

export function verdictLabel(verdict: KeywordVerdict | null | undefined): string {
  switch (verdict) {
    case "include":
      return "INCLUDE";
    case "review":
      return "REVIEW";
    case "exclude":
      return "EXCLUDE";
    case "processing":
      return "ANALYZING";
    default:
      // Not "UNKNOWN": the row has simply not been through the classifier, and
      // saying so is the difference between "we do not know" and "we looked and
      // could not tell".
      return "NOT ANALYZED";
  }
}

export function verdictTone(verdict: KeywordVerdict | null | undefined): BadgeTone {
  switch (verdict) {
    case "include":
      return "success";
    case "review":
      return "warning";
    case "exclude":
      return "danger";
    case "processing":
      return "info";
    default:
      return "neutral";
  }
}

export function priorityLabel(priority: KeywordPriority | null | undefined): string {
  if (!priority) return NOT_MEASURED;
  return priority.charAt(0).toUpperCase() + priority.slice(1);
}

export function priorityTone(priority: KeywordPriority | null | undefined): BadgeTone {
  switch (priority) {
    case "critical":
      return "danger";
    case "high":
      return "brand";
    case "medium":
      return "info";
    case "low":
      return "neutral";
    default:
      return "outline";
  }
}

/**
 * Funnel stages are shown in Google's own initialisms.
 *
 * BOFU/MOFU/TOFU rather than "bottom of funnel": these are the words the
 * reference's merchants read for a year, and they fit a column that also has to
 * hold a bid range.
 */
export function funnelLabel(stage: KeywordFunnelStage | null | undefined): string {
  if (!stage) return NOT_MEASURED;
  return stage.toUpperCase();
}

export function matchTypeLabel(matchType: string | null | undefined): string {
  switch (matchType) {
    case "exact":
      return "Exact";
    case "phrase":
      return "Phrase";
    case "broad":
      return "Broad";
    default:
      return NOT_MEASURED;
  }
}

/** The ad group a keyword is planned into, or an explicit "not grouped yet". */
export function adGroupLabel(name: string | null | undefined): string {
  return name && name.trim() !== "" ? name : "Ungrouped";
}

// ── PAGING THE RESULTS TABLE ─────────────────────────────────────────────────

/** Rows per page in the Keyword Planner results table. */
export const KEYWORD_PAGE_SIZE = 1000;

export interface KeywordPage {
  /** The page actually shown, 1-based, clamped into range. */
  page: number;
  pageCount: number;
  /** Inclusive start / exclusive end into the full list. */
  start: number;
  end: number;
  total: number;
  /** True when there is more than one page, i.e. when a pager is worth showing. */
  paged: boolean;
}

/**
 * Which slice of `total` rows to show. The requested page is CLAMPED, not trusted:
 * removing rows (or a filter) can leave the page the merchant was on past the end,
 * and an empty table under a pager that says "page 4 of 3" is worse than the last
 * real page. Pure, so that case is a unit test rather than a surprise.
 */
export function pageOf(total: number, requested: number, size: number = KEYWORD_PAGE_SIZE): KeywordPage {
  const safeTotal = Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
  const pageCount = Math.max(1, Math.ceil(safeTotal / size));
  const page = Math.min(Math.max(1, Math.floor(Number.isFinite(requested) ? requested : 1)), pageCount);
  const start = (page - 1) * size;
  return { page, pageCount, start, end: Math.min(start + size, safeTotal), total: safeTotal, paged: pageCount > 1 };
}
