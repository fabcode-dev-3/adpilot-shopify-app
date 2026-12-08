import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CONVERSIONS_FOR_ESTABLISHED,
  MIN_CLICKS_FOR_MEASURED_RATE,
  MIN_CONVERSIONS_FOR_MEASURED_CPL,
  emptyConversionHistory,
  summarizeConversionHistory,
} from "./conversion-history";
import { evaluateBudgetCheck } from "./budget-check";

// ── every figure is null until it is worth believing ────────────────────────

test("an account with NO reports is unproven, and says so with zeroes not nulls", () => {
  const h = summarizeConversionHistory([]);
  assert.equal(h.hasConversionHistory, false);
  assert.equal(h.conversions, 0);
  // The RATES are null, because "no data" is not "a rate of zero" — a zero rate
  // would override the check's planning assumption with a measurement nobody made.
  assert.equal(h.measuredConversionRatePct, null);
  assert.equal(h.measuredCplMicros, null);
  assert.deepEqual(summarizeConversionHistory([]), emptyConversionHistory());
});

test("a measured conversion RATE needs enough clicks to be a rate at all", () => {
  // A rate from 12 clicks is noise wearing a decimal point, and handing it to the
  // check would let it override an assumption with something less reliable.
  const thin = summarizeConversionHistory([
    { clicks: MIN_CLICKS_FOR_MEASURED_RATE - 1, conversions: 3, costMicros: 5_000_000 },
  ]);
  assert.equal(thin.measuredConversionRatePct, null);

  // Conversions derived FROM the bar, so this test pins the behaviour rather than
  // the number — the bar is 100 to match the reference and may move again.
  const enough = summarizeConversionHistory([
    {
      clicks: MIN_CLICKS_FOR_MEASURED_RATE,
      conversions: MIN_CLICKS_FOR_MEASURED_RATE * 0.05,
      costMicros: 50_000_000,
    },
  ]);
  assert.equal(enough.measuredConversionRatePct, 5);
});

test("a measured COST PER LEAD needs enough conversions AND some spend", () => {
  const few = summarizeConversionHistory([{ clicks: 900, conversions: 2, costMicros: 9_000_000 }]);
  assert.equal(few.measuredCplMicros, null);

  // A conversion that cost nothing is a tracking artefact, not a lead.
  const free = summarizeConversionHistory([
    { clicks: 900, conversions: MIN_CONVERSIONS_FOR_MEASURED_CPL, costMicros: 0 },
  ]);
  assert.equal(free.measuredCplMicros, null);

  const real = summarizeConversionHistory([{ clicks: 900, conversions: 10, costMicros: 50_000_000 }]);
  assert.equal(real.measuredCplMicros, 5_000_000);
});

test("an account is ESTABLISHED only past the conversion floor", () => {
  // One conversion is an anecdote — it can be someone testing their own checkout.
  const anecdote = summarizeConversionHistory([{ clicks: 400, conversions: 1, costMicros: 1_000_000 }]);
  assert.equal(anecdote.hasConversionHistory, false);

  const proven = summarizeConversionHistory([
    { clicks: 900, conversions: CONVERSIONS_FOR_ESTABLISHED, costMicros: 50_000_000 },
  ]);
  assert.equal(proven.hasConversionHistory, true);
});

test("rows are summed across the whole workspace, and junk values are ignored", () => {
  const h = summarizeConversionHistory([
    { clicks: 300, conversions: 6, costMicros: 30_000_000 },
    { clicks: 300, conversions: 6, costMicros: 30_000_000 },
    // Nulls, negatives and NaN are absent measurements, never negative ones.
    { clicks: null, conversions: undefined, costMicros: -5 },
    { clicks: Number.NaN, conversions: 0, costMicros: 0 },
  ]);
  assert.equal(h.clicks, 600);
  assert.equal(h.conversions, 12);
  assert.equal(h.hasConversionHistory, true);
  assert.equal(h.measuredCplMicros, 5_000_000);
});

// ── what it actually changes in the recommendation ──────────────────────────

test("REGRESSION: history reaches the budget check and changes the recommendation", () => {
  // `ConversionHistory` was a declared input that NOTHING supplied, so every
  // recommendation this app made was paced for an unproven account and a
  // measured rate was unreachable. This pins that the wiring does something.
  const rows = Array.from({ length: 20 }, () => ({
    topOfPageBidHighMicros: 5_000_000,
    avgMonthlySearches: 2_000,
    funnelStage: "bofu" as const,
  }));
  const base = {
    objective: "sales" as const,
    currencyCode: "INR",
    budgetDailyMicros: 25_000_000,
    targetRoas: 3,
    aovMicros: 200_000_000,
  };

  const unproven = evaluateBudgetCheck(base, rows);
  const proven = evaluateBudgetCheck(
    { ...base, history: summarizeConversionHistory([{ clicks: 2_000, conversions: 60, costMicros: 300_000_000 }]) },
    rows,
  );

  assert.ok(unproven && proven);
  assert.equal(unproven.hasConversionHistory, false);
  assert.equal(proven.hasConversionHistory, true);
  // An account with a track record is paced for more conversions a day, so its
  // recommended budget is the larger of the two.
  assert.ok(
    proven.recommendedBudgetMicros > unproven.recommendedBudgetMicros,
    "a proven account should be paced for a larger budget",
  );
});
