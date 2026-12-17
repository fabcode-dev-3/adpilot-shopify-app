import type { Derived, DerivedMetrics, RawMetrics } from "./derived";
import type { StatsSummary } from "./summary";
import type { CampaignObjective } from "../../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// THE ANALYSIS LAYER — deterministic findings over figures already read. **PURE.**
//
// Ported in behaviour from `google-adsPilot/lib/google-ads/stats/advice.ts`, and
// its four rules are carried across unchanged because each one is a decision
// that reference project already argued for:
//
//  1. NO FINDING WITHOUT A CITED METRIC. `metrics` is non-empty on every finding
//     this module can construct and `isCitedFinding` is asserted over the whole
//     output. "Consider raising your bids" is not a suggestion, it is a horoscope.
//
//  2. A RULE THAT CANNOT BE JUDGED DOES NOT FIRE — it lands in `skipped` with what
//     was missing and the threshold it needed. An empty findings list beside a
//     populated skipped list is the honest answer for a campaign with no delivery;
//     hiding the skipped checks would make silence read as health.
//
//  3. NOTHING IS INFERRED ACROSS GRAINS. A keyword that never converted is a
//     keyword finding, never evidence about the campaign's copy or its landing
//     page — nothing here reports a cross-tab this app has not read.
//
//  4. TARGETS COME FROM THE USER. The cost target is the pipeline's own
//     `targetCplMicros` and the return target its own `targetRoas`. NO TARGET IS
//     EVER BACK-DERIVED from margin or conversion-rate assumptions — that would
//     put a number the merchant never chose behind a recommendation to change
//     their spend, which is the same offence as a fabricated metric.
//
// ── WHY THIS IS NOT THE REFERENCE FILE COPIED ──
//
// The reference judges six GRAINS — product, city, region, ad group, ad, search
// term — because it reads all six live on every press. This project persists
// derived aggregates only (§3.5.2 classes the raw rows AVOID), so the evidence
// available here is the daily series, the window totals, the period-over-period
// comparison and the spend-ranked `topKeywords` the sync already stores. The
// rules are therefore stated over THOSE, and a rule with no evidence behind it
// in this build is not written at all rather than written and left never firing.
//
// ── PURE, AND THAT IS LOAD-BEARING ──
//
// No DB, no clock, no transport, no Anthropic. It is imported by a client
// component, so a VALUE import of `./sync` here would drag the Google Ads
// transport — and through it ioredis and `dns` — into the browser bundle. That
// is why `AdviceKeyword` is declared structurally below instead of importing
// `TopKeyword` from `./sync`.
// ─────────────────────────────────────────────────────────────────────────────

// ── Thresholds. Every one named, and every one reasoned rather than inherited ──

/**
 * Clicks an entity needs before its cost per click means anything.
 *
 * An average CPC over fewer than ten clicks is one auction's noise. The
 * reference's figure, kept: Google's auction moves a single keyword's CPC by
 * more than the gap this module flags on any smaller sample.
 */
export const MIN_ENTITY_CLICKS = 10;

/**
 * Share of the campaign's spend an entity needs before a share-based rule fires.
 *
 * 10%, not 15%: a single keyword reaching 15% of a campaign's spend is close to
 * impossible once the list is 25 long, and the rule would simply never fire.
 */
export const MIN_SPEND_SHARE_TO_FLAG = 0.1;

/** Relative gap against the campaign average before a difference is a finding. */
export const ENTITY_GAP = 0.25;

/**
 * Multiple of the cost target at which spend with NO conversions is a finding.
 *
 * Deliberately ONE, not the stop-loss bar of two. A stop-loss pauses spending,
 * which is disruptive and needs stronger evidence; this produces a sentence a
 * merchant reads and decides on, so the honest bar is "you have spent more than
 * one conversion is worth and got none".
 */
export const WASTED_SPEND_TARGET_MULTIPLE = 1;

/** Conversions an entity needs before it is nominated for MORE budget. */
export const MIN_CONVERSIONS_TO_SCALE = 2;

/**
 * Clicks the PREVIOUS window needs before a change is reported as a trend.
 *
 * Without a floor on the baseline, 2 clicks → 1 click reads as "down 50%", which
 * is how a dashboard manufactures a crisis out of a coin flip.
 */
export const MIN_BASELINE_CLICKS_FOR_TREND = 10;

/** Movement inside this band is flat, not a trend. */
export const TREND_FLAT_BAND = 0.1;

/** Movement at or beyond this is reported. */
export const TREND_DROP = 0.25;

/**
 * Share of the daily budget an average day must reach to count as budget-capped.
 *
 * 0.9 rather than 1.0 because Google over- and under-delivers against a daily
 * budget within a wide band and almost never lands exactly on it.
 */
export const BUDGET_CAPPED_SHARE = 0.9;

/** Most findings returned. Beyond this a list stops being read. */
export const MAX_FINDINGS = 12;

// ── Shapes ──────────────────────────────────────────────────────────────────

/**
 * The concrete thing to do. Deliberately a CLOSED SET: an action the UI cannot
 * name is an action the merchant cannot take, and free-text advice is exactly
 * what this module exists to replace.
 *
 * `pause_entity` names a decision for the MERCHANT to take in Google Ads. It is
 * not a capability of this app — decision D1 forbids automatic pausing on both
 * platforms, and nothing in this build applies any of these.
 */
export type StatsActionType =
  | "raise_bid"
  | "lower_bid"
  | "add_negative"
  | "raise_budget"
  | "pause_entity"
  | "check_tracking"
  | "check_landing_page"
  | "watch";

export type FindingSeverity = "critical" | "warning" | "opportunity";

/** The grain a finding is about. Never inferred from another. */
export type FindingGrain = "campaign" | "keyword";

/** One figure behind a finding, already rendered. */
export interface CitedMetric {
  label: string;
  value: string;
  /** The absent-value explanation, when there is one. Never a fabricated zero. */
  title?: string | null;
}

export interface StatsFinding {
  /** Stable within one assembly — a React key, and the dedupe identity. */
  id: string;
  grain: FindingGrain;
  /** The entity this is about, as the merchant sees it. */
  entityLabel: string;
  /** Dedupe key: one entity yields at most one finding. */
  entityId: string;
  severity: FindingSeverity;
  title: string;
  /** Why, in one sentence, with the comparison inside it. */
  reason: string;
  /** The figures it came from. NEVER EMPTY. */
  metrics: CitedMetric[];
  actionType: StatsActionType;
  suggestedAction: string;
  /** Spend behind this entity, for ranking only. Micros. */
  spendMicros: number;
}

export interface SkippedCheck {
  check: string;
  /** What was missing, QUOTING the threshold it needed. */
  reason: string;
}

export interface AdviceResult {
  findings: StatsFinding[];
  skipped: SkippedCheck[];
}

/** A spend-ranked keyword row, declared structurally — see the header. */
export interface AdviceKeyword {
  text: string;
  matchType: string;
  impressions?: number | null;
  clicks?: number | null;
  costMicros?: number | null;
  conversions?: number | null;
}

export interface AdviceInput {
  summary: StatsSummary;
  keywords?: readonly AdviceKeyword[] | null;
  objective: CampaignObjective;
  /** The merchant's own cost target, in micros. Never back-derived. */
  targetCostMicros?: number | null;
  /** The merchant's own return target. Never back-derived. */
  targetRoas?: number | null;
  /** The campaign's daily budget, in micros. */
  budgetDailyMicros?: number | null;
  currencyCode?: string | null;
}

// ── Rendering helpers. Presentation only, and never a fabricated zero ────────

function money(micros: number | null | undefined, currency: string | null | undefined): string {
  if (micros === null || micros === undefined || !Number.isFinite(micros)) return "—";
  const amount = micros / 1_000_000;
  try {
    return new Intl.NumberFormat(undefined, {
      style: currency ? "currency" : "decimal",
      currency: currency ?? undefined,
      maximumFractionDigits: Math.abs(amount) < 100 ? 2 : 0,
    }).format(amount);
  } catch {
    return `${amount.toFixed(2)}${currency ? ` ${currency}` : ""}`;
  }
}

function count(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return new Intl.NumberFormat().format(value);
}

function percent(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(digits)}%`;
}

/**
 * The number inside a `Derived`, or null.
 *
 * `Derived` is `{ value: number | null; reason?: string }` — a number OR the
 * reason there isn't one, never both — so every read of one goes through this
 * rather than through a truthiness check that would treat a real 0 as absent.
 */
function val(derived: Derived): number | null {
  return typeof derived.value === "number" && Number.isFinite(derived.value)
    ? derived.value
    : null;
}

/** A `Derived` as a cited metric — its own reason carried into the `title`. */
function citeDerived(
  label: string,
  derived: Derived,
  render: (value: number) => string,
): CitedMetric {
  const value = val(derived);
  return value !== null
    ? { label, value: render(value) }
    : { label, value: "—", title: derived.reason ?? "not recorded" };
}

/** The word this campaign's objective uses for a conversion. */
export function conversionNoun(objective: CampaignObjective): {
  singular: string;
  plural: string;
  costLabel: string;
} {
  if (objective === "leads") {
    return { singular: "lead", plural: "leads", costLabel: "Cost per lead" };
  }
  if (objective === "sales") {
    return { singular: "sale", plural: "sales", costLabel: "Cost per sale" };
  }
  return { singular: "conversion", plural: "conversions", costLabel: "Cost per conversion" };
}

/** Whether a finding carries at least one figure. Asserted over the output. */
export function isCitedFinding(finding: StatsFinding): boolean {
  return finding.metrics.length > 0;
}

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  critical: 0,
  warning: 1,
  opportunity: 2,
};

/**
 * Severity first, then spend.
 *
 * Spend is the severity dial the reference settled on and it carries: of two
 * equally-classified problems, the one burning more of the budget is the one to
 * read first.
 */
export function sortFindings(findings: readonly StatsFinding[]): StatsFinding[] {
  return [...findings].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || b.spendMicros - a.spendMicros,
  );
}

/**
 * ONE ENTITY, ONE FINDING.
 *
 * Dedupe is by ENTITY, not by rule: something that trips both the waste rule and
 * the cost rule is one problem with one action, and printing it twice makes a
 * two-item list look like two things to fix. The first finding wins, and the
 * caller orders the rules so the most severe reading is offered first.
 */
function dedupeByEntity(findings: readonly StatsFinding[]): StatsFinding[] {
  const seen = new Set<string>();
  const out: StatsFinding[] = [];
  for (const finding of findings) {
    if (seen.has(finding.entityId)) continue;
    seen.add(finding.entityId);
    out.push(finding);
  }
  return out;
}

function num(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// ── The campaign-grain rules ────────────────────────────────────────────────

function campaignFindings(
  input: AdviceInput,
  skipped: SkippedCheck[],
): StatsFinding[] {
  const { summary, currencyCode } = input;
  const totals: RawMetrics = summary.totals;
  const derived: DerivedMetrics = summary.derived;
  const nouns = conversionNoun(input.objective);

  const spend = num(totals.costMicros);
  const clicks = num(totals.clicks);
  const impressions = num(totals.impressions);
  const conversions = num(totals.conversions);
  const target = num(input.targetCostMicros);

  const findings: StatsFinding[] = [];
  const spendFor = spend ?? 0;

  // ── No delivery at all. Read BEFORE anything rate-based: a campaign that did
  //    not serve has no rates to judge, and "0% CTR" would be a verdict on
  //    something that never happened.
  if (impressions !== null && impressions === 0 && summary.coverage.daysWithData > 0) {
    findings.push({
      id: "campaign:no-delivery",
      grain: "campaign",
      entityLabel: "This campaign",
      entityId: "campaign",
      severity: "critical",
      title: "This campaign did not serve at all in this period",
      reason:
        `Google recorded 0 impressions across ${summary.coverage.daysWithData} day` +
        `${summary.coverage.daysWithData === 1 ? "" : "s"} of data. A campaign that is not ` +
        "being shown cannot spend, cannot be optimised, and is usually paused, out of budget, " +
        "or has no approved ad.",
      metrics: [
        { label: "Impressions", value: "0" },
        { label: "Days with data", value: count(summary.coverage.daysWithData) },
        { label: "Spend", value: money(spend, currencyCode) },
      ],
      actionType: "check_landing_page",
      suggestedAction:
        "Check the campaign's status, its ad approval state and its budget in Google Ads.",
      spendMicros: spendFor,
    });
    return findings;
  }

  if (impressions === null) {
    skipped.push({
      check: "Delivery",
      reason:
        "No impressions have been read for this period, so whether the campaign served at all " +
        "is unknown. Refresh to read it from Google.",
    });
  }

  // ── Spent with nothing to show for it. ABSOLUTE, and it runs before any
  //    volume gate: this is arithmetic that needs no siblings and no rates. The
  //    reference recorded a live bug here — behind the gate, an entity burning
  //    real money over few impressions came back as "not enough data", which is
  //    a report that spending is unmeasurable while the spending IS the
  //    measurement.
  if (target !== null && spend !== null && conversions !== null) {
    if (conversions === 0 && spend >= target * WASTED_SPEND_TARGET_MULTIPLE) {
      findings.push({
        id: "campaign:wasted-spend",
        grain: "campaign",
        entityLabel: "This campaign",
        entityId: "campaign",
        severity: "critical",
        title: `Spent more than one ${nouns.singular} is worth, with no ${nouns.plural}`,
        reason:
          `${money(spend, currencyCode)} spent and ${nouns.plural} recorded: none. Your own ` +
          `target is ${money(target, currencyCode)} per ${nouns.singular}, so this period has ` +
          `cost more than a ${nouns.singular} is worth to you and returned nothing.`,
        metrics: [
          { label: "Spend", value: money(spend, currencyCode) },
          { label: nouns.plural.replace(/^./, (c) => c.toUpperCase()), value: "0" },
          { label: `Your target per ${nouns.singular}`, value: money(target, currencyCode) },
          { label: "Clicks", value: count(clicks) },
        ],
        actionType: "check_tracking",
        suggestedAction:
          `Confirm conversion tracking is recording ${nouns.plural} before changing bids — ` +
          "clicks with no recorded conversions is as often a tracking gap as a targeting one.",
        spendMicros: spendFor,
      });
    } else if (conversions > 0 && val(derived.costPerConversionMicros) !== null) {
      const actual = val(derived.costPerConversionMicros)!;
      const gap = (actual - target) / target;
      if (gap >= ENTITY_GAP) {
        findings.push({
          id: "campaign:cost-above-target",
          grain: "campaign",
          entityLabel: "This campaign",
          entityId: "campaign",
          severity: "warning",
          title: `${nouns.costLabel} is above your target`,
          reason:
            `${money(actual, currencyCode)} per ${nouns.singular} against your target of ` +
            `${money(target, currencyCode)} — ${percent(gap, 0)} higher.`,
          metrics: [
            { label: nouns.costLabel, value: money(actual, currencyCode) },
            { label: "Your target", value: money(target, currencyCode) },
            { label: nouns.plural.replace(/^./, (c) => c.toUpperCase()), value: count(conversions) },
            { label: "Spend", value: money(spend, currencyCode) },
          ],
          actionType: "lower_bid",
          suggestedAction:
            "Lower the bid cap, or cut the keywords below that are buying the expensive clicks.",
          spendMicros: spendFor,
        });
      } else if (gap <= -ENTITY_GAP && conversions >= MIN_CONVERSIONS_TO_SCALE) {
        // THE ONE POSITIVE RULE, AND IT IS NARROW. Cheap conversions alone are
        // not evidence that more spend would buy more of them, so this needs a
        // real count behind it as well as a cost under target.
        findings.push({
          id: "campaign:cost-below-target",
          grain: "campaign",
          entityLabel: "This campaign",
          entityId: "campaign",
          severity: "opportunity",
          title: `${nouns.costLabel} is comfortably under your target`,
          reason:
            `${money(actual, currencyCode)} per ${nouns.singular} against a target of ` +
            `${money(target, currencyCode)}, over ${count(conversions)} ${nouns.plural}. There ` +
            "is room to buy more of the same traffic.",
          metrics: [
            { label: nouns.costLabel, value: money(actual, currencyCode) },
            { label: "Your target", value: money(target, currencyCode) },
            { label: nouns.plural.replace(/^./, (c) => c.toUpperCase()), value: count(conversions) },
          ],
          actionType: "raise_budget",
          suggestedAction: "Consider raising the daily budget while the cost stays under target.",
          spendMicros: spendFor,
        });
      }
    }
  } else if (target === null) {
    // A TARGET IS NEVER BACK-DERIVED. With none there is no absolute yardstick
    // for "too much", so the check names itself rather than inventing one.
    skipped.push({
      check: `${nouns.costLabel} against target`,
      reason:
        `This campaign has no ${nouns.singular} target saved, so there is no figure to judge ` +
        "its cost against. AutoAds AI will not assume one — set Target Cost per Lead on the " +
        "campaign's settings and this check runs.",
    });
  }

  // ── Budget pacing. Only meaningful over days that were actually read.
  const budget = num(input.budgetDailyMicros);
  if (budget !== null && budget > 0 && spend !== null && summary.coverage.daysWithData > 0) {
    const perDay = spend / summary.coverage.daysWithData;
    if (perDay >= budget * BUDGET_CAPPED_SHARE) {
      findings.push({
        id: "campaign:budget-capped",
        grain: "campaign",
        entityLabel: "This campaign",
        entityId: "campaign:budget",
        severity: "opportunity",
        title: "Spending is running at the daily budget",
        reason:
          `${money(perDay, currencyCode)} a day against a budget of ` +
          `${money(budget, currencyCode)}, over ${summary.coverage.daysWithData} day` +
          `${summary.coverage.daysWithData === 1 ? "" : "s"} of data. A campaign at its cap is ` +
          "turning away auctions it could have entered.",
        metrics: [
          { label: "Average per day", value: money(perDay, currencyCode) },
          { label: "Daily budget", value: money(budget, currencyCode) },
          { label: "Days counted", value: count(summary.coverage.daysWithData) },
        ],
        actionType: "raise_budget",
        suggestedAction:
          "Raise the daily budget only if the cost per conversion above is where you want it.",
        spendMicros: spendFor,
      });
    }
  } else if (budget === null) {
    skipped.push({
      check: "Budget pacing",
      reason: "This campaign has no stored daily budget, so its pacing cannot be judged.",
    });
  }

  // ── Period over period. Gated on the BASELINE, not on the current window.
  const comparison = summary.comparison;
  if (comparison) {
    const baselineClicks = num(comparison.totals.clicks);
    if (baselineClicks !== null && baselineClicks >= MIN_BASELINE_CLICKS_FOR_TREND) {
      const clickChange = comparison.changes.clicks;
      const clickChangeValue = val(clickChange);
      if (clickChangeValue !== null && clickChangeValue <= -TREND_DROP) {
        findings.push({
          id: "campaign:clicks-down",
          grain: "campaign",
          entityLabel: "This campaign",
          entityId: "campaign:trend",
          severity: "warning",
          title: "Clicks are down on the previous period",
          reason:
            `${count(clicks)} clicks against ${count(baselineClicks)} in the ` +
            `${comparison.window.days} days before — ${percent(clickChangeValue, 0)}.`,
          metrics: [
            { label: "Clicks this period", value: count(clicks) },
            { label: "Clicks previous period", value: count(baselineClicks) },
            { label: "Change", value: percent(clickChangeValue, 0) },
            citeDerived("Spend change", comparison.changes.costMicros, (v) => percent(v, 0)),
          ],
          actionType: "watch",
          suggestedAction:
            "Check whether the budget, the bids or the competition moved — a drop this size is " +
            "rarely seasonal.",
          spendMicros: spendFor,
        });
      }
    } else {
      skipped.push({
        check: "Period-on-period trend",
        reason:
          `The previous ${comparison.window.days} days carry ${count(baselineClicks ?? 0)} ` +
          `clicks and this check needs at least ${MIN_BASELINE_CLICKS_FOR_TREND}. Below that, ` +
          "one click's difference reads as a large percentage swing.",
      });
    }
  } else {
    skipped.push({
      check: "Period-on-period trend",
      reason:
        "There is no previous period to compare against, so nothing here is reported as rising " +
        "or falling.",
    });
  }

  // ── Return on spend, only when the account actually records a value.
  const roasTarget = num(input.targetRoas);
  const roasValue = val(derived.roas);
  if (roasTarget !== null && roasValue !== null) {
    const actual = roasValue;
    if (actual < roasTarget) {
      findings.push({
        id: "campaign:roas-below-target",
        grain: "campaign",
        entityLabel: "This campaign",
        entityId: "campaign:roas",
        severity: "warning",
        title: "Return on ad spend is below your target",
        reason:
          `${actual.toFixed(2)}× returned against a target of ${roasTarget.toFixed(2)}× on ` +
          `${money(spend, currencyCode)} of spend.`,
        metrics: [
          { label: "ROAS", value: `${actual.toFixed(2)}×` },
          { label: "Your target", value: `${roasTarget.toFixed(2)}×` },
          { label: "Spend", value: money(spend, currencyCode) },
          { label: "Conversion value", value: money(totals.conversionValueMicros, currencyCode) },
        ],
        actionType: "lower_bid",
        suggestedAction: "Lower bids on the keywords below that spend without returning value.",
        spendMicros: spendFor,
      });
    }
  } else if (roasTarget !== null && roasValue === null) {
    skipped.push({
      check: "Return on ad spend",
      reason: derived.roas.reason ?? "the return on this spend was not recorded",
    });
  }

  return findings;
}

// ── The keyword-grain rules ─────────────────────────────────────────────────

function keywordFindings(input: AdviceInput, skipped: SkippedCheck[]): StatsFinding[] {
  const keywords = input.keywords ?? [];
  const { currencyCode } = input;
  const nouns = conversionNoun(input.objective);

  if (keywords.length === 0) {
    skipped.push({
      check: "Keyword-level waste and cost",
      reason:
        "No per-keyword figures have been read for this period. Refresh to read them from " +
        "Google — this app stores only a spend-ranked, capped list, and there is none yet.",
    });
    return [];
  }

  const campaignSpend = num(input.summary.totals.costMicros) ?? 0;
  const campaignCpcValue = val(input.summary.derived.averageCpcMicros);
  const target = num(input.targetCostMicros);
  const findings: StatsFinding[] = [];

  let anyJudgeable = false;

  for (const keyword of keywords) {
    const spend = num(keyword.costMicros);
    const clicks = num(keyword.clicks);
    const conversions = num(keyword.conversions);
    if (spend === null || spend <= 0) continue;

    const label = `${keyword.text}${keyword.matchType ? ` (${keyword.matchType.toLowerCase()})` : ""}`;
    const entityId = `keyword:${keyword.text}:${keyword.matchType}`;
    const share = campaignSpend > 0 ? spend / campaignSpend : 0;
    const judgeable = clicks !== null && clicks >= MIN_ENTITY_CLICKS;
    if (judgeable) anyJudgeable = true;

    // ── ABSOLUTE WASTE FIRST, and deliberately NOT behind the volume gate, for
    //    the reason the reference recorded: the spending is itself the
    //    measurement, so refusing to judge it for want of clicks reports real
    //    money as unmeasurable.
    if (target !== null && conversions !== null && conversions === 0 && spend >= target) {
      findings.push({
        id: `${entityId}:wasted`,
        grain: "keyword",
        entityLabel: label,
        entityId,
        severity: "critical",
        title: "Spent more than a conversion is worth and returned none",
        reason:
          `${money(spend, currencyCode)} on this keyword, ${count(clicks)} click` +
          `${clicks === 1 ? "" : "s"}, and no ${nouns.plural}. Your target is ` +
          `${money(target, currencyCode)} per ${nouns.singular}.`,
        metrics: [
          { label: "Spend", value: money(spend, currencyCode) },
          { label: "Clicks", value: count(clicks) },
          { label: nouns.plural.replace(/^./, (c) => c.toUpperCase()), value: "0" },
          { label: "Share of campaign spend", value: percent(share, 0) },
        ],
        actionType: "add_negative",
        suggestedAction:
          "If the intent behind this term is wrong for what you sell, add it as a negative. If " +
          "the intent is right, it is a bid or landing-page problem rather than a negative.",
        spendMicros: spend,
      });
      continue;
    }

    // ── The SHARE form stays behind the gate, deliberately: a share of a
    //    trivial total is not a finding, and flagging it floods the list.
    if (
      judgeable &&
      conversions !== null &&
      conversions === 0 &&
      share >= MIN_SPEND_SHARE_TO_FLAG
    ) {
      findings.push({
        id: `${entityId}:share-no-conversions`,
        grain: "keyword",
        entityLabel: label,
        entityId,
        severity: "warning",
        title: "Taking a large share of spend with no conversions",
        reason:
          `${percent(share, 0)} of this campaign's spend, ${count(clicks)} clicks, and no ` +
          `${nouns.plural} recorded in this period.`,
        metrics: [
          { label: "Share of campaign spend", value: percent(share, 0) },
          { label: "Spend", value: money(spend, currencyCode) },
          { label: "Clicks", value: count(clicks) },
          { label: nouns.plural.replace(/^./, (c) => c.toUpperCase()), value: "0" },
        ],
        actionType: "lower_bid",
        suggestedAction: "Lower this keyword's bid, or review the page it sends people to.",
        spendMicros: spend,
      });
      continue;
    }

    // ── Cost per click against the campaign's own average. A RATE, so it is
    //    gated: comparing a three-click keyword's CPC to the campaign is noise.
    if (judgeable && campaignCpcValue !== null && campaignCpcValue > 0 && clicks !== null) {
      const cpc = spend / clicks;
      const gap = (cpc - campaignCpcValue) / campaignCpcValue;
      if (gap >= ENTITY_GAP) {
        findings.push({
          id: `${entityId}:expensive`,
          grain: "keyword",
          entityLabel: label,
          entityId,
          severity: conversions !== null && conversions > 0 ? "opportunity" : "warning",
          title: "Buying clicks well above this campaign's average",
          reason:
            `${money(cpc, currencyCode)} a click against the campaign's ` +
            `${money(campaignCpcValue, currencyCode)} — ${percent(gap, 0)} higher, over ` +
            `${count(clicks)} clicks.`,
          metrics: [
            { label: "Cost per click", value: money(cpc, currencyCode) },
            { label: "Campaign average", value: money(campaignCpcValue, currencyCode) },
            { label: "Clicks", value: count(clicks) },
            {
              label: nouns.plural.replace(/^./, (c) => c.toUpperCase()),
              value: count(conversions),
            },
          ],
          actionType: "lower_bid",
          suggestedAction:
            conversions !== null && conversions > 0
              ? "It is converting, so treat this as a bid ceiling question rather than a cut."
              : "Lower the bid on this keyword before it spends more.",
          spendMicros: spend,
        });
        continue;
      }
    }

    // ── The one positive keyword rule, and it is narrow for the same reason the
    //    campaign one is.
    if (
      target !== null &&
      conversions !== null &&
      conversions >= MIN_CONVERSIONS_TO_SCALE &&
      spend / conversions <= target
    ) {
      const cpa = spend / conversions;
      findings.push({
        id: `${entityId}:strong`,
        grain: "keyword",
        entityLabel: label,
        entityId,
        severity: "opportunity",
        title: `Converting under your target ${nouns.singular} cost`,
        reason:
          `${count(conversions)} ${nouns.plural} at ${money(cpa, currencyCode)} each, against ` +
          `a target of ${money(target, currencyCode)}.`,
        metrics: [
          { label: nouns.costLabel, value: money(cpa, currencyCode) },
          { label: "Your target", value: money(target, currencyCode) },
          { label: nouns.plural.replace(/^./, (c) => c.toUpperCase()), value: count(conversions) },
          { label: "Spend", value: money(spend, currencyCode) },
        ],
        actionType: "raise_bid",
        suggestedAction: "Raise this keyword's bid to win more of the same traffic.",
        spendMicros: spend,
      });
    }
  }

  if (!anyJudgeable) {
    skipped.push({
      check: "Keyword cost against the campaign average",
      reason:
        `No keyword reached ${MIN_ENTITY_CLICKS} clicks in this period, so none can have its ` +
        "cost per click compared with the campaign's. An average over fewer clicks than that " +
        "is one auction's noise.",
    });
  }

  return findings;
}

/**
 * The analysis, from figures this workspace has already read.
 *
 * Campaign-grain rules run first so that when an entity appears at both grains
 * the campaign-level reading — the more severe one — is the one that survives
 * the dedupe.
 */
export function buildStatsAdvice(input: AdviceInput): AdviceResult {
  const skipped: SkippedCheck[] = [];

  // NOTHING IS JUDGED FROM A PERIOD THAT WAS NEVER READ. A window with no rows
  // is not a window with no activity, and every rule below would otherwise read
  // an absence as a zero.
  if (input.summary.coverage.daysWithData === 0) {
    return {
      findings: [],
      skipped: [
        {
          check: "Every check",
          reason:
            `Nothing has been read for these ${input.summary.coverage.days} days, so there is ` +
            "no evidence to judge. That is not the same as no activity — press Refresh to read " +
            "this period from Google.",
        },
      ],
    };
  }

  const findings = dedupeByEntity([
    ...campaignFindings(input, skipped),
    ...keywordFindings(input, skipped),
  ]);

  // RULE 1, ENFORCED RATHER THAN TRUSTED: a finding that somehow carries no
  // figure is dropped rather than shown, because an uncited claim about a
  // merchant's money is the one thing this module exists to prevent.
  const cited = findings.filter(isCitedFinding);

  return { findings: sortFindings(cited).slice(0, MAX_FINDINGS), skipped };
}
