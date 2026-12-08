import { matchCompetitorBrand } from "./brand-filter";

// ─────────────────────────────────────────────────────────────────────────────
// PARSING A GOOGLE KEYWORD PLANNER EXPORT, and the deterministic pre-filter every
// keyword source runs afterwards. **PURE — no I/O, no clock, no DB.**
//
// The merchant downloads "Keyword ideas → Download keyword ideas" from Keyword
// Planner and uploads the file. What arrives is not a tidy CSV:
//
//   • it may be UTF-16 LE or BE with a BOM, because that is what Google's
//     download produces on Windows for several locales;
//   • it may be comma- or TAB-separated, depending on locale and export version;
//   • it carries several PREAMBLE rows (the account, the date range) above the
//     real header, so the header is not line 1;
//   • numeric cells carry thousands separators and percent signs, and an
//     unmeasured cell is `"--"`, not empty.
//
// Every one of those is a real shape the reference met in production, and every
// one of them turns into a silently empty import if it is not handled — which is
// the worst failure available here, because an empty import looks exactly like a
// store with no keyword demand.
//
// ── `--` IS NOT ZERO, AND THAT RULE IS THE WHOLE OF `parseNum` ──
//
// Google writes `--` where it measured nothing. Reading that as `0` would turn
// "we do not know the volume" into "this keyword has no searches", and the
// pre-filter below EXCLUDES on zero volume. So `parseNum` returns null, the model
// stores the field absent, and `PreFilterOptions.unmeasured` exists so a row whose
// metrics were never read is not judged on metrics it does not have.
//
// ── STORED ROW COUNT AND REGISTER ITEM V6 ──
//
// The parsed rows become `Keyword` documents with `source: "planner"`. That is
// the one source register item **V6** covers, which is why provenance is stamped
// at the parse boundary rather than inferred later.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One row of the export.
 *
 * EVERY METRIC IS NULLABLE and null means NOT MEASURED. A Keyword Planner export
 * and a keyword-research API both legitimately omit volumes and bids for
 * long-tail terms, so a required-number shape here would force a fabricated zero
 * at the parse boundary — the exact conversion this module refuses to make.
 */
export interface PlannerRow {
  keyword: string;
  avgMonthlySearches: number | null;
  /** `"Low" | "Medium" | "High" | "Unknown"` — normalized, never raw. */
  competition: string;
  competitionIndex: number | null;
  /** Top-of-page bid range, in the export's MAJOR currency units, not micros. */
  bidLow: number | null;
  bidHigh: number | null;
  /** Trend columns, kept as the strings they are — `"+90%"`, `"-100%"`, `"0%"`. */
  trend3m: string;
  trendYoy: string;
}

/**
 * Export header → field. Lowercased keys, because the export's capitalisation
 * varies between locales and versions and matching on it would drop columns.
 */
const HEADER_MAP: Readonly<Record<string, keyof PlannerRow>> = {
  keyword: "keyword",
  "avg. monthly searches": "avgMonthlySearches",
  competition: "competition",
  "competition (indexed value)": "competitionIndex",
  "top of page bid (low range)": "bidLow",
  "top of page bid (high range)": "bidHigh",
  "three month change": "trend3m",
  "yoy change": "trendYoy",
};

/** How far into the file the header row is looked for, past the preamble. */
export const MAX_PREAMBLE_LINES = 20;

/**
 * Most rows accepted from one upload.
 *
 * A CEILING ON A MULTI-TENANT WRITE, not a Google limit. One merchant uploading a
 * 200,000-row export must not be able to turn one request into 200,000 documents
 * in a shared database, and the cap is reported (`truncated`) rather than applied
 * silently — a merchant who is told 5,000 of 12,000 rows were read can split the
 * file, where one who is not told simply has a wrong campaign.
 */
export const MAX_PLANNER_ROWS = 5_000;

function decodeBuffer(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  // UTF-16 LE BOM: FF FE. Checked before BE, because BE's FE FF is not a prefix
  // of it and the order therefore cannot matter — stated so nobody "fixes" it.
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(buf);
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(buf);
  }
  return new TextDecoder("utf-8").decode(buf);
}

/** `null` for a blank or `--` cell. See the header: `--` is not zero. */
function parseNum(raw: string): number | null {
  const cleaned = raw.replace(/[,%\s]/g, "");
  if (!cleaned || cleaned === "--" || cleaned === "-") return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parseTrend(raw: string): string {
  if (!raw || raw === "--" || raw === "-") return "0%";
  return raw.trim();
}

function parseCompetition(raw: string): string {
  const value = raw.trim().toLowerCase();
  if (value === "low") return "Low";
  if (value === "medium") return "Medium";
  if (value === "high") return "High";
  return "Unknown";
}

/**
 * Splits one line, respecting double-quoted fields.
 *
 * Keyword Planner quotes any cell containing a comma and escapes an inner quote
 * by doubling it, so a naive `split(",")` shreds every keyword with a comma in
 * it. The tab dialect never quotes, so it takes the fast path.
 */
function splitLine(line: string, delimiter: string): string[] {
  if (delimiter === "\t") return line.split("\t").map((cell) => cell.trim());

  const cells: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

/** Raised when the upload is not a Keyword Planner export at all. */
export class PlannerParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlannerParseError";
  }
}

export interface PlannerParseResult {
  rows: PlannerRow[];
  /** Data lines skipped because they carried no keyword. Reported, never silent. */
  skipped: number;
  /** True when `MAX_PLANNER_ROWS` cut the file short. */
  truncated: boolean;
  /** Which dialect was detected, so a support question is answerable. */
  delimiter: "comma" | "tab";
}

/**
 * Parses an uploaded export.
 *
 * THROWS rather than returning an empty result when no header row is found, and
 * the message names the exact menu path that produces a valid file. An empty
 * result would be indistinguishable from a store with no keyword demand, and the
 * merchant would go looking for the problem in their business.
 */
export function parsePlannerCsv(buffer: ArrayBuffer): PlannerParseResult {
  const text = decodeBuffer(buffer);
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");

  let headerIndex = -1;
  let delimiter = ",";

  for (let i = 0; i < Math.min(lines.length, MAX_PREAMBLE_LINES); i += 1) {
    for (const candidate of [",", "\t"]) {
      if (splitLine(lines[i], candidate)[0]?.toLowerCase() === "keyword") {
        headerIndex = i;
        delimiter = candidate;
        break;
      }
    }
    if (headerIndex !== -1) break;
  }

  if (headerIndex === -1) {
    const preview = lines
      .slice(0, 3)
      .map((line) => line.slice(0, 100))
      .filter(Boolean)
      .join(" | ");
    throw new PlannerParseError(
      `Could not find the "Keyword" header row in the first ${MAX_PREAMBLE_LINES} lines of ` +
        "this file. Make sure you are uploading the CSV downloaded from Google Keyword " +
        "Planner (Keyword ideas → Download keyword ideas). " +
        `File preview: ${preview || "(empty file)"}`,
    );
  }

  const headers = splitLine(lines[headerIndex], delimiter).map((h) => h.toLowerCase());
  const columns: Array<keyof PlannerRow | null> = headers.map(
    (header) => HEADER_MAP[header] ?? null,
  );

  const keywordColumn = columns.indexOf("keyword");
  const rows: PlannerRow[] = [];
  let skipped = 0;
  let truncated = false;

  for (let i = headerIndex + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;

    if (rows.length >= MAX_PLANNER_ROWS) {
      truncated = true;
      break;
    }

    const cells = splitLine(line, delimiter);
    const keyword = cells[keywordColumn]?.trim() ?? "";
    if (!keyword || keyword === "--") {
      skipped += 1;
      continue;
    }

    const cell = (field: keyof PlannerRow): string => {
      const index = columns.indexOf(field);
      return index >= 0 ? (cells[index] ?? "").trim() : "";
    };

    rows.push({
      keyword,
      avgMonthlySearches: parseNum(cell("avgMonthlySearches")),
      competition: parseCompetition(cell("competition")),
      competitionIndex: parseNum(cell("competitionIndex")),
      bidLow: parseNum(cell("bidLow")),
      bidHigh: parseNum(cell("bidHigh")),
      trend3m: parseTrend(cell("trend3m")),
      trendYoy: parseTrend(cell("trendYoy")),
    });
  }

  return { rows, skipped, truncated, delimiter: delimiter === "\t" ? "tab" : "comma" };
}

// ─────────────────────────────────────────────────────────────────────────────
// THE SHARED PRE-FILTER
//
// Runs on EVERY source — the CSV, the store pool, a generated set and a pasted
// list — because the rules below are about the keyword, not about where it came
// from. Running it per source would be four copies free to drift, which is the
// shape this whole area of the codebase keeps having to undo.
// ─────────────────────────────────────────────────────────────────────────────

export interface ExcludedRow extends PlannerRow {
  reason: string;
}

export interface PreFilterResult {
  keep: PlannerRow[];
  /** Every drop, WITH its reason. A drop with no reason is not a drop, it is a loss. */
  excluded: ExcludedRow[];
}

export interface PreFilterOptions {
  /**
   * Lower-cased keywords whose metrics could NOT be read.
   *
   * For these the three DATA-QUALITY rules are skipped, while dedupe and the
   * competitor-brand refusal still apply.
   *
   * This exists because those three rules are FINDINGS about a keyword and each
   * one reads a missing number as the number zero. That inference is sound for a
   * Keyword Planner CSV and for the store's researched pool — both carry metrics
   * by construction, so a blank really does mean nothing was measured there. It
   * is NOT sound for a keyword the merchant typed whose enrichment call failed:
   * excluding it as "Zero search volume" would report a measurement that was
   * never taken and silently delete a keyword chosen on purpose. Same rule the
   * budget check and the conversion-health gate hold — a failed read is not a
   * finding.
   */
  unmeasured?: ReadonlySet<string>;
}

/**
 * Deterministically removes rows that are unusable, before any model sees them.
 *
 * The order is deliberate and each position is argued:
 *
 *   1. DEDUPE — cheapest, and a duplicate is a duplicate whatever else is true.
 *   2. COMPETITOR BRAND — before any metric is looked at, because a high-volume,
 *      healthy-trend "wayfair wall art" is still a search for a different shop,
 *      so the data-quality questions below are the wrong ones to ask about it.
 *   3. the `unmeasured` bypass — after 1 and 2, since neither depends on a metric.
 *   4–6. the three data-quality rules.
 */
export function preFilterRows(
  rows: readonly PlannerRow[],
  options?: PreFilterOptions,
): PreFilterResult {
  const seen = new Set<string>();
  const keep: PlannerRow[] = [];
  const excluded: ExcludedRow[] = [];

  for (const row of rows) {
    const lower = row.keyword.toLowerCase().trim();

    if (seen.has(lower)) {
      excluded.push({ ...row, reason: "Duplicate keyword" });
      continue;
    }
    seen.add(lower);

    const brand = matchCompetitorBrand(row.keyword);
    if (brand) {
      excluded.push({ ...row, reason: brand.reason });
      continue;
    }

    if (options?.unmeasured?.has(lower)) {
      keep.push(row);
      continue;
    }

    if (row.trendYoy === "-100%") {
      excluded.push({ ...row, reason: "Keyword is dead (YoY -100%)" });
      continue;
    }

    if ((row.avgMonthlySearches ?? 0) === 0) {
      excluded.push({ ...row, reason: "Zero search volume" });
      continue;
    }

    if (row.competition === "Unknown" && (row.avgMonthlySearches ?? 0) <= 50) {
      excluded.push({
        ...row,
        reason: "Insufficient data (Unknown competition, volume ≤ 50)",
      });
      continue;
    }

    keep.push(row);
  }

  return { keep, excluded };
}

/**
 * Rows back as CSV text, for the classifier prompt.
 *
 * The classifier is handed the SAME column layout the merchant uploaded, so the
 * prompt describes a format the model has seen a great deal of, and so a support
 * question ("what did you send it?") has a literal answer.
 */
export function rowsToCsvText(rows: readonly PlannerRow[]): string {
  const header =
    "Keyword,Avg. monthly searches,Competition,Competition indexed value," +
    "Top of page bid low range,Top of page bid high range,Three month change,YoY change";

  const lines = rows.map((row) =>
    [
      `"${row.keyword.replace(/"/g, '""')}"`,
      row.avgMonthlySearches ?? "",
      row.competition,
      row.competitionIndex ?? "",
      row.bidLow ?? "",
      row.bidHigh ?? "",
      row.trend3m,
      row.trendYoy,
    ].join(","),
  );

  return [header, ...lines].join("\n");
}

/**
 * Major currency units → micros, or undefined.
 *
 * AT THE PARSE BOUNDARY, because everything downstream of here stores and reasons
 * in micros and a second conversion elsewhere is a second rounding. `undefined`
 * rather than `0` for an unmeasured bid, for the reason the whole header gives.
 */
export function toMicros(value: number | null | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.round(value * 1_000_000);
}
