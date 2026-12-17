import { createHash } from "node:crypto";
import type { MetaStatsView, MetaObjectPerformance } from "./stats-view";

// ─────────────────────────────────────────────────────────────────────────────
// META CAMPAIGN ANALYSIS — deterministic rules over SAVED figures. **PURE.**
//
// ADVISORY ONLY. Nothing here changes anything on Meta, and nothing downstream
// of it does in this phase: a recommendation is a proposal a merchant may
// approve or dismiss, and approving it records a decision — it applies nothing.
//
// ── THE RULES ARE THE AUDITED REFERENCE MONITOR, NOT INVENTED ──
//
// Floors and thresholds are the reference's (`lib/optimizer/meta-rules.ts`,
// `meta-advice.ts`) by value. Every rule that cannot be judged — below its
// floor, missing an input, or missing a figure the last refresh did not read —
// is SKIPPED with a sentence quoting what it needed. A skipped check is never a
// finding and never a pass.
//
// ── THE WINDOW IS THE LAST 7 DAYS ──
//
// `META_ADVICE_WINDOW` in the reference. The analysis is computed from the
// 7-day stats view, so it reads exactly the figures the page shows for it.
// ─────────────────────────────────────────────────────────────────────────────

export const META_ANALYSIS_WINDOW_DAYS = 7;

// Minimum-data floors.
export const META_MIN_IMPRESSIONS = 1000;
export const META_MIN_CLICKS_FOR_COST_RULE = 50;
export const META_MIN_CONVERSIONS_FOR_BUDGET_RULE = 5;

// Rule thresholds.
export const META_STRONG_ROAS = 3.0;
export const META_SCALE_INCREASE = 1.15;
export const META_HIGH_CPA_RATIO = 1.3;
export const META_SCALE_DOWN_FACTOR = 0.8;
export const META_HIGH_FREQUENCY_THRESHOLD = 3.5;
export const META_LOW_CTR_THRESHOLD = 0.01;
export const META_HEALTHY_CTR = 0.015;
export const META_HIGH_CPC_TARGET_RATIO = 0.25;
export const META_NO_CONVERSION_SPEND_SHARE = 0.5;

export type MetaRuleKey =
  | "scale_up"
  | "high_cpa"
  | "creative_fatigue"
  | "low_ctr"
  | "high_cpc"
  | "spend_no_conversions"
  | "placement_waste";

export type MetaRecommendationType = "budget_change" | "copy_update" | "audience_review" | "conversion_health";

export type Confidence = "high" | "medium" | "low";

export interface ProposedBudgetChange {
  kind: "daily_budget";
  fromMicros: number;
  toMicros: number;
  factor: number;
}

export interface GeneratedRecommendation {
  rule: MetaRuleKey;
  type: MetaRecommendationType;
  title: string;
  rationale: string;
  confidence: Confidence;
  confidenceReason: string;
  /** The figures the rule read — every one of them from the saved view. */
  metrics: Record<string, number | null>;
  proposedChange: ProposedBudgetChange | null;
  /** For a copy rule: the angle the reference proposes. */
  angle: "social_proof" | "benefit" | null;
  fingerprint: string;
}

export interface SkippedCheck {
  rule: MetaRuleKey;
  dataSufficiency: "INSUFFICIENT_DATA" | "NOT_AVAILABLE";
  reason: string;
}

export interface Indicator {
  tone: "working_well" | "needs_attention";
  text: string;
}

export interface MetaAnalysis {
  window: { days: number; since: string | null; until: string | null };
  /** Caveats about the figures themselves — stale, partial, never read. */
  caveats: string[];
  recommendations: GeneratedRecommendation[];
  skipped: SkippedCheck[];
  indicators: Indicator[];
}

export interface AnalysisInput {
  workspaceId: string;
  campaignId: string;
  /** The 7-day stats view, built from saved rows. */
  view: MetaStatsView;
  /** The daily budget we sent, in micros of the account currency. Null if it cannot be converted. */
  dailyBudgetMicros: number | null;
  /** A target cost per purchase. This project has no Meta target yet → null. */
  targetCpaMicros: number | null;
}

// ── confidence ────────────────────────────────────────────────────────────

export function conversionConfidence(conversions: number): { level: Confidence; reason: string } {
  const level: Confidence = conversions >= 25 ? "high" : conversions >= 10 ? "medium" : "low";
  return { level, reason: `Based on ${conversions} conversion${conversions === 1 ? "" : "s"} in the last 7 days.` };
}

export function engagementConfidence(clicks: number): { level: Confidence; reason: string } {
  const level: Confidence = clicks >= 500 ? "high" : clicks >= 150 ? "medium" : "low";
  return { level, reason: `Based on ${clicks} click${clicks === 1 ? "" : "s"} in the last 7 days.` };
}

// ── fingerprint ───────────────────────────────────────────────────────────

/**
 * Deterministic identity of one recommendation: the campaign, the rule, the
 * window it was judged on and what it proposes. The same facts on a second
 * refresh produce the same fingerprint, so a decision a merchant already made
 * is not asked again, and nothing is duplicated.
 */
export function recommendationFingerprint(parts: {
  workspaceId: string;
  campaignId: string;
  rule: MetaRuleKey;
  until: string | null;
  proposedToMicros: number | null;
}): string {
  return createHash("sha256")
    .update(
      [parts.workspaceId, parts.campaignId, parts.rule, parts.until ?? "", String(parts.proposedToMicros ?? "")].join(
        "\u0000",
      ),
    )
    .digest("hex")
    .slice(0, 32);
}

// ── helpers ───────────────────────────────────────────────────────────────

function tile(view: MetaStatsView, key: string): number | null {
  return view.tiles.find((t) => t.key === key)?.value ?? null;
}

function pct(ratio: number): string {
  return `${(ratio * 100).toFixed(2)}%`;
}

function largestDriver(adSets: readonly MetaObjectPerformance[]): string | null {
  if (adSets.length < 2) return null;
  const top = adSets[0];
  return top.name ? ` Largest driver: ad set "${top.name}".` : null;
}

// ── the analysis ──────────────────────────────────────────────────────────

export function analyzeMetaCampaign(input: AnalysisInput): MetaAnalysis {
  const { view } = input;
  const window = { days: META_ANALYSIS_WINDOW_DAYS, since: view.since, until: view.until };
  const caveats: string[] = [];
  const skipped: SkippedCheck[] = [];
  const recommendations: GeneratedRecommendation[] = [];
  const indicators: Indicator[] = [];
  const allRules: MetaRuleKey[] = [
    "scale_up", "high_cpa", "creative_fatigue", "low_ctr", "high_cpc", "spend_no_conversions", "placement_waste",
  ];

  if (view.state !== "ready") {
    return {
      window,
      caveats: [
        view.state === "never_refreshed"
          ? "No figures have been read from Meta yet, so nothing can be judged."
          : "The last refresh read no figures, so nothing can be judged.",
      ],
      recommendations: [],
      skipped: allRules.map((rule) => ({ rule, dataSufficiency: "INSUFFICIENT_DATA", reason: "No saved figures to judge." })),
      indicators: [],
    };
  }

  if (view.stale) caveats.push("These figures are more than a day old. Refresh before acting on anything below.");
  if (view.partial.length > 0) caveats.push(`The last refresh did not read ${view.partial.join(", ")}; checks that need them are skipped.`);
  if (view.noDelivery) caveats.push("No delivery in the last 7 days, so there is nothing to judge.");

  const spend = tile(view, "spend");
  const impressions = tile(view, "impressions") ?? 0;
  const clicks = tile(view, "clicks") ?? 0;
  const reportedPurchases = tile(view, "conversions");
  const purchases = reportedPurchases ?? 0;
  const ctr = tile(view, "ctr");
  const cpc = tile(view, "cpc");
  const cpa = tile(view, "cpa");
  const roas = tile(view, "roas");
  const frequency = tile(view, "frequency");
  const budget = input.dailyBudgetMicros;
  const target = input.targetCpaMicros;
  const driver = largestDriver(view.adSets) ?? "";
  const fp = (rule: MetaRuleKey, to: number | null) =>
    recommendationFingerprint({ workspaceId: input.workspaceId, campaignId: input.campaignId, rule, until: view.until, proposedToMicros: to });

  const skip = (rule: MetaRuleKey, reason: string, sufficiency: SkippedCheck["dataSufficiency"] = "INSUFFICIENT_DATA") =>
    skipped.push({ rule, dataSufficiency: sufficiency, reason });

  const impressionsFloor = `needs at least ${META_MIN_IMPRESSIONS.toLocaleString("en-US")} impressions in 7 days — this window had ${impressions.toLocaleString("en-US")}`;
  const conversionsFloor = `needs at least ${META_MIN_CONVERSIONS_FOR_BUDGET_RULE} conversions in 7 days — Meta reported ${purchases}`;

  // ── budget rules: at most ONE, and scale-up wins ────────────────────────
  let budgetRec: GeneratedRecommendation | null = null;
  if (budget === null) {
    skip("scale_up", "needs the campaign's daily budget in the ad account's currency, which could not be read");
  } else if (purchases < META_MIN_CONVERSIONS_FOR_BUDGET_RULE) {
    skip("scale_up", conversionsFloor);
  } else if (roas === null) {
    skip("scale_up", "needs a purchase value from Meta to work out return on ad spend", "NOT_AVAILABLE");
  } else if (roas >= META_STRONG_ROAS) {
    const to = Math.round(budget * META_SCALE_INCREASE);
    const conf = conversionConfidence(purchases);
    budgetRec = {
      rule: "scale_up",
      type: "budget_change",
      title: "Consider raising the daily budget",
      rationale:
        `Return on ad spend is ${roas.toFixed(2)}× over the last 7 days on ${purchases} conversions, at or above ` +
        `the ${META_STRONG_ROAS.toFixed(1)}× this check looks for. A ${Math.round((META_SCALE_INCREASE - 1) * 100)}% ` +
        `higher daily budget is the proposal.${driver}`,
      confidence: conf.level,
      confidenceReason: conf.reason,
      metrics: { roas, conversions: purchases, spendMicros: spend },
      proposedChange: { kind: "daily_budget", fromMicros: budget, toMicros: to, factor: META_SCALE_INCREASE },
      angle: null,
      fingerprint: fp("scale_up", to),
    };
  }

  if (target === null) {
    skip("high_cpa", "needs a target cost per purchase, which this campaign does not have", "NOT_AVAILABLE");
  } else if (budget === null) {
    skip("high_cpa", "needs the campaign's daily budget in the ad account's currency, which could not be read");
  } else if (purchases < META_MIN_CONVERSIONS_FOR_BUDGET_RULE) {
    skip("high_cpa", conversionsFloor);
  } else if (cpa !== null && cpa >= target * META_HIGH_CPA_RATIO && budgetRec === null) {
    const to = Math.round(budget * META_SCALE_DOWN_FACTOR);
    const conf = conversionConfidence(purchases);
    budgetRec = {
      rule: "high_cpa",
      type: "budget_change",
      title: "Consider lowering the daily budget",
      rationale: `Cost per purchase is at least ${META_HIGH_CPA_RATIO}× the target over the last 7 days.${driver}`,
      confidence: conf.level,
      confidenceReason: conf.reason,
      metrics: { cpaMicros: cpa, targetCpaMicros: target, conversions: purchases },
      proposedChange: { kind: "daily_budget", fromMicros: budget, toMicros: to, factor: META_SCALE_DOWN_FACTOR },
      angle: null,
      fingerprint: fp("high_cpa", to),
    };
  }
  if (budgetRec) recommendations.push(budgetRec);

  // ── engagement: fatigue and low CTR never both fire ─────────────────────
  if (impressions < META_MIN_IMPRESSIONS) {
    skip("creative_fatigue", impressionsFloor);
    skip("low_ctr", impressionsFloor);
  } else if (ctr === null) {
    skip("creative_fatigue", "needs a click-through rate from Meta", "NOT_AVAILABLE");
    skip("low_ctr", "needs a click-through rate from Meta", "NOT_AVAILABLE");
  } else if (frequency === null) {
    // Reach is what separates tired creative from weak creative — without it,
    // neither verdict can be told apart, so neither is given.
    const reason = "needs reach (frequency) for the 7-day window, which the last refresh did not read";
    skip("creative_fatigue", reason, "NOT_AVAILABLE");
    skip("low_ctr", reason, "NOT_AVAILABLE");
  } else if (ctr < META_LOW_CTR_THRESHOLD) {
    const conf = engagementConfidence(clicks);
    const fatigued = frequency > META_HIGH_FREQUENCY_THRESHOLD;
    recommendations.push({
      rule: fatigued ? "creative_fatigue" : "low_ctr",
      type: "copy_update",
      title: fatigued ? "The ad may be wearing out" : "Few people are clicking the ad",
      rationale: fatigued
        ? `People saw the ad ${frequency.toFixed(2)} times on average while click-through was ${pct(ctr)} — ` +
          `below ${pct(META_LOW_CTR_THRESHOLD)}. New copy with a social-proof angle is the proposal.`
        : `Click-through is ${pct(ctr)}, below ${pct(META_LOW_CTR_THRESHOLD)}, at a frequency of ${frequency.toFixed(2)}. ` +
          "New copy with a benefit angle is the proposal.",
      confidence: conf.level,
      confidenceReason: conf.reason,
      metrics: { ctr, frequency, impressions, clicks },
      proposedChange: null,
      angle: fatigued ? "social_proof" : "benefit",
      fingerprint: fp(fatigued ? "creative_fatigue" : "low_ctr", null),
    });
  }

  // ── cost per click against the target ───────────────────────────────────
  if (target === null) {
    skip("high_cpc", "needs a target cost per purchase, which this campaign does not have", "NOT_AVAILABLE");
  } else if (impressions < META_MIN_IMPRESSIONS) {
    skip("high_cpc", impressionsFloor);
  } else if (clicks < META_MIN_CLICKS_FOR_COST_RULE) {
    skip("high_cpc", `needs at least ${META_MIN_CLICKS_FOR_COST_RULE} clicks in 7 days — this window had ${clicks}`);
  } else if (cpc !== null && cpc >= target * META_HIGH_CPC_TARGET_RATIO) {
    const conf = engagementConfidence(clicks);
    recommendations.push({
      rule: "high_cpc",
      type: "audience_review",
      title: "Clicks are expensive for the target",
      rationale: `Cost per click is at least ${META_HIGH_CPC_TARGET_RATIO * 100}% of the target cost per purchase.`,
      confidence: conf.level,
      confidenceReason: conf.reason,
      metrics: { cpcMicros: cpc, targetCpaMicros: target, clicks },
      proposedChange: null,
      angle: null,
      fingerprint: fp("high_cpc", null),
    });
  }

  // ── spend with no conversions ───────────────────────────────────────────
  const threshold = target !== null ? target * META_NO_CONVERSION_SPEND_SHARE : budget !== null ? budget * META_NO_CONVERSION_SPEND_SHARE : null;
  if (threshold === null) {
    skip("spend_no_conversions", "needs a target cost per purchase or the daily budget to know how much spend is enough to judge");
  } else if (spend === null || view.noDelivery) {
    skip("spend_no_conversions", "needs spend in the last 7 days");
  } else if (purchases === 0 && spend >= threshold) {
    recommendations.push({
      rule: "spend_no_conversions",
      type: "conversion_health",
      title: "Spend with no purchases recorded",
      rationale:
        "Meta reported no purchase events in the last 7 days, while spend passed half of " +
        `${target !== null ? "the target cost per purchase" : "one day's budget"}. Check that the Meta Pixel ` +
        "is installed and sends the purchase event — this may be a tracking gap rather than a performance one.",
      confidence: "low",
      confidenceReason: "A missing purchase event cannot be told apart from no sales without checking the Pixel.",
      metrics: { spendMicros: spend, conversions: reportedPurchases },
      proposedChange: null,
      angle: null,
      fingerprint: fp("spend_no_conversions", null),
    });
  }

  // ── placement waste: needs a placement breakdown this project does not read ──
  skip("placement_waste", "needs per-placement figures, which AutoAds AI does not read yet", "NOT_AVAILABLE");

  // ── indicators ─────────────────────────────────────────────────────────
  if (impressions >= META_MIN_IMPRESSIONS) {
    if (ctr !== null && ctr >= META_HEALTHY_CTR) indicators.push({ tone: "working_well", text: `Click-through of ${pct(ctr)} is healthy.` });
    if (ctr !== null && ctr < META_LOW_CTR_THRESHOLD) indicators.push({ tone: "needs_attention", text: `Click-through of ${pct(ctr)} is low.` });
    if (frequency !== null && frequency > META_HIGH_FREQUENCY_THRESHOLD) {
      indicators.push({ tone: "needs_attention", text: `People are seeing the ad ${frequency.toFixed(2)} times on average.` });
    }
  }
  if (purchases >= META_MIN_CONVERSIONS_FOR_BUDGET_RULE && roas !== null && roas >= META_STRONG_ROAS) {
    indicators.push({ tone: "working_well", text: `Return on ad spend is ${roas.toFixed(2)}×.` });
  }

  return { window, caveats, recommendations, skipped, indicators };
}
