import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MAX_CPL_SHARE_OF_LEAD_VALUE,
  evaluateRoasBudget,
  planLeadBudget,
  recommendTargetCpl,
  recommendedDailyBudgetMicros,
  roundTargetCplMicros,
} from "./budget-check";
import type { BudgetKeywordRow, BudgetSettings } from "./budget-check";
import {
  MIN_CLICKS_FOR_MEASURED_RATE,
  MIN_CONVERSIONS_FOR_MEASURED_CPL,
  CONVERSIONS_FOR_ESTABLISHED,
  summarizeConversionHistory,
} from "./conversion-history";

// ─────────────────────────────────────────────────────────────────────────────
// PARITY WITH google-adsPilot, MEASURED RATHER THAN ASSERTED.
//
// EVERY EXPECTED NUMBER IN THIS FILE WAS PRODUCED BY RUNNING THE REFERENCE'S OWN
// CODE — `recommendedDailyBudget`, `evaluateBudgetCheck`, `recommendTargetCpl`
// and `planLeadBudget` — over the identical fixtures below, and pasting what it
// returned. They are not derived by hand from reading the source, because a
// hand-derivation proves only that I read it the way I implemented it.
//
// The reference works in MAJOR UNITS (₹). This project works in MICROS. So every
// money figure here is `reference × 1_000_000`; ratios, rates, paces and counts
// are compared unscaled.
// ─────────────────────────────────────────────────────────────────────────────

const M = 1_000_000;

/** The reference's own fixture rows, in this project's units. */
const ROWS: BudgetKeywordRow[] = [
  { topOfPageBidHighMicros: 50 * M, avgMonthlySearches: 1000, funnelStage: "bofu" },
  { topOfPageBidHighMicros: 60 * M, avgMonthlySearches: 900, funnelStage: "bofu" },
  { topOfPageBidHighMicros: 40 * M, avgMonthlySearches: 800, funnelStage: "mofu" },
  { topOfPageBidHighMicros: 55 * M, avgMonthlySearches: 700, funnelStage: "mofu" },
  { topOfPageBidHighMicros: 45 * M, avgMonthlySearches: 600, funnelStage: "tofu" },
  { topOfPageBidHighMicros: 70 * M, avgMonthlySearches: 500, funnelStage: "bofu" },
];

/** Same bids, high volume — so the demand ceiling does not mask the formula. */
const BIG: BudgetKeywordRow[] = ROWS.map((row, i) => ({
  ...row,
  avgMonthlySearches: [200000, 180000, 160000, 140000, 120000, 100000][i],
}));

const LEADS: BudgetSettings = { objective: "leads", currencyCode: "INR" };

// ── 1 / 5 / 6. the ROAS path — e-commerce, priced by AOV ───────────────────

test("recommended daily budget matches the reference, new and established", () => {
  // reference: recommendedDailyBudget(5000, 3, false) === 1667
  assert.equal(recommendedDailyBudgetMicros(5000 * M, 3, false), 1667 * M);
  // reference: recommendedDailyBudget(5000, 3, true) === 5000
  assert.equal(recommendedDailyBudgetMicros(5000 * M, 3, true), 5000 * M);
});

test("the ROAS fallback and the refusals match the reference", () => {
  // No target ROAS falls back to 3 → same answer as the new-account case.
  assert.equal(recommendedDailyBudgetMicros(5000 * M, null, false), 1667 * M);
  // reference returns null, never a placeholder.
  assert.equal(recommendedDailyBudgetMicros(null, 3, false), null);
  assert.equal(recommendedDailyBudgetMicros(0, 3, true), null);
});

const roasSettings: BudgetSettings = {
  objective: "sales",
  currencyCode: "INR",
  budgetDailyMicros: 500 * M,
  targetRoas: 3,
  aovMicros: 5000 * M,
  // 12 keywords averaging a 20 bid, matching the reference fixture.
};
const roasRows: BudgetKeywordRow[] = Array.from({ length: 12 }, () => ({
  topOfPageBidHighMicros: 20 * M,
}));

test("an affordable CPC produces the reference's verdict, figures and flags", () => {
  const v = evaluateRoasBudget(roasSettings, roasRows);
  assert.ok(v);
  // reference: sev ok · rec 1667 · maxCpc 33 · estRoas 5 · pace 1 · hi true · lo false · cap false
  assert.equal(v.severity, "ok");
  assert.equal(v.recommendedBudgetMicros, 1667 * M);
  assert.equal(v.maxAffordableCpcMicros, 33 * M);
  assert.equal(Number((v.estimatedRoas ?? 0).toFixed(6)), 5);
  assert.equal(v.perDayTarget, 1);
  assert.equal(v.recommendsHigherBudget, true);
  assert.equal(v.recommendsLowerBudget, false);
  assert.equal(v.recommendsLowerBidCap, false);
});

test("ESTABLISHED history triples the pace, exactly as the reference does", () => {
  const v = evaluateRoasBudget(
    { ...roasSettings, history: { conversions: 40, measuredConversionRatePct: null } },
    roasRows,
  );
  assert.ok(v);
  // reference: rec 5000 · pace 3
  assert.equal(v.recommendedBudgetMicros, 5000 * M);
  assert.equal(v.perDayTarget, 3);
});

test("an unaffordable CPC warns, with the reference's ceiling and estimate", () => {
  const v = evaluateRoasBudget(
    roasSettings,
    Array.from({ length: 12 }, () => ({ topOfPageBidHighMicros: 120 * M })),
  );
  assert.ok(v);
  // reference: sev warning · maxCpc 33 · estRoas 0.833333 · cap true
  assert.equal(v.severity, "warning");
  assert.equal(v.maxAffordableCpcMicros, 33 * M);
  assert.equal(Number((v.estimatedRoas ?? 0).toFixed(6)), 0.833333);
  assert.equal(v.recommendsLowerBidCap, true);
});

test("an over-funded budget is flagged at the reference's overshoot ratio", () => {
  const v = evaluateRoasBudget(
    { ...roasSettings, budgetDailyMicros: 5000 * M },
    roasRows,
  );
  assert.ok(v);
  // reference: sev warning · lo true · rec 1667
  assert.equal(v.severity, "warning");
  assert.equal(v.recommendsLowerBudget, true);
  assert.equal(v.recommendedBudgetMicros, 1667 * M);
});

// ── 2 / 3 / 8. insufficient evidence — the refusals ────────────────────────

test("TOO FEW MEASURED KEYWORDS yields no verdict, as in the reference", () => {
  // reference: evaluateBudgetCheck({ keywordsMeasured: 4 }) === null
  assert.equal(
    evaluateRoasBudget(roasSettings, roasRows.slice(0, 4)),
    null,
  );
});

test("NO BIDS and NO BUDGET both yield no verdict", () => {
  assert.equal(evaluateRoasBudget(roasSettings, [{}, {}, {}, {}, {}, {}]), null);
  assert.equal(
    evaluateRoasBudget({ ...roasSettings, budgetDailyMicros: 0 }, roasRows),
    null,
  );
});

test("INSUFFICIENT CLICKS: a measured rate is withheld below the reference's bar", () => {
  // The reference trusts a measured conversion rate at 100 clicks. This project
  // shipped 200 on its own reasoning; that was a real parity difference, since
  // an account at 150 clicks got the planning assumption here and its own
  // measured rate there.
  assert.equal(MIN_CLICKS_FOR_MEASURED_RATE, 100);

  const thin = summarizeConversionHistory([{ clicks: 99, conversions: 5, costMicros: 500 * M }]);
  assert.equal(thin.measuredConversionRatePct, null, "below the bar stays unmeasured");

  const enough = summarizeConversionHistory([
    { clicks: 100, conversions: 5, costMicros: 500 * M },
  ]);
  assert.equal(enough.measuredConversionRatePct, 5);
});

test("INSUFFICIENT CONVERSIONS: a measured CPL is withheld below the bar", () => {
  assert.equal(MIN_CONVERSIONS_FOR_MEASURED_CPL, 5);

  const thin = summarizeConversionHistory([
    { clicks: 500, conversions: 4, costMicros: 4000 * M },
  ]);
  assert.equal(thin.measuredCplMicros, null);
  assert.equal(thin.measuredLeadValueMicros, null);

  const enough = summarizeConversionHistory([
    { clicks: 500, conversions: 5, costMicros: 4000 * M, conversionValueMicros: 50_000 * M },
  ]);
  // 4. SPEND ÷ CONVERSIONS is the cost per lead.
  assert.equal(enough.measuredCplMicros, 800 * M);
  // Value ÷ conversions is what a lead was WORTH — a different question.
  assert.equal(enough.measuredLeadValueMicros, 10_000 * M);
});

test("ESTABLISHED is the reference's ten lifetime conversions", () => {
  assert.equal(CONVERSIONS_FOR_ESTABLISHED, 10);
  assert.equal(summarizeConversionHistory([{ conversions: 9 }]).hasConversionHistory, false);
  assert.equal(summarizeConversionHistory([{ conversions: 10 }]).hasConversionHistory, true);
});

// ── 7. service / lead generation — priced by Average Customer Value ────────

test("SERVICE BUSINESS: the target is a share of what a lead is WORTH, not AOV", () => {
  // reference recommendTargetCpl({conversions:0}, storedLeadValue 20000)
  //   → value 6000 · raw 6000 · source business_value · defensible true
  const r = recommendTargetCpl({
    history: { conversions: 0 },
    storedLeadValueMicros: 20_000 * M,
    currencyCode: "INR",
  });
  assert.equal(r.valueMicros, 6_000 * M);
  assert.equal(r.rawMicros, 6_000 * M);
  assert.equal(r.source, "business_value");
  assert.equal(r.isDefensible, true);
  assert.equal(MAX_CPL_SHARE_OF_LEAD_VALUE, 0.3);
});

test("a REPORTED lead value outranks the one the merchant typed", () => {
  // reference: history.measuredLeadValue 40000 beats storedLeadValue 20000 → 12000
  const r = recommendTargetCpl({
    history: { conversions: 3, measuredLeadValueMicros: 40_000 * M },
    storedLeadValueMicros: 20_000 * M,
    currencyCode: "INR",
  });
  assert.equal(r.valueMicros, 12_000 * M);
  assert.equal(r.source, "business_value");
});

test("HISTORICAL cost per lead wins over lead value when it is inside the ceiling", () => {
  // reference: measuredCpl 800, leadValue 10000 → value 800, uncapped
  const r = recommendTargetCpl({
    history: { conversions: 20, measuredCplMicros: 800 * M, measuredLeadValueMicros: 10_000 * M },
    currencyCode: "INR",
  });
  assert.equal(r.valueMicros, 800 * M);
  assert.equal(r.source, "historical");
  assert.equal(r.basedOnHistory, true);
  assert.equal(r.cappedByLeadValueMicros, null);
});

test("a historical CPL above the lead-value ceiling is CAPPED, never raised", () => {
  // reference: measuredCpl 5000 vs leadValue 10000 → capped to 3000
  const r = recommendTargetCpl({
    history: { conversions: 20, measuredCplMicros: 5_000 * M, measuredLeadValueMicros: 10_000 * M },
    currencyCode: "INR",
  });
  assert.equal(r.valueMicros, 3_000 * M);
  assert.equal(r.rawMicros, 3_000 * M);
  assert.equal(r.cappedByLeadValueMicros, 10_000 * M);
});

test("the PLACEHOLDER lead value is read as unset, not as a constraint", () => {
  // reference: storedLeadValue 1000 → planning, value null
  const r = recommendTargetCpl({
    history: { conversions: 0 },
    storedLeadValueMicros: 1_000 * M,
    currencyCode: "INR",
  });
  assert.equal(r.valueMicros, null);
  assert.equal(r.source, "planning");
  assert.equal(r.isDefensible, false);
});

test("NO history and NO lead value recommends NOTHING — never a derived figure", () => {
  // The defect the tier structure exists to prevent: CPC ÷ CVR answers "what
  // will a lead cost", when the question is "what is a lead worth".
  const r = recommendTargetCpl({ history: { conversions: 0 }, currencyCode: "INR" });
  assert.equal(r.valueMicros, null);
  assert.equal(r.source, "planning");
  assert.equal(r.isDefensible, false);
});

test("rounding matches the reference's step ladder", () => {
  // reference roundTargetCpl: <100 → 10, <1000 → 50, <10000 → 100, else 500
  assert.equal(roundTargetCplMicros(6_000 * M, false), 6_000 * M);
  assert.equal(roundTargetCplMicros(3_000 * M, false), 3_000 * M);
  assert.equal(roundTargetCplMicros(812 * M, false), 800 * M);
  assert.equal(roundTargetCplMicros(87 * M, false), 90 * M);
  // Never below one step.
  assert.equal(roundTargetCplMicros(1 * M, false), 10 * M);
});

// ── 9. the lead plan — recommendation and verdict ──────────────────────────

const leadPlan = (over: Partial<BudgetSettings>, rows: BudgetKeywordRow[] = BIG) =>
  planLeadBudget({ ...LEADS, ...over }, rows);

test("STARTER pace reproduces the reference's plan exactly", () => {
  // reference (high volume): rec 6000 · cpl 2430.5556 · modelled · pace 1 ·
  //                          cvr 2.16 · cpc 52.5 · maxCpc 129 · clicks 114.2857
  const p = leadPlan({ targetCplMicros: 6_000 * M, history: { conversions: 0 } });
  assert.ok(p);
  assert.equal(p.recommendedBudgetMicros, 6_000 * M);
  assert.equal(Number((p.expectedCplMicros / M).toFixed(4)), 2430.5556);
  assert.equal(p.expectedCplSource, "modelled");
  assert.equal(p.leadsPerDayTarget, 1);
  assert.equal(p.conversionRatePct, 2.16);
  assert.equal(p.typicalCpcMicros, 52.5 * M);
  assert.equal(p.maxAffordableCpcMicros, 129 * M);
  assert.equal(Number(p.expectedClicksPerDay.toFixed(4)), 114.2857);
  assert.equal(p.cplOverrun, false);
  assert.equal(p.learningFloorApplied, false);
});

test("ESTABLISHED history uses the measured rate and CPL, at the full pace", () => {
  // reference: rec 18000 · cpl 5000 · measured · pace 3 · cvr 4 · maxCpc 240
  const p = leadPlan({
    targetCplMicros: 6_000 * M,
    history: {
      conversions: 15,
      measuredConversionRatePct: 4,
      measuredCplMicros: 5_000 * M,
    },
  });
  assert.ok(p);
  assert.equal(p.recommendedBudgetMicros, 18_000 * M);
  assert.equal(p.expectedCplMicros, 5_000 * M);
  assert.equal(p.expectedCplSource, "measured");
  assert.equal(p.leadsPerDayTarget, 3);
  assert.equal(p.conversionRatePct, 4);
  assert.equal(p.maxAffordableCpcMicros, 240 * M);
});

test("the pace RAMPS with recorded conversions, not steps", () => {
  // reference: 7 conversions → pace 1.93 · rec 11580
  const p = leadPlan({ targetCplMicros: 6_000 * M, history: { conversions: 7 } });
  assert.ok(p);
  assert.equal(p.leadsPerDayTarget, 1.93);
  assert.equal(p.recommendedBudgetMicros, 11_580 * M);
});

test("an UNVIABLE keyword set is not funded more — the floor is declined", () => {
  // reference: targetCpl 500 → rec 500 · overrun true · floor false · declined 525
  const p = leadPlan({ targetCplMicros: 500 * M, history: { conversions: 0 } });
  assert.ok(p);
  assert.equal(p.recommendedBudgetMicros, 500 * M);
  assert.equal(p.cplOverrun, true);
  assert.equal(p.learningFloorApplied, false);
  assert.equal(p.declinedLearningFloorMicros, 525 * M);
  assert.equal(p.maxAffordableCpcMicros, 10 * M);
});

test("with NO target the plan paces for discovery at the learning floor", () => {
  // reference: rec 525 · disc true · target null · maxCpc null · clicks 10
  const p = leadPlan({ targetCplMicros: null, history: { conversions: 0 } });
  assert.ok(p);
  assert.equal(p.recommendedBudgetMicros, 525 * M);
  assert.equal(p.pacedForDiscovery, true);
  assert.equal(p.targetCplMicros, null);
  assert.equal(p.maxAffordableCpcMicros, null);
  assert.equal(Number(p.expectedClicksPerDay.toFixed(4)), 10);
});

test("SEARCH DEMAND caps the budget, and is reported as the limit", () => {
  // reference (low volume): rec 195 · dCap true · dLim true
  const p = leadPlan({ targetCplMicros: 6_000 * M, history: { conversions: 0 } }, ROWS);
  assert.ok(p);
  assert.equal(p.recommendedBudgetMicros, 195 * M);
  assert.equal(p.demandCapped, true);
  assert.equal(p.demandLimited, true);
});

test("too few measured keywords yields no lead plan either", () => {
  assert.equal(
    leadPlan({ targetCplMicros: 6_000 * M }, BIG.slice(0, 4)),
    null,
  );
});
