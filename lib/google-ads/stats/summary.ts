import {
  change,
  deriveMetrics,
  sumMetrics,
  type Derived,
  type DerivedMetrics,
  type RawMetrics,
} from "./derived";
import { datesInWindow, previousWindow, type StatsWindow } from "./window";
import type { CampaignObjective } from "../../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// ASSEMBLING THE STATS VIEW. **PURE — the rows are read by the caller.**
//
// Takes stored daily rows and a window and produces what a merchant reads: the
// totals, the derived rates, the period-on-period change, a daily series for a
// chart, and — the part that takes the most care — an honest statement of what
// the figures do and do not cover.
//
// ── COVERAGE IS REPORTED, NOT IMPLIED ──
//
// A 30-day window with 4 days of stored rows is not a 30-day answer. The
// reference renders whatever it has under a "Last 30 days" heading, so a
// campaign launched last Tuesday shows a month's label over a week's spend and
// every per-day average is wrong by a factor of four.
//
// Here `coverage` says how many of the window's days have a row and
// `describeCoverage` puts it in a sentence. The figures are still shown — they
// are real — but nobody has to work out that the label overstates them.
//
// ── AND A DAY WITH NO ROW IS NOT A DAY WITH NO SPEND ──
//
// Those are different facts and only the sync knows which: Google returns no row
// for a day a paused campaign did not serve, AND returns nothing at all when the
// read failed. `sumMetrics` counts only the days that carry a figure, so a
// missing day never drags an average down — see `derived.ts`.
//
// ── WHICH METRIC LEADS DEPENDS ON THE OBJECTIVE ──
//
// A sales campaign is judged on return, a leads campaign on cost per lead, a
// traffic campaign on cost per click. Showing all three to everybody and letting
// the merchant pick the relevant one is how a dashboard becomes wallpaper, so
// `headlineMetric` names the one that answers the question they actually asked
// when they chose an objective.
// ─────────────────────────────────────────────────────────────────────────────

/** One stored day. `dateKey` is the account-local calendar day. */
export interface DailyRow extends RawMetrics {
  dateKey: string;
}

export interface WindowCoverage {
  /** Days in the window. */
  days: number;
  /** Days with a stored row. */
  daysWithData: number;
  /** Window days that have no stored row at all. */
  missingDays: string[];
  /** True when every day in the window has a row. */
  complete: boolean;
}

export interface StatsSummary {
  window: StatsWindow;
  totals: RawMetrics;
  derived: DerivedMetrics;
  coverage: WindowCoverage;
  /** The previous window of equal length, when there is anything to compare. */
  comparison: {
    window: StatsWindow;
    totals: RawMetrics;
    derived: DerivedMetrics;
    coverage: WindowCoverage;
    changes: {
      impressions: Derived;
      clicks: Derived;
      costMicros: Derived;
      conversions: Derived;
      conversionValueMicros: Derived;
    };
  } | null;
  /** The daily series, one entry per window day, ASCENDING, gaps included. */
  series: DailyRow[];
}

/**
 * Coverage for one window over one set of rows.
 *
 * `missingDays` is capped in the SENTENCE, not here — a caller charting the
 * window wants every gap, while a caller writing a sentence wants a count.
 */
export function coverageFor(window: StatsWindow, rows: readonly DailyRow[]): WindowCoverage {
  const present = new Set(rows.map((row) => row.dateKey));
  const all = datesInWindow(window.from, window.to);
  const missingDays = all.filter((date) => !present.has(date));
  return {
    days: all.length,
    daysWithData: all.length - missingDays.length,
    missingDays,
    complete: missingDays.length === 0,
  };
}

/**
 * The daily series for a chart, with GAPS PRESENT AS GAPS.
 *
 * A day with no row appears with every counter undefined rather than being
 * omitted or zero-filled. Omitting it compresses the x-axis and makes a
 * three-week gap look like three days; zero-filling it draws a line down to
 * zero and back, which reads as a campaign that stopped and restarted.
 */
export function buildSeries(window: StatsWindow, rows: readonly DailyRow[]): DailyRow[] {
  const byDate = new Map(rows.map((row) => [row.dateKey, row]));
  return datesInWindow(window.from, window.to).map(
    (dateKey) => byDate.get(dateKey) ?? { dateKey },
  );
}

/**
 * Assembles the view.
 *
 * `previousRows` is optional: with none, `comparison` is null rather than a
 * comparison against zero — which would report every new campaign as an
 * infinite improvement.
 */
export function summarize(input: {
  window: StatsWindow;
  rows: readonly DailyRow[];
  /** Rows for the preceding window of equal length, when they were read. */
  previousRows?: readonly DailyRow[] | null;
}): StatsSummary {
  const rows = input.rows.filter(
    (row) => row.dateKey >= input.window.from && row.dateKey <= input.window.to,
  );
  const totals = sumMetrics(rows);
  const coverage = coverageFor(input.window, rows);

  let comparison: StatsSummary["comparison"] = null;
  if (input.previousRows) {
    const prevWindow = previousWindow(input.window);
    const prevRows = input.previousRows.filter(
      (row) => row.dateKey >= prevWindow.from && row.dateKey <= prevWindow.to,
    );
    const prevTotals = sumMetrics(prevRows);
    comparison = {
      window: prevWindow,
      totals: prevTotals,
      derived: deriveMetrics(prevTotals),
      coverage: coverageFor(prevWindow, prevRows),
      changes: {
        impressions: change(totals.impressions, prevTotals.impressions),
        clicks: change(totals.clicks, prevTotals.clicks),
        costMicros: change(totals.costMicros, prevTotals.costMicros),
        conversions: change(totals.conversions, prevTotals.conversions),
        conversionValueMicros: change(
          totals.conversionValueMicros,
          prevTotals.conversionValueMicros,
        ),
      },
    };
  }

  return {
    window: input.window,
    totals,
    derived: deriveMetrics(totals),
    coverage,
    comparison,
    series: buildSeries(input.window, rows),
  };
}

/**
 * The sentence about what these figures cover.
 *
 * Returns null when the window is complete — a caption stating the obvious on
 * every load is a caption nobody reads, and this one needs to be read the day it
 * says something.
 */
export function describeCoverage(coverage: WindowCoverage): string | null {
  if (coverage.complete) return null;
  if (coverage.daysWithData === 0) {
    return (
      "There are no figures for this period yet. That is not the same as no activity — " +
      "nothing has been read for these days."
    );
  }
  return (
    `These figures cover ${coverage.daysWithData} of the ${coverage.days} days in this ` +
    "period. The rest have no data recorded, so any per-day average below is over the days " +
    "that do."
  );
}

export type HeadlineMetricKey =
  | "roas"
  | "costPerConversionMicros"
  | "averageCpcMicros";

export interface HeadlineMetric {
  key: HeadlineMetricKey;
  label: string;
  value: Derived;
  /** Why this is the metric shown, so the choice is not mysterious. */
  because: string;
}

/**
 * The one figure that answers the question the merchant's objective asked.
 *
 * Not "the most important metric" in the abstract — the one that corresponds to
 * what they told us they were buying. A traffic campaign judged on return on ad
 * spend would be judged on a number it was never optimising for.
 */
export function headlineMetric(
  objective: CampaignObjective,
  derived: DerivedMetrics,
): HeadlineMetric {
  switch (objective) {
    case "sales":
      return {
        key: "roas",
        label: "Return on ad spend",
        value: derived.roas,
        because: "This campaign is bidding for sales, so what matters is revenue against spend.",
      };
    case "youtube_reach":
      return {
        key: "averageCpcMicros",
        label: "Cost per click",
        value: derived.averageCpcMicros,
        because:
          "This YouTube campaign bids to maximize clicks (Google's API cannot create a views or " +
          "reach campaign), so what matters is what each click costs.",
      };
    case "local_store_visits":
      return {
        key: "costPerConversionMicros",
        label: "Cost per conversion",
        value: derived.costPerConversionMicros,
        because:
          "This campaign aims at store visits and local actions (calls, directions), which Google " +
          "counts as conversions — so what matters is what each one costs.",
      };
    case "app_promotion":
      return {
        key: "costPerConversionMicros",
        label: "Cost per install",
        value: derived.costPerConversionMicros,
        because:
          "This campaign promotes an app, so what matters is what each install costs. Google " +
          "counts an install as a conversion on an App campaign.",
      };
    case "leads":
      return {
        key: "costPerConversionMicros",
        label: "Cost per lead",
        value: derived.costPerConversionMicros,
        because:
          "This campaign is bidding for leads, so what matters is what each one costs — a lead " +
          "carries no revenue, so there is no return to divide by the spend.",
      };
    case "website_traffic":
      return {
        key: "averageCpcMicros",
        label: "Cost per click",
        value: derived.averageCpcMicros,
        because:
          "This campaign is bidding for clicks, so what matters is what each one costs. It is " +
          "not optimising for conversions, so a conversion figure here would judge it on " +
          "something it was never asked to do.",
      };
  }
}

/**
 * The comparison sentence.
 *
 * States the DIRECTION in words as well as the number, because a bare "-18%" is
 * ambiguous on a cost metric — spending 18% less is good, and getting 18% fewer
 * conversions is not, and the same minus sign covers both.
 */
export function describeChange(
  label: string,
  delta: Derived,
  lowerIsBetter: boolean,
): string | null {
  if (delta.value === null) return null;
  const pct = Math.abs(delta.value * 100);
  if (pct < 0.5) return `${label} is essentially unchanged from the previous period.`;
  const direction = delta.value > 0 ? "up" : "down";
  const rounded = pct >= 10 ? Math.round(pct) : Math.round(pct * 10) / 10;
  const good = lowerIsBetter ? delta.value < 0 : delta.value > 0;
  return `${label} is ${direction} ${rounded}% on the previous period${good ? "" : " — worth a look"}.`;
}
