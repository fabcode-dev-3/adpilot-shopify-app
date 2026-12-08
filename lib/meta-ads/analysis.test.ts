import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  analyzeMetaCampaign,
  recommendationFingerprint,
  META_MIN_IMPRESSIONS,
  META_MIN_CONVERSIONS_FOR_BUDGET_RULE,
  META_SCALE_INCREASE,
  type AnalysisInput,
} from "./analysis";
import { budgetMicros } from "./analysis-run";
import type { MetaStatsView, MetaMetricTile } from "./stats-view";

// ─────────────────────────────────────────────────────────────────────────────
// THE DETERMINISTIC RULES — floors, thresholds, skipped checks, fingerprints.
// ─────────────────────────────────────────────────────────────────────────────

type Values = Partial<Record<MetaMetricTile["key"], number | null>>;

function view(values: Values, over: Partial<MetaStatsView> = {}): MetaStatsView {
  const base: Values = {
    spend: 100_000_000,
    impressions: 20_000,
    reach: 10_000,
    clicks: 400,
    ctr: 0.02,
    cpc: 250_000,
    conversions: 10,
    cpa: 10_000_000,
    roas: 2,
    frequency: 2,
    cpm: 5_000_000,
    ...values,
  };
  const kinds: Record<string, MetaMetricTile["kind"]> = {
    spend: "money", cpc: "money", cpa: "money", cpm: "money", ctr: "percent", roas: "multiple", frequency: "multiple",
  };
  return {
    state: "ready",
    days: 7,
    since: "2026-09-18",
    until: "2026-09-24",
    currencyCode: "INR",
    timeZone: "Asia/Kolkata",
    fetchedAt: "2026-09-24T10:00:00.000Z",
    attemptedAt: "2026-09-24T10:00:00.000Z",
    stale: false,
    partial: [],
    lastRefreshFailed: false,
    noDelivery: false,
    reachAvailable: true,
    effectiveStatus: "ACTIVE",
    tiles: Object.entries(base).map(([key, value]) => ({
      key: key as MetaMetricTile["key"],
      label: key,
      value: value ?? null,
      kind: kinds[key] ?? "count",
      reason: value === null ? "absent" : null,
    })),
    trend: [],
    adSets: [],
    ads: [],
    ...over,
  };
}

function input(v: MetaStatsView, over: Partial<AnalysisInput> = {}): AnalysisInput {
  return { workspaceId: "ws-a", campaignId: "camp-1", view: v, dailyBudgetMicros: 2_000_000_000, targetCpaMicros: null, ...over };
}

const rules = (a: ReturnType<typeof analyzeMetaCampaign>) => a.recommendations.map((r) => r.rule);
const skipped = (a: ReturnType<typeof analyzeMetaCampaign>, rule: string) => a.skipped.find((s) => s.rule === rule);

// ── budget rules ───────────────────────────────────────────────────────────

test("SCALE UP: ≥5 conversions and ROAS ≥ 3.0 → a +15% daily-budget proposal, nothing applied", () => {
  const a = analyzeMetaCampaign(input(view({ roas: 3.2 })));
  const rec = a.recommendations.find((r) => r.rule === "scale_up");
  assert.ok(rec);
  assert.equal(rec.type, "budget_change");
  assert.deepEqual(rec.proposedChange, { kind: "daily_budget", fromMicros: 2_000_000_000, toMicros: 2_300_000_000, factor: META_SCALE_INCREASE });
  assert.equal(rec.confidence, "medium", "10 conversions → medium");
});

test("SCALE UP below its floors is SKIPPED with the threshold quoted — never a finding", () => {
  const a = analyzeMetaCampaign(input(view({ roas: 5, conversions: 4 })));
  assert.ok(!rules(a).includes("scale_up"));
  assert.match(skipped(a, "scale_up")?.reason ?? "", new RegExp(`at least ${META_MIN_CONVERSIONS_FOR_BUDGET_RULE} conversions.*reported 4`));
  const noValue = analyzeMetaCampaign(input(view({ roas: null })));
  assert.equal(skipped(noValue, "scale_up")?.dataSufficiency, "NOT_AVAILABLE");
});

test("NO TARGET CPA → high CPA and high CPC are skipped as NOT_AVAILABLE, not guessed", () => {
  const a = analyzeMetaCampaign(input(view({ cpa: 999_000_000 })));
  assert.equal(skipped(a, "high_cpa")?.dataSufficiency, "NOT_AVAILABLE");
  assert.match(skipped(a, "high_cpa")?.reason ?? "", /target cost per purchase/);
  assert.equal(skipped(a, "high_cpc")?.dataSufficiency, "NOT_AVAILABLE");
});

test("HIGH CPA with a target → a −20% proposal; ONE budget recommendation per run, scale-up wins", () => {
  const high = analyzeMetaCampaign(input(view({ cpa: 14_000_000 }), { targetCpaMicros: 10_000_000 }));
  assert.deepEqual(rules(high), ["high_cpa"]);
  assert.equal(high.recommendations[0].proposedChange?.toMicros, 1_600_000_000);
  const both = analyzeMetaCampaign(input(view({ cpa: 14_000_000, roas: 4 }), { targetCpaMicros: 10_000_000 }));
  assert.deepEqual(rules(both).filter((r) => r === "scale_up" || r === "high_cpa"), ["scale_up"]);
});

// ── engagement ─────────────────────────────────────────────────────────────

test("FATIGUE (frequency > 3.5, CTR < 1%) and LOW CTR never both fire", () => {
  const fatigue = analyzeMetaCampaign(input(view({ ctr: 0.008, frequency: 4 })));
  assert.ok(rules(fatigue).includes("creative_fatigue"));
  assert.ok(!rules(fatigue).includes("low_ctr"));
  assert.equal(fatigue.recommendations.find((r) => r.rule === "creative_fatigue")?.angle, "social_proof");
  const low = analyzeMetaCampaign(input(view({ ctr: 0.008, frequency: 2 })));
  assert.ok(rules(low).includes("low_ctr"));
  assert.equal(low.recommendations.find((r) => r.rule === "low_ctr")?.angle, "benefit");
});

test("below 1,000 impressions, and without reach, the engagement checks are SKIPPED", () => {
  const thin = analyzeMetaCampaign(input(view({ impressions: META_MIN_IMPRESSIONS - 1, ctr: 0.001 })));
  assert.ok(!rules(thin).includes("low_ctr"));
  assert.match(skipped(thin, "low_ctr")?.reason ?? "", /at least 1,000 impressions.*had 999/);
  const noReach = analyzeMetaCampaign(input(view({ frequency: null, ctr: 0.001 })));
  assert.equal(skipped(noReach, "creative_fatigue")?.dataSufficiency, "NOT_AVAILABLE");
  assert.equal(skipped(noReach, "low_ctr")?.dataSufficiency, "NOT_AVAILABLE");
});

// ── spend with no conversions, and placement ──────────────────────────────

test("SPEND WITH NO PURCHASES: ≥ half a day's budget and none reported → a tracking-health check", () => {
  const a = analyzeMetaCampaign(input(view({ conversions: null, cpa: null, roas: null, spend: 1_500_000_000 })));
  const rec = a.recommendations.find((r) => r.rule === "spend_no_conversions");
  assert.ok(rec);
  assert.equal(rec.type, "conversion_health");
  assert.match(rec.rationale, /Pixel/);
  const under = analyzeMetaCampaign(input(view({ conversions: null, spend: 900_000_000 })));
  assert.ok(!rules(under).includes("spend_no_conversions"));
});

test("PLACEMENT WASTE is always skipped — this project reads no placement breakdown", () => {
  assert.equal(skipped(analyzeMetaCampaign(input(view({}))), "placement_waste")?.dataSufficiency, "NOT_AVAILABLE");
});

// ── the data itself ────────────────────────────────────────────────────────

test("NEVER REFRESHED → every check skipped, no recommendation, no indicator", () => {
  const a = analyzeMetaCampaign(input(view({}, { state: "never_refreshed" })));
  assert.deepEqual(a.recommendations, []);
  assert.deepEqual(a.indicators, []);
  assert.equal(a.skipped.length, 7);
  assert.ok(a.skipped.every((s) => s.dataSufficiency === "INSUFFICIENT_DATA"));
});

test("STALE and PARTIAL figures are caveated in words", () => {
  const a = analyzeMetaCampaign(input(view({}, { stale: true, partial: ["the ad figures"] })));
  assert.ok(a.caveats.some((c) => /more than a day old/.test(c)));
  assert.ok(a.caveats.some((c) => /did not read the ad figures/.test(c)));
});

test("WORKING WELL / NEEDS ATTENTION use only the audited thresholds", () => {
  const good = analyzeMetaCampaign(input(view({ ctr: 0.02, roas: 3.5 })));
  assert.deepEqual(good.indicators.map((i) => i.tone), ["working_well", "working_well"]);
  const bad = analyzeMetaCampaign(input(view({ ctr: 0.005, frequency: 4 })));
  assert.deepEqual(bad.indicators.map((i) => i.tone), ["needs_attention", "needs_attention"]);
  const thin = analyzeMetaCampaign(input(view({ impressions: 10, ctr: 0.5 })));
  assert.deepEqual(thin.indicators, [], "below the floor, nothing is judged");
});

// ── fingerprint and budget conversion ──────────────────────────────────────

test("FINGERPRINTS are deterministic, and differ by workspace, window and proposal", () => {
  const base = { workspaceId: "ws-a", campaignId: "c", rule: "scale_up" as const, until: "2026-09-24", proposedToMicros: 5 };
  assert.equal(recommendationFingerprint(base), recommendationFingerprint({ ...base }));
  assert.notEqual(recommendationFingerprint(base), recommendationFingerprint({ ...base, workspaceId: "ws-b" }));
  assert.notEqual(recommendationFingerprint(base), recommendationFingerprint({ ...base, until: "2026-09-25" }));
  assert.notEqual(recommendationFingerprint(base), recommendationFingerprint({ ...base, proposedToMicros: 6 }));
  const one = analyzeMetaCampaign(input(view({ roas: 4 })));
  const two = analyzeMetaCampaign(input(view({ roas: 4 })));
  assert.deepEqual(one.recommendations.map((r) => r.fingerprint), two.recommendations.map((r) => r.fingerprint));
});

test("the daily budget is converted from minor units by the CURRENCY's own exponent", () => {
  assert.equal(budgetMicros(20000, "INR"), 200_000_000);
  assert.equal(budgetMicros(500, "JPY"), 500_000_000, "zero-decimal: 500 yen, not 5");
  assert.equal(budgetMicros(100, "XXX"), null, "an unknown currency is not guessed");
});

test("the analysis layer calls no Meta mutation and no transport", () => {
  for (const file of ["analysis.ts", "analysis-summary.ts", "analysis-run.ts"]) {
    const code = readFileSync(join(import.meta.dirname, file), "utf8");
    assert.doesNotMatch(code, /from "\.\/api"|createMetaObject|setMetaObjectStatus|callMetaGraph|meta-ads\/campaigns/, file);
  }
});
