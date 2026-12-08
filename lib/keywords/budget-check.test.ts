import { test } from "node:test";
import assert from "node:assert/strict";

import {
  evaluateBudgetCheck,
  evaluateRoasBudget,
  evaluateLeadBudget,
  planLeadBudget,
  budgetCheckBlockers,
  typicalCpc,
  intentAdjustment,
  searchDemandCeiling,
  recommendedDailyBudgetMicros,
  conversionsPerDayTarget,
  leadsPerDayTarget,
  MIN_KEYWORDS_TO_JUDGE,
  MIN_CLICKS_PER_DAY_FOR_LEARNING,
  BUDGET_OVERSHOOT_RATIO,
  type BudgetKeywordRow,
  type BudgetSettings,
} from "./budget-check";
import { toMicros } from "../domain/money";

/** `n` keywords each bidding `bid` major units. */
function rows(count: number, bid: number, extra: Partial<BudgetKeywordRow> = {}) {
  return Array.from({ length: count }, () => ({
    topOfPageBidHighMicros: toMicros(bid),
    avgMonthlySearches: 1_000,
    ...extra,
  }));
}

const SALES: BudgetSettings = {
  objective: "sales",
  currencyCode: "INR",
  budgetDailyMicros: toMicros(2_000),
  targetRoas: 3,
  aovMicros: toMicros(3_000),
  conversionRatePct: 2,
};

// ── the refusal contract ────────────────────────────────────────────────────

test("NO VERDICT WITHOUT REAL BIDS — not a softened one, not a guess", () => {
  // Budget, ROAS and AOV typed into a form are three numbers the merchant chose.
  // Multiplying them and handing the result back as a FINDING tells them nothing
  // they did not already know, while looking exactly like evidence.
  assert.equal(evaluateBudgetCheck(SALES, []), null);
  assert.equal(evaluateBudgetCheck(SALES, rows(MIN_KEYWORDS_TO_JUDGE - 1, 20)), null);
  assert.notEqual(evaluateBudgetCheck(SALES, rows(MIN_KEYWORDS_TO_JUDGE, 20)), null);
});

test("no verdict without the settings it reasons from", () => {
  const withBids = rows(10, 20);
  assert.equal(evaluateRoasBudget({ ...SALES, aovMicros: null }, withBids), null);
  assert.equal(evaluateRoasBudget({ ...SALES, budgetDailyMicros: 0 }, withBids), null);
});

test("SILENCE IS NEVER LEFT UNEXPLAINED — the blockers name what is missing", () => {
  const blockers = budgetCheckBlockers({ ...SALES, aovMicros: null }, rows(2, 20));
  assert.equal(blockers.length, 2);
  assert.ok(blockers.some((b) => /average order value/i.test(b)));
  assert.ok(blockers.some((b) => /at least 5/.test(b)));
  // Nothing to say when nothing is missing.
  assert.deepEqual(budgetCheckBlockers(SALES, rows(10, 20)), []);
});

// ── the median, and the outlier it exists to resist ─────────────────────────

test("THE MEDIAN SIZES THE CAMPAIGN, and the skew is reported rather than smoothed", () => {
  // A handful of expensive consultancy terms would otherwise size a campaign
  // around keywords that are a small minority of it.
  const measured = typicalCpc([...rows(9, 10), ...rows(1, 1_000)]);
  assert.equal(measured.typicalCpcMicros, toMicros(10));
  assert.ok(measured.meanCpcMicros > measured.typicalCpcMicros);
  assert.ok(measured.skew > 1.15);
  assert.equal(measured.keywordsMeasured, 10);
});

test("a keyword with no bid is not counted as a bid of zero", () => {
  const measured = typicalCpc([
    { topOfPageBidHighMicros: toMicros(10) },
    { topOfPageBidHighMicros: null },
    { topOfPageBidHighMicros: undefined },
  ]);
  assert.equal(measured.keywordsMeasured, 1);
  assert.equal(measured.typicalCpcMicros, toMicros(10));
  // And nothing at all is an honest zero-measured, not a zero CPC.
  assert.deepEqual(typicalCpc([]), {
    typicalCpcMicros: 0,
    meanCpcMicros: 0,
    skew: 1,
    keywordsMeasured: 0,
  });
});

// ── the pacing constant, and the cancellation it fixed ──────────────────────

test("A NEW ACCOUNT IS PACED FOR ONE CONVERSION A DAY, not three", () => {
  // With a flat pace of 3 against the very common targetRoas of 3, the
  // recommendation came out numerically IDENTICAL to average order value —
  // which on a real store meant proposing ~5,565/day to an account that had
  // never recorded a conversion.
  assert.equal(conversionsPerDayTarget(false), 1);
  assert.equal(conversionsPerDayTarget(true), 3);
  const aov = toMicros(3_000);
  assert.equal(recommendedDailyBudgetMicros(aov, 3, false), toMicros(1_000));
  assert.equal(recommendedDailyBudgetMicros(aov, 3, true), toMicros(3_000));
  assert.equal(recommendedDailyBudgetMicros(null, 3, false), null);
});

test("an UNKNOWN history is paced as new — the cautious direction", () => {
  // Budget deliberately BELOW the recommendation, so the sentence being checked
  // is the "raise it to this" one — which is where the pace is justified.
  const verdict = evaluateRoasBudget(
    { ...SALES, budgetDailyMicros: toMicros(100), history: null },
    rows(10, 5),
  )!;
  assert.equal(verdict.hasConversionHistory, false);
  assert.equal(verdict.perDayTarget, 1);
  // The pace is a JUDGEMENT about this account, so it is stated rather than
  // applied silently.
  assert.match(verdict.message, /starter pace/);
  assert.match(verdict.message, /no proven conversion history/);
});

// ── the two directions of the verdict ───────────────────────────────────────

test("CPCs too high to hit the target is a warning that names the affordable CPC", () => {
  const verdict = evaluateRoasBudget(SALES, rows(10, 500))!;
  assert.equal(verdict.severity, "warning");
  assert.equal(verdict.recommendsLowerBidCap, true);
  // AOV 3000 × 2% ÷ 3 = 20.
  assert.equal(verdict.maxAffordableCpcMicros, toMicros(20));
  assert.match(verdict.message, /most you can afford per click/);
});

test("A CAP ALREADY INSIDE THE CEILING IS NOT TOLD TO GO LOWER", () => {
  // Telling a campaign to "lower the cap to 20" when the cap is 8 would be
  // advice to RAISE it. The average is being pulled up by expensive keywords.
  const verdict = evaluateRoasBudget(
    { ...SALES, bidCapMicros: toMicros(8) },
    rows(10, 500),
  )!;
  assert.equal(verdict.recommendsLowerBidCap, false);
  assert.match(verdict.message, /already inside that ceiling/);
});

test("AN OVER-FUNDED BUDGET IS CALLED OUT — silence would read as approval", () => {
  const verdict = evaluateRoasBudget(
    { ...SALES, budgetDailyMicros: toMicros(1_000 * BUDGET_OVERSHOOT_RATIO) },
    rows(10, 5),
  )!;
  assert.equal(verdict.recommendsLowerBudget, true);
  assert.equal(verdict.recommendsHigherBudget, false);
  // The overall verdict is the WORSE of the two axes, so it is not a green
  // banner carrying a sentence that asks the merchant to change something.
  assert.equal(verdict.severity, "warning");
  assert.match(verdict.message, /2× the/);
});

test("the two budget directions are mutually exclusive", () => {
  const under = evaluateRoasBudget({ ...SALES, budgetDailyMicros: toMicros(10) }, rows(10, 5))!;
  assert.equal(under.recommendsHigherBudget, true);
  assert.equal(under.recommendsLowerBudget, false);
});

test("THE CONVERSION RATE IS ATTRIBUTED IN THE SENTENCE", () => {
  // A reader must be able to tell an assumption from a measurement without being
  // told to check.
  const assumed = evaluateRoasBudget({ ...SALES, conversionRatePct: null }, rows(10, 5))!;
  assert.equal(assumed.conversionRateSource, "planning");
  assert.match(assumed.message, /an assumed 2% conversion rate/);

  const measured = evaluateRoasBudget(
    { ...SALES, history: { conversions: 40, measuredConversionRatePct: 4.5 } },
    rows(10, 5),
  )!;
  assert.equal(measured.conversionRateSource, "measured");
  assert.match(measured.message, /your measured 4.5% conversion rate/);
});

test("EVERY AMOUNT IS IN THE ACCOUNT'S OWN CURRENCY, never a hardcoded symbol", () => {
  // The reference writes ₹ into forty sentences because it runs for one business
  // in one country.
  const inr = evaluateRoasBudget(SALES, rows(10, 5))!;
  const cad = evaluateRoasBudget({ ...SALES, currencyCode: "CAD" }, rows(10, 5))!;
  assert.notEqual(inr.message, cad.message);
  assert.equal(/₹/.test(cad.message), false);
  // And with no currency known, a bare number rather than a guessed symbol.
  const none = evaluateRoasBudget({ ...SALES, currencyCode: null }, rows(10, 5))!;
  assert.equal(/₹|\$|€/.test(none.message), false);
});

// ── the leads path ──────────────────────────────────────────────────────────

const LEADS: BudgetSettings = {
  objective: "leads",
  currencyCode: "INR",
  budgetDailyMicros: toMicros(5_000),
  targetCplMicros: toMicros(4_000),
  conversionRatePct: 2,
};

test("the objective picks the formula, and a lead verdict has no ROAS", () => {
  const verdict = evaluateBudgetCheck(LEADS, rows(10, 100))!;
  assert.equal(verdict.estimatedRoas, null);
  assert.ok(verdict.lead);
  // A lead carries no revenue, so dividing its value by a multiple would invent
  // a statistic the campaign does not have.
});

test("THE BUDGET IS SIZED ON THE TARGET CPL, NEVER ON THE EXPECTED ONE", () => {
  // Funding `expected × pace` commits the advertiser to a price they never
  // accepted — live, a 3,051 median click modelled a 128,179 lead, which came out
  // at 111,290/day for a campaign nobody had said yes to.
  const plan = planLeadBudget(LEADS, rows(10, 3_000))!;
  assert.equal(plan.cplOverrun, true);
  assert.ok(plan.expectedCplMicros > plan.targetCplMicros! * 1.3);
  // target 4,000 × pace 1 = 4,000. NOT the 150,000 the expected CPL implies.
  assert.equal(plan.recommendedBudgetMicros, toMicros(4_000));
});

test("THE LEARNING FLOOR DOES NOT APPLY TO AN UNVIABLE KEYWORD SET", () => {
  // A bigger budget cannot fix an expected CPL far above the target — the
  // arithmetic is not in doubt, the keyword set is. The floor it declined
  // becomes EVIDENCE rather than a bill.
  const plan = planLeadBudget(LEADS, rows(10, 3_000))!;
  assert.equal(plan.learningFloorApplied, false);
  assert.equal(plan.declinedLearningFloorMicros, toMicros(3_000 * MIN_CLICKS_PER_DAY_FOR_LEARNING));
  const verdict = evaluateLeadBudget(LEADS, rows(10, 3_000))!;
  assert.match(verdict.message, /may not be viable at that target/);
  assert.match(verdict.message, /more budget will not close that gap/);
});

test("the learning floor DOES apply to a viable set that would otherwise be unbuyable", () => {
  // A 20 click at a 20% conversion rate models a 100 lead, which is inside a
  // 150 target — so the set is viable. But 150 × 1 lead a day buys 7.5 clicks,
  // and below ten a day neither the campaign nor the merchant learns anything.
  const plan = planLeadBudget(
    { ...LEADS, targetCplMicros: toMicros(150), conversionRatePct: 20 },
    rows(10, 20, { avgMonthlySearches: 100_000 }),
  )!;
  assert.equal(plan.cplOverrun, false);
  assert.equal(plan.learningFloorApplied, true);
  assert.equal(plan.recommendedBudgetMicros, toMicros(20 * MIN_CLICKS_PER_DAY_FOR_LEARNING));
  const verdict = evaluateLeadBudget(
    {
      ...LEADS,
      budgetDailyMicros: toMicros(200),
      targetCplMicros: toMicros(150),
      conversionRatePct: 20,
    },
    rows(10, 20, { avgMonthlySearches: 100_000 }),
  )!;
  // Named rather than left to look arbitrary.
  assert.match(verdict.message, /clicks-a-day floor rather than the lead pace/);
});

test("NO TARGET IS NOT A REFUSAL — it is a controlled discovery start", () => {
  // An account with no history and no recorded lead value genuinely has no
  // defensible target. Refusing would leave a finished analysis and a blank panel.
  // Ample demand, so the only thing under test is the discovery pacing rather
  // than a demand shortfall — which is a separate and genuine finding.
  const discoveryRows = rows(10, 20, { avgMonthlySearches: 100_000 });
  const plan = planLeadBudget({ ...LEADS, targetCplMicros: null }, discoveryRows)!;
  assert.equal(plan.pacedForDiscovery, true);
  assert.equal(plan.targetCplMicros, null);
  assert.equal(plan.maxAffordableCpcMicros, null);
  // Budget matched to the floor, so the only axis under test is the discovery
  // pacing rather than an unrelated overshoot warning.
  const verdict = evaluateLeadBudget(
    { ...LEADS, targetCplMicros: null, budgetDailyMicros: toMicros(200) },
    discoveryRows,
  )!;
  // A controlled discovery start is the correct opening move, not a problem.
  assert.equal(verdict.severity, "ok");
  assert.match(verdict.message, /without committing to a price/);
});

test("SEARCH DEMAND CAPS THE RECOMMENDATION, and being demand-limited is different", () => {
  const thin = rows(10, 20, { avgMonthlySearches: 5 });
  const plan = planLeadBudget({ ...LEADS, targetCplMicros: toMicros(500) }, thin)!;
  assert.equal(plan.demandLimited, true);
  const verdict = evaluateLeadBudget({ ...LEADS, targetCplMicros: toMicros(500) }, thin)!;
  assert.match(verdict.message, /Spending more cannot buy traffic that is not there/);
});

test("demand is not estimated from too few keywords — a ceiling from one row is invented", () => {
  assert.equal(searchDemandCeiling(rows(2, 20), toMicros(20)), null);
  assert.notEqual(searchDemandCeiling(rows(3, 20), toMicros(20)), null);
});

test("THE INTENT MIX ADJUSTS A PLANNING RATE AND NEVER A MEASURED ONE", () => {
  const bofu = rows(10, 20, { funnelStage: "bofu" as const });
  const planning = planLeadBudget(LEADS, bofu)!;
  assert.equal(planning.intentAdjusted, true);
  assert.ok(planning.conversionRatePct > 2);

  const measured = planLeadBudget(
    { ...LEADS, history: { conversions: 40, measuredConversionRatePct: 2 } },
    bofu,
  )!;
  // A measurement of this account multiplied by a heuristic about the keyword
  // set is a guess wearing a measurement's clothes.
  assert.equal(measured.intentAdjusted, false);
  assert.equal(measured.conversionRatePct, 2);
});

test("an unlabelled keyword set is never adjusted on a guess about what it contains", () => {
  assert.deepEqual(intentAdjustment(rows(5, 20)), { multiplier: 1, known: false });
});

test("the lead pace RAMPS with recorded conversions rather than stepping", () => {
  assert.equal(leadsPerDayTarget(0), 1);
  assert.equal(leadsPerDayTarget(15), 3);
  assert.ok(leadsPerDayTarget(8) > 1 && leadsPerDayTarget(8) < 3);
});
