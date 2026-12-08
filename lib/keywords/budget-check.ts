import type { CampaignObjective, KeywordFunnelStage } from "../domain/vocabulary";
import {
  ceilToUnitMicros,
  floorToUnitMicros,
  formatCount,
  formatCpcMicros,
  formatMicros,
  formatMultiple,
  formatPercent,
} from "../domain/money";

// ─────────────────────────────────────────────────────────────────────────────
// THE BUDGET REALITY CHECK. **PURE — no I/O, no clock, no DB.**
//
// WHY THIS IS ONE MODULE
//
// The reference had FOUR implementations of "is this budget realistic", and they
// disagreed with each other:
//
//   A) an inline block in the import panel — a hardcoded 2% conversion rate,
//      computed purely from the four numbers the merchant had just typed, shown
//      before a single keyword existed;
//   B) a near-copy on the Shopping page — read the stored rate and then printed
//      "2% CVR" in its own explanation regardless;
//   C) one inside a PATCH handler — the only one that read real keyword bids, and
//      the only one nothing ever rendered;
//   D) a paragraph of arithmetic inside the classifier prompt.
//
// So there is one here, the server that stores the verdict and the screen that
// renders it both call it, and neither can drift from the other.
//
// ── THE RULE: A VERDICT COMES FROM REAL BIDS, OR THERE IS NO VERDICT ──
//
// `evaluateBudgetCheck` returns NULL when it has nothing to judge — not a
// softened message, not a "looks fine", not a guess wearing a warning's clothes.
// Budget, ROAS and AOV typed into a form are three numbers the merchant chose;
// multiplying them together and handing the result back as a FINDING tells them
// nothing they did not already know while looking exactly like evidence. This is
// the same "a failed read is not a finding" rule the conversion-health gate and
// the classifier's no-catalogue branch hold.
//
// Every conversion-rate figure is attributed in the sentence itself, so a reader
// can tell a measurement from the planning assumption without being told to check.
//
// ── EVERY AMOUNT IS MICROS AND EVERY SENTENCE TAKES A CURRENCY ──
//
// The reference writes `₹${budget}` into forty sentences because it runs for one
// business in one country. See `lib/domain/money.ts` for why that cannot be
// carried over as-is, and why nothing here converts between currencies.
// ─────────────────────────────────────────────────────────────────────────────

// ── constants, each argued ──────────────────────────────────────────────────

/** Used only when the merchant has set no conversion rate. Always printed. */
export const DEFAULT_CONVERSION_RATE_PCT = 2;

/**
 * Target-ROAS fallback for callers with no stored value.
 *
 * 3, matching every path in the reference that mattered — its launch route, its
 * CSV import and its classifier all used 3, and only the deleted panel used 2,
 * which meant the warning a merchant saw and the campaign they launched were
 * judged against different targets.
 */
export const DEFAULT_TARGET_ROAS = 3;

/**
 * Conversions/day the recommended budget is sized for.
 *
 * This was a flat 3 in the reference and it produced a genuinely bad number.
 * Since `recommended = (aov ÷ targetRoas) × pace`, a pace of 3 against the very
 * common `targetRoas = 3` CANCELS EXACTLY — the recommended daily spend came out
 * numerically identical to average order value, which reads like a bug even
 * though the arithmetic is right. On a real store that meant proposing about
 * 5,565/day to an account that had never recorded a single conversion.
 *
 * Three a day is a pace worth funding once the funnel has proven it converts.
 * Before that it is a bet, so a new account is sized for one: enough for Smart
 * Bidding to start learning, small enough that the learning is cheap.
 */
export const CONVERSIONS_PER_DAY_NEW = 1;
export const CONVERSIONS_PER_DAY_ESTABLISHED = 3;

/** Which pace to fund. UNKNOWN HISTORY IS TREATED AS NEW — the cautious direction. */
export function conversionsPerDayTarget(hasConversionHistory: boolean): number {
  return hasConversionHistory ? CONVERSIONS_PER_DAY_ESTABLISHED : CONVERSIONS_PER_DAY_NEW;
}

/** Estimated return below this fraction of target is called out. */
export const ROAS_SHORTFALL_RATIO = 0.7;

/**
 * How far ABOVE the recommendation a budget must sit before it is flagged.
 *
 * The verdict used to be one-directional — it could say "raise this" and never
 * "you are funding far more than this needs" — so an over-funded pipeline got
 * silence, and silence reads as approval.
 *
 * It is ADVICE, never an error. Deliberately buying volume ahead of the starter
 * pace is a legitimate choice and the message says so.
 */
export const BUDGET_OVERSHOOT_RATIO = 2;

/**
 * Keywords that must carry a real bid before any verdict is issued.
 *
 * One keyword is an anecdote: a single high-bid term would set the average and
 * produce a confident "your CPCs are too high" about a campaign that does not
 * exist yet.
 */
export const MIN_KEYWORDS_TO_JUDGE = 5;

/** Clicks/day below which a campaign cannot learn anything, or teach anything. */
export const MIN_CLICKS_PER_DAY_FOR_LEARNING = 10;

/** Leads/day the recommendation paces for, before and after proven conversions. */
export const LEADS_PER_DAY_NEW = 1;
export const LEADS_PER_DAY_ESTABLISHED = 3;
/** Recorded conversions at which the full lead pace applies. */
export const CONVERSIONS_FOR_FULL_LEAD_PACE = 15;

/** Ramps the lead pace with proven conversions rather than stepping at one. */
export function leadsPerDayTarget(conversions: number | null | undefined): number {
  const recorded = typeof conversions === "number" && conversions > 0 ? conversions : 0;
  if (recorded >= CONVERSIONS_FOR_FULL_LEAD_PACE) return LEADS_PER_DAY_ESTABLISHED;
  const span = LEADS_PER_DAY_ESTABLISHED - LEADS_PER_DAY_NEW;
  const progress = recorded / CONVERSIONS_FOR_FULL_LEAD_PACE;
  return Math.round((LEADS_PER_DAY_NEW + span * progress) * 100) / 100;
}

export const DAYS_PER_MONTH = 30.4;
/** Share of available impressions a new campaign can realistically win. */
export const ATTAINABLE_IMPRESSION_SHARE = 0.5;
/** Planning CTR when nothing has been measured. Stated wherever it is used. */
export const ASSUMED_SEARCH_CTR_PCT = 5;
/** Keywords that must carry a volume before demand is estimated at all. */
export const MIN_KEYWORDS_FOR_DEMAND = 3;

/** Funnel-stage weights on a PLANNING conversion rate. Never on a measured one. */
export const INTENT_WEIGHT: Readonly<Record<KeywordFunnelStage, number>> = {
  bofu: 1.3,
  mofu: 1.0,
  tofu: 0.6,
};

/** Mean ÷ median above which the skew is worth telling the merchant about. */
export const CPC_SKEW_WORTH_REPORTING = 1.15;

/** Expected CPL above this multiple of target is called an overrun. */
export const LEAD_CPL_OVERRUN_RATIO = 1.3;

// ── the Target CPL recommendation: what a lead is WORTH ─────────────────────
//
// THE BUSINESS-MODEL SPLIT LIVES HERE. A revenue objective prices a conversion
// by AOV, through the ROAS path. A LEAD is not a sale — it is an enquiry that
// may become one — so its target comes from what a lead is worth to this
// business (its average customer value), never from AOV and never from what the
// keywords happen to cost.
//
// Deriving a target from CPC ÷ CVR is exactly the defect this tier structure
// exists to prevent: that answers "what will a lead cost" when the question is
// "what is a lead worth", and the two are unrelated.

/**
 * The most of a lead's value that may be spent acquiring it.
 *
 * Applied ONLY as a cap, and ONLY against a value the account actually reported
 * or the merchant actually entered. A campaign paying more than a third of a
 * lead's worth to win it has no room left for the cost of serving the work, so a
 * recommendation above that line would be advice to lose money. It never RAISES
 * a recommendation — a business with valuable leads is not told to bid more.
 */
export const MAX_CPL_SHARE_OF_LEAD_VALUE = 0.3;

/**
 * The literal value a pipeline carries when nobody entered one, in micros.
 *
 * Read as "not set" for this constraint only, exactly as the auto-written
 * "products" category reads as unset. Without it, every pipeline that has never
 * had a Value per Lead entered would be capped from a number nobody chose.
 *
 * Residual risk, accepted — the same trade the category placeholder makes: a
 * merchant whose lead value genuinely is this figure has it ignored as a cap.
 */
export const PLACEHOLDER_LEAD_VALUE_MICROS = 1_000 * 1_000_000;

/** Whether a stored Value per Lead is real enough to constrain a recommendation. */
export function isUsableLeadValue(micros: number | null | undefined): micros is number {
  return typeof micros === "number" && micros > 0 && micros !== PLACEHOLDER_LEAD_VALUE_MICROS;
}

/**
 * Rounds to a figure a person would actually type, in micros.
 *
 * `roundUp` for an ESTIMATE: an estimated target is the expected cost, so
 * rounding it down would manufacture a shortfall out of the rounding step alone
 * and open a campaign with a warning about a target the app itself chose.
 */
export function roundTargetCplMicros(micros: number, roundUp: boolean): number {
  const major = micros / 1_000_000;
  const step = major < 100 ? 10 : major < 1_000 ? 50 : major < 10_000 ? 100 : 500;
  const rounded = roundUp
    ? Math.ceil(major / step) * step
    : Math.round(major / step) * step;
  return Math.max(step, rounded) * 1_000_000;
}

/** Where a Target CPL came from. `planning` means there is no defensible one. */
export type TargetCplSource = "user" | "historical" | "business_value" | "planning";

export interface TargetCplRecommendation {
  /** The figure to use, rounded. NULL when no defensible target exists. */
  valueMicros: number | null;
  /** Before rounding and before the lead-value cap. Null alongside a null value. */
  rawMicros: number | null;
  source: Exclude<TargetCplSource, "user">;
  /** True only for `historical`. */
  basedOnHistory: boolean;
  /**
   * Whether this rests on real evidence at all.
   *
   * `historical` and `business_value` are defensible; `planning` is not a weaker
   * number, it is the ABSENCE of one, and nothing may render it as a figure.
   */
  isDefensible: boolean;
  /** One sentence naming what this came from — or what is missing. */
  basis: string;
  /** The lead value that capped this, when one did. */
  cappedByLeadValueMicros: number | null;
  /** Recorded conversions behind a historical recommendation. */
  conversions: number | null;
}

/**
 * The Target CPL to size a lead-gen budget against, in three tiers.
 *
 * 1. HISTORICAL — what leads have actually cost, capped at the share above.
 * 2. BUSINESS VALUE — a conservative share of what a lead is worth, rounded
 *    DOWN so a first target errs toward affordable rather than toward the
 *    ceiling. This is the service / lead-generation case.
 * 3. PLANNING — null. Not a fallback figure: an account with no conversion
 *    history and no recorded lead value genuinely has no defensible target, and
 *    the honest answer is to say so and ask.
 *
 * A value the ACCOUNT REPORTED outranks one the merchant typed.
 */
export function recommendTargetCpl(input: {
  history?: ConversionHistory | null;
  /** The merchant's own Value per Lead / average customer value, in micros. */
  storedLeadValueMicros?: number | null;
  currencyCode: string | null;
}): TargetCplRecommendation {
  const measuredValue = input.history?.measuredLeadValueMicros ?? null;
  const typedValue = isUsableLeadValue(input.storedLeadValueMicros)
    ? input.storedLeadValueMicros
    : null;
  const leadValue =
    typeof measuredValue === "number" && measuredValue > 0 ? measuredValue : typedValue;
  const leadValueIsMeasured = leadValue !== null && leadValue === measuredValue;
  const leadValueClause = leadValueIsMeasured
    ? "has been worth in your reports"
    : "is worth to you";

  const conversions = input.history?.conversions ?? null;
  const measuredCpl = input.history?.measuredCplMicros;
  const sharePct = Math.round(MAX_CPL_SHARE_OF_LEAD_VALUE * 100);

  // ── 1. what leads have actually cost ──────────────────────────────────────
  if (typeof measuredCpl === "number" && measuredCpl > 0) {
    const ceiling = leadValue !== null ? leadValue * MAX_CPL_SHARE_OF_LEAD_VALUE : null;
    const capped = ceiling !== null && ceiling < measuredCpl;
    const raw = capped ? (ceiling as number) : measuredCpl;
    return {
      valueMicros: roundTargetCplMicros(raw, false),
      rawMicros: raw,
      source: "historical",
      basedOnHistory: true,
      isDefensible: true,
      cappedByLeadValueMicros: capped ? leadValue : null,
      conversions,
      basis:
        `Based on what your leads have actually cost — ${formatMicros(measuredCpl, input.currencyCode)} across ` +
        `${conversions ?? 0} recorded conversion${conversions === 1 ? "" : "s"} in your reports.` +
        (capped
          ? ` Held at ${sharePct}% of the ${formatMicros(leadValue as number, input.currencyCode)} a lead ` +
            `${leadValueClause}, because your recorded cost is above what a lead earns.`
          : ""),
    };
  }

  // ── 2. what a lead is WORTH ───────────────────────────────────────────────
  if (leadValue !== null) {
    const raw = leadValue * MAX_CPL_SHARE_OF_LEAD_VALUE;
    return {
      valueMicros: roundTargetCplMicros(raw, false),
      rawMicros: raw,
      source: "business_value",
      basedOnHistory: false,
      isDefensible: true,
      cappedByLeadValueMicros: null,
      conversions,
      basis:
        `A conservative ${sharePct}% of the ${formatMicros(leadValue, input.currencyCode)} a lead ` +
        `${leadValueClause}, leaving room for the cost of serving the work. This account has no ` +
        "recorded conversions yet, so it is a starting target from your own economics rather than " +
        "from measured performance — raise or lower it as you learn.",
    };
  }

  // ── 3. no defensible target ───────────────────────────────────────────────
  return {
    valueMicros: null,
    rawMicros: null,
    source: "planning",
    basedOnHistory: false,
    isDefensible: false,
    cappedByLeadValueMicros: null,
    conversions,
    basis:
      "We cannot recommend a Target Cost per Lead yet: this account has no conversion history that " +
      "meets our reliability bar, and no lead value has been recorded. Enter what one enquiry is " +
      "worth to you — a common starting point is a quarter to a third of the value of a won " +
      "client — and we will size the budget from it.",
  };
}

// ── inputs ───────────────────────────────────────────────────────────────────

/** One keyword, as the budget check needs it. Every metric optional and nullable. */
export interface BudgetKeywordRow {
  /** Top-of-page high bid in MICROS. Absent means not measured, never zero. */
  topOfPageBidHighMicros?: number | null;
  avgMonthlySearches?: number | null;
  funnelStage?: KeywordFunnelStage | null;
}

/** What the account has actually done, when anything has. */
export interface ConversionHistory {
  /** Recorded conversions in the measurement window. */
  conversions?: number | null;
  /** A rate MEASURED on this account, as a percentage. Beats a stored one. */
  measuredConversionRatePct?: number | null;
  /** A cost per lead this account has actually paid, in micros. */
  measuredCplMicros?: number | null;
  /**
   * What a lead has been WORTH on this account, in micros.
   *
   * Conversion value ÷ conversions. The numerator of the Target CPL
   * recommendation, and a different question from `measuredCplMicros`: what a
   * lead earns, not what it cost to buy.
   */
  measuredLeadValueMicros?: number | null;
}

export interface BudgetSettings {
  objective: CampaignObjective;
  /** The account's currency. No default — see `lib/domain/money.ts`. */
  currencyCode: string | null;
  budgetDailyMicros?: number | null;
  targetRoas?: number | null;
  aovMicros?: number | null;
  targetCplMicros?: number | null;
  bidCapMicros?: number | null;
  /** Percent, e.g. 2 for 2%. Absent means the planning assumption applies. */
  conversionRatePct?: number | null;
  history?: ConversionHistory | null;
  /** Fewest measured keywords before a verdict. Defaults to `MIN_KEYWORDS_TO_JUDGE`. */
  minKeywordsToJudge?: number;
}

export type BudgetSeverity = "ok" | "warning";

export interface BudgetVerdict {
  severity: BudgetSeverity;
  /** The sentence shown to the merchant and stored. Already currency-formatted. */
  message: string;
  recommendedBudgetMicros: number;
  /** Conversions or leads per day the recommendation was sized for. */
  perDayTarget: number;
  hasConversionHistory: boolean;
  /**
   * The CPC the target supports, in micros. NULL on a lead verdict with no
   * defensible target — there is no ceiling to state, and 0 would read as one.
   */
  maxAffordableCpcMicros: number | null;
  /**
   * Whether this verdict is asking for the budget to be RAISED to the
   * recommendation. Decided here rather than by the UI so the "Apply" action and
   * the sentence explaining it can never disagree — the same reason the whole
   * check lives in one function.
   */
  recommendsHigherBudget: boolean;
  /** Whether it is asking for the bid cap to be lowered to the affordable CPC. */
  recommendsLowerBidCap: boolean;
  /** Mutually exclusive with `recommendsHigherBudget`: same figure, other side. */
  recommendsLowerBudget: boolean;
  /**
   * Estimated return multiple. NULL on a lead verdict, where a "return" is not a
   * statistic a lead campaign has — a lead carries no revenue, so dividing its
   * value by a multiple would be inventing one.
   */
  estimatedRoas: number | null;
  /** The typical CPC the verdict reasoned from, in micros. */
  typicalCpcMicros: number;
  keywordsMeasured: number;
  conversionRatePct: number;
  /** Where that rate came from. Rendered in the sentence, never left implicit. */
  conversionRateSource: ConversionRateSource;
  /** The lead plan, present ONLY on a leads verdict. Its absence identifies a ROAS one. */
  lead?: LeadPlan;
}

export type ConversionRateSource = "measured" | "user" | "planning";

// ── shared arithmetic ────────────────────────────────────────────────────────

/**
 * Mean and MEDIAN bid across the rows that carry one.
 *
 * The median is what sizes a campaign, and that is a real decision rather than
 * statistical taste. On the reference's live account one approved set ran
 * 1,483–8,393 with a mean of 3,727 and a median of 3,024: a handful of expensive
 * consultancy terms would otherwise size the entire campaign around keywords that
 * are a small minority of it. A median cannot be moved by an outlier at all,
 * which is exactly the property wanted here — and the SKEW between the two is
 * reported, so the merchant learns that a few terms are expensive rather than
 * having it silently smoothed away.
 */
export function typicalCpc(rows: readonly BudgetKeywordRow[]): {
  typicalCpcMicros: number;
  meanCpcMicros: number;
  skew: number;
  keywordsMeasured: number;
} {
  const bids = rows
    .map((row) => row.topOfPageBidHighMicros)
    .filter((bid): bid is number => typeof bid === "number" && bid > 0)
    .sort((a, b) => a - b);

  if (bids.length === 0) {
    return { typicalCpcMicros: 0, meanCpcMicros: 0, skew: 1, keywordsMeasured: 0 };
  }

  const mean = bids.reduce((sum, bid) => sum + bid, 0) / bids.length;
  const middle = Math.floor(bids.length / 2);
  const median =
    bids.length % 2 === 0 ? (bids[middle - 1] + bids[middle]) / 2 : bids[middle];

  return {
    typicalCpcMicros: median,
    meanCpcMicros: mean,
    skew: median > 0 ? mean / median : 1,
    keywordsMeasured: bids.length,
  };
}

/**
 * How much the keyword set's funnel mix should move a PLANNING conversion rate.
 *
 * Returns a multiplier of 1 with `known: false` when no keyword carries a stage,
 * so an unlabelled set is never adjusted on a guess about what it probably
 * contains. Never applied to a MEASURED rate: a measurement of this account
 * multiplied by a heuristic about the keyword set is a guess wearing a
 * measurement's clothes.
 */
export function intentAdjustment(rows: readonly BudgetKeywordRow[]): {
  multiplier: number;
  known: boolean;
} {
  let labelled = 0;
  let weighted = 0;
  for (const row of rows) {
    const stage = row.funnelStage;
    if (!stage) continue;
    labelled += 1;
    weighted += INTENT_WEIGHT[stage];
  }
  if (labelled === 0) return { multiplier: 1, known: false };
  return { multiplier: Math.round((weighted / labelled) * 100) / 100, known: true };
}

export interface SearchDemand {
  monthlySearches: number;
  keywordsWithVolume: number;
  reachableClicksPerDay: number;
  ceilingBudgetMicros: number;
}

/**
 * What this keyword set's search volume can actually deliver per day.
 *
 * Returns null when too few keywords carry a volume to say anything — the
 * recommendation is then left UNCAPPED rather than capped from one row, because a
 * ceiling derived from a single keyword is a fabricated limit.
 */
export function searchDemandCeiling(
  rows: readonly BudgetKeywordRow[],
  typicalCpcMicros: number,
): SearchDemand | null {
  const volumes = rows
    .map((row) => row.avgMonthlySearches)
    .filter((volume): volume is number => typeof volume === "number" && volume > 0);
  if (volumes.length < MIN_KEYWORDS_FOR_DEMAND || !(typicalCpcMicros > 0)) return null;

  const monthlySearches = volumes.reduce((sum, volume) => sum + volume, 0);
  const reachableClicksPerDay =
    (monthlySearches / DAYS_PER_MONTH) *
    ATTAINABLE_IMPRESSION_SHARE *
    (ASSUMED_SEARCH_CTR_PCT / 100);

  return {
    monthlySearches,
    keywordsWithVolume: volumes.length,
    reachableClicksPerDay,
    ceilingBudgetMicros: Math.round(reachableClicksPerDay * typicalCpcMicros),
  };
}

/**
 * Which conversion rate to plan on, and where it came from.
 *
 * MEASURED beats the merchant's own figure, which beats the planning assumption.
 * A measured rate is what this account has actually done; a stored one is what
 * the merchant believes; the fallback is neither, and it says so wherever it is
 * printed.
 */
export function resolveConversionRate(settings: BudgetSettings): {
  pct: number;
  source: ConversionRateSource;
} {
  const measured = settings.history?.measuredConversionRatePct;
  if (typeof measured === "number" && measured > 0) {
    return { pct: measured, source: "measured" };
  }
  if (typeof settings.conversionRatePct === "number" && settings.conversionRatePct > 0) {
    return { pct: settings.conversionRatePct, source: "user" };
  }
  return { pct: DEFAULT_CONVERSION_RATE_PCT, source: "planning" };
}

function ratePhrase(pct: number, source: ConversionRateSource): string {
  switch (source) {
    case "measured":
      return `your measured ${formatPercent(pct)} conversion rate`;
    case "user":
      return `your ${formatPercent(pct)} conversion rate`;
    case "planning":
      return `an assumed ${formatPercent(pct)} conversion rate (set yours in campaign settings)`;
  }
}

function hasHistory(settings: BudgetSettings): boolean {
  const conversions = settings.history?.conversions;
  return typeof conversions === "number" && conversions > 0;
}

/**
 * The daily budget this AOV and ROAS target need, at the account's pace.
 *
 * Its own function because the recommendation does NOT depend on the current
 * budget, while `evaluateBudgetCheck` refuses to return anything without one — so
 * a merchant with an empty budget field, the exact person who needs the number
 * most, could not otherwise be offered it. One implementation, so the figure
 * behind an "apply this" button and the figure quoted in the sentence cannot
 * diverge. Null on inputs that cannot produce a real number, never a placeholder.
 */
export function recommendedDailyBudgetMicros(
  aovMicros: number | null | undefined,
  targetRoas: number | null | undefined,
  hasConversionHistory: boolean,
): number | null {
  const roas = targetRoas ?? DEFAULT_TARGET_ROAS;
  if (!(typeof aovMicros === "number" && aovMicros > 0) || !(roas > 0)) return null;
  // CEILED TO A WHOLE CURRENCY UNIT, where the reference ceils because it works
  // in major units. Rounding to the micro instead gives 1,666.67 where the
  // reference says 1,667 — and this figure is what an Apply button writes.
  return ceilToUnitMicros((aovMicros / roas) * conversionsPerDayTarget(hasConversionHistory));
}

// ── the ROAS path: sales and website traffic ────────────────────────────────

/**
 * The verdict for a revenue objective, or null when there is nothing to judge.
 *
 * Null in three distinct situations, all honest: the settings are incomplete, no
 * keyword has been classified yet, or too few carry a bid to average. The caller
 * CLEARS any stored message rather than substituting one — a stale verdict beside
 * a changed keyword set is worse than no verdict.
 */
export function evaluateRoasBudget(
  settings: BudgetSettings,
  rows: readonly BudgetKeywordRow[],
): BudgetVerdict | null {
  const budget = settings.budgetDailyMicros ?? 0;
  const roas = settings.targetRoas ?? DEFAULT_TARGET_ROAS;
  const aov = settings.aovMicros ?? 0;
  const currency = settings.currencyCode;

  if (!(budget > 0) || !(roas > 0) || !(aov > 0)) return null;

  const { pct, source } = resolveConversionRate(settings);
  if (!(pct > 0)) return null;

  const measured = typicalCpc(rows);
  const minKeywords = settings.minKeywordsToJudge ?? MIN_KEYWORDS_TO_JUDGE;
  if (!(measured.typicalCpcMicros > 0) || measured.keywordsMeasured < minKeywords) {
    return null;
  }

  const history = hasHistory(settings);
  const perDayTarget = conversionsPerDayTarget(history);
  const cvr = pct / 100;
  const recommended = recommendedDailyBudgetMicros(aov, roas, history)!;
  // FLOORED TO A WHOLE UNIT, matching the reference, which floors in major units.
  const maxAffordableCpc = floorToUnitMicros((aov * cvr) / roas);
  const estimatedRoas = (cvr * aov) / measured.typicalCpcMicros;

  const recommendsHigherBudget = budget < recommended;
  const recommendsLowerBudget = budget >= recommended * BUDGET_OVERSHOOT_RATIO;

  // The cap decides only whether LOWERING it is still advice worth giving. A
  // campaign whose cap already sits inside the affordable ceiling is being dragged
  // over target by expensive keywords, not by its cap — and telling it to "lower
  // the cap to 10" when the cap is 8 would be advice to RAISE it.
  const cap = settings.bidCapMicros;
  const capAlreadyLowEnough =
    typeof cap === "number" && cap > 0 && cap <= maxAffordableCpc;

  // The pace is a judgement about this account, so it is stated rather than
  // applied silently.
  const pacingNote = history
    ? ""
    : " — a starter pace, since this account has no proven conversion history yet";

  const basis =
    ` Measured across ${measured.keywordsMeasured} ` +
    `${measured.keywordsMeasured === 1 ? "keyword" : "keywords"} that carry a bid.` +
    (measured.skew >= CPC_SKEW_WORTH_REPORTING
      ? ` The mean bid is ${formatCpcMicros(measured.meanCpcMicros, currency)}, pulled up by a ` +
        "few expensive terms — the median above is used instead so they cannot size the campaign."
      : "");

  const overshootNote = recommendsLowerBudget
    ? ` Your daily budget of ${formatMicros(budget, currency)} is about ` +
      `${formatMultiple(budget / recommended)} the ${formatMicros(recommended, currency)} this ` +
      `pace needs${history ? "" : ", and this account has no conversion history yet to justify spending ahead of it"}. ` +
      `Lower it to ${formatMicros(recommended, currency)} to start, or keep it if you are ` +
      "deliberately buying volume."
    : "";

  if (estimatedRoas < roas * ROAS_SHORTFALL_RATIO) {
    const budgetNote = recommendsHigherBudget
      ? ` Also raise the daily budget to at least ${formatMicros(recommended, currency)} for about ` +
        `${perDayTarget} conversion${perDayTarget === 1 ? "" : "s"} a day${pacingNote}.`
      : "";
    const capAdvice = capAlreadyLowEnough
      ? `Your bid cap (${formatCpcMicros(cap as number, currency)}) is already inside that ceiling, ` +
        "so the average is being pulled up by expensive keywords — keep only your critical and " +
        "high priority terms."
      : `Lower your bid cap to ${formatCpcMicros(maxAffordableCpc, currency)}, or keep only your ` +
        "critical and high priority keywords.";

    return {
      severity: "warning",
      message:
        `Your typical keyword CPC (${formatCpcMicros(measured.typicalCpcMicros, currency)}) is too ` +
        `high to hit ${roas}× return at ${ratePhrase(pct, source)}. The most you can afford per ` +
        `click is ${formatCpcMicros(maxAffordableCpc, currency)} (order value ` +
        `${formatMicros(aov, currency)} × ${formatPercent(pct)} ÷ ${roas}). ` +
        `${capAdvice}${budgetNote}${overshootNote}${basis}`,
      recommendedBudgetMicros: recommended,
      perDayTarget,
      hasConversionHistory: history,
      maxAffordableCpcMicros: maxAffordableCpc,
      recommendsHigherBudget,
      recommendsLowerBudget,
      recommendsLowerBidCap: !capAlreadyLowEnough,
      estimatedRoas,
      typicalCpcMicros: measured.typicalCpcMicros,
      keywordsMeasured: measured.keywordsMeasured,
      conversionRatePct: pct,
      conversionRateSource: source,
    };
  }

  const budgetNote = recommendsHigherBudget
    ? ` Consider raising the daily budget to ${formatMicros(recommended, currency)} for about ` +
      `${perDayTarget} conversion${perDayTarget === 1 ? "" : "s"} a day${pacingNote}.`
    : "";

  return {
    // "ok" is about the CPC being affordable for the target. An over-funded budget
    // is a different axis and is still something to act on, so the overall verdict
    // is the WORSE of the two rather than a green banner carrying a sentence that
    // asks the merchant to change something.
    severity: recommendsLowerBudget ? "warning" : "ok",
    message:
      `Keyword CPCs look achievable for ${roas}× return at ${ratePhrase(pct, source)} ` +
      `(typical CPC ${formatCpcMicros(measured.typicalCpcMicros, currency)} against ` +
      `${formatCpcMicros(maxAffordableCpc, currency)} affordable). Focus on your critical and high ` +
      `priority keywords first and review after 14 days.${budgetNote}${overshootNote}${basis}`,
    recommendedBudgetMicros: recommended,
    perDayTarget,
    hasConversionHistory: history,
    maxAffordableCpcMicros: maxAffordableCpc,
    recommendsHigherBudget,
    recommendsLowerBudget,
    // CPCs are within reach — lowering the cap is not what this verdict is asking.
    recommendsLowerBidCap: false,
    estimatedRoas,
    typicalCpcMicros: measured.typicalCpcMicros,
    keywordsMeasured: measured.keywordsMeasured,
    conversionRatePct: pct,
    conversionRateSource: source,
  };
}

// ── the CPL path: leads ──────────────────────────────────────────────────────

export interface LeadPlan {
  /** What this keyword set is likely to charge per lead, in micros. */
  expectedCplMicros: number;
  expectedCplSource: "measured" | "modelled";
  /** What the business has agreed to pay, in micros. Null when none is defensible. */
  targetCplMicros: number | null;
  typicalCpcMicros: number;
  conversionRatePct: number;
  conversionRateSource: ConversionRateSource;
  intentAdjusted: boolean;
  leadsPerDayTarget: number;
  expectedClicksPerDay: number;
  recommendedBudgetMicros: number;
  maxAffordableCpcMicros: number | null;
  /** Expected CPL is far above the target: the keyword set, not the budget. */
  cplOverrun: boolean;
  /** The learning floor set the recommendation rather than the lead pace. */
  learningFloorApplied: boolean;
  /** No target at all — a controlled start that commits to no cost per lead. */
  pacedForDiscovery: boolean;
  /** The floor this set WOULD have needed, when the overrun declined it. */
  declinedLearningFloorMicros: number | null;
  demand: SearchDemand | null;
  /** Demand cannot fund even a learning click stream at any budget. */
  demandLimited: boolean;
  /** Demand, not the target, set the number. Not a problem — an upper bound. */
  demandCapped: boolean;
  keywordsMeasured: number;
  cpcSkew: number;
  meanCpcMicros: number;
}

/**
 * The lead-gen plan, or null when there is nothing to plan from.
 *
 * A TARGET IS NOT REQUIRED. Expected CPL, search demand and a controlled starting
 * budget are all computable without one, and an account with no conversion
 * history and no recorded lead value genuinely has no defensible target —
 * refusing to say anything there would leave the merchant with a finished keyword
 * analysis and a blank panel.
 */
export function planLeadBudget(
  settings: BudgetSettings,
  rows: readonly BudgetKeywordRow[],
): LeadPlan | null {
  const measured = typicalCpc(rows);
  const minKeywords = settings.minKeywordsToJudge ?? MIN_KEYWORDS_TO_JUDGE;
  if (!(measured.typicalCpcMicros > 0) || measured.keywordsMeasured < minKeywords) {
    return null;
  }

  const target =
    typeof settings.targetCplMicros === "number" && settings.targetCplMicros > 0
      ? settings.targetCplMicros
      : null;

  const base = resolveConversionRate(settings);
  const intent = intentAdjustment(rows);
  // A measured rate is a measurement of this account; the intent mix is a
  // heuristic about the keyword set. Multiplying the first by the second would
  // hand back a guess wearing a measurement's clothes.
  const multiplier = base.source === "measured" ? 1 : intent.multiplier;
  const conversionRatePct = Math.round(base.pct * multiplier * 1000) / 1000;
  const cvr = conversionRatePct / 100;

  const measuredCpl = settings.history?.measuredCplMicros;
  const expectedCplSource: "measured" | "modelled" =
    typeof measuredCpl === "number" && measuredCpl > 0 ? "measured" : "modelled";
  const expectedCplMicros = Math.round(
    expectedCplSource === "measured"
      ? (measuredCpl as number)
      : measured.typicalCpcMicros / cvr,
  );

  const conversions = settings.history?.conversions ?? 0;
  const pace = leadsPerDayTarget(conversions);
  const cplOverrun = target !== null && expectedCplMicros > target * LEAD_CPL_OVERRUN_RATIO;

  // THE BUDGET IS SIZED ON THE TARGET CPL, NEVER ON THE EXPECTED ONE.
  //
  // This is the whole distinction. Expected CPL is what the auction charges;
  // target CPL is what the business has agreed to pay. Funding `expected × pace`
  // commits the advertiser to a price they never accepted — on the reference's
  // live pipeline, whose 3,051 median click modelled a 128,179 lead, that came out
  // at 111,290 a day for a campaign nobody had said yes to.
  //
  // So the lead component is `target × pace` in every case, and when the expected
  // CPL is above the target the answer is NOT more money: it is that this keyword
  // set may not be runnable at this target, reported as `cplOverrun`.
  const budgetForLeads = target !== null ? target * pace : 0;
  const budgetForLearning = measured.typicalCpcMicros * MIN_CLICKS_PER_DAY_FOR_LEARNING;

  // THE LEARNING FLOOR DOES NOT APPLY TO AN UNVIABLE KEYWORD SET. The floor exists
  // so a budget is never too small to buy a usable click stream — but when the
  // expected CPL is already far above the target, a bigger budget cannot fix that.
  // Live, a 3,051 median click against a 4,000 target lead made the floor 30,510 a
  // day: more than seven target-leads' worth of spend to confirm something the
  // model had already said.
  const floorApplies = !cplOverrun;
  const uncapped = floorApplies
    ? Math.max(budgetForLeads, budgetForLearning)
    : budgetForLeads;
  const learningFloorApplied =
    floorApplies && target !== null && budgetForLearning > budgetForLeads;

  const demand = searchDemandCeiling(rows, measured.typicalCpcMicros);
  // Spending past the available demand cannot buy traffic that is not being
  // searched for, so the ceiling wins when it is lower.
  const capped =
    demand !== null && demand.ceilingBudgetMicros < uncapped
      ? demand.ceilingBudgetMicros
      : uncapped;

  // Ceiled to a whole unit and floored at one unit — the reference does both in
  // major units (`Math.max(1, Math.ceil(capped))`).
  const recommendedBudgetMicros = Math.max(1_000_000, ceilToUnitMicros(capped));
  const expectedClicksPerDay =
    measured.typicalCpcMicros > 0 ? recommendedBudgetMicros / measured.typicalCpcMicros : 0;

  return {
    expectedCplMicros,
    expectedCplSource,
    targetCplMicros: target,
    typicalCpcMicros: measured.typicalCpcMicros,
    conversionRatePct,
    conversionRateSource: base.source,
    intentAdjusted: intent.known && multiplier !== 1,
    leadsPerDayTarget: pace,
    expectedClicksPerDay,
    recommendedBudgetMicros,
    maxAffordableCpcMicros: target !== null ? floorToUnitMicros(target * cvr) : null,
    cplOverrun,
    learningFloorApplied,
    pacedForDiscovery: target === null,
    declinedLearningFloorMicros: cplOverrun ? Math.round(budgetForLearning) : null,
    demand,
    demandLimited:
      demand !== null && demand.reachableClicksPerDay < MIN_CLICKS_PER_DAY_FOR_LEARNING,
    demandCapped: demand !== null && demand.ceilingBudgetMicros < uncapped,
    keywordsMeasured: measured.keywordsMeasured,
    cpcSkew: measured.skew,
    meanCpcMicros: measured.meanCpcMicros,
  };
}

/** Renders the lead plan as the verdict a merchant reads. */
export function evaluateLeadBudget(
  settings: BudgetSettings,
  rows: readonly BudgetKeywordRow[],
): BudgetVerdict | null {
  // THE MERCHANT'S OWN TARGET ALWAYS WINS. A recommendation is computed only
  // when they have not set one — and it may legitimately conclude that no
  // defensible target exists, in which case nothing is invented to fill it and
  // the plan paces for discovery instead.
  const userTarget =
    typeof settings.targetCplMicros === "number" && settings.targetCplMicros > 0
      ? settings.targetCplMicros
      : null;
  const recommendation =
    userTarget === null
      ? recommendTargetCpl({
          history: settings.history,
          // For a LEADS objective this field is the Value per Lead — what a lead
          // is worth to the business — not an average order value. The UI labels
          // it that way for this objective; here it is the lead value and it is
          // never read as AOV.
          storedLeadValueMicros: settings.aovMicros,
          currencyCode: settings.currencyCode,
        })
      : null;

  const plan = planLeadBudget(
    { ...settings, targetCplMicros: userTarget ?? recommendation?.valueMicros ?? null },
    rows,
  );
  if (!plan) return null;
  const targetCplSource: TargetCplSource =
    userTarget !== null ? "user" : (recommendation?.source ?? "planning");

  const currency = settings.currencyCode;
  const budget = settings.budgetDailyMicros ?? 0;
  const recommended = plan.recommendedBudgetMicros;
  const recommendsHigherBudget = budget < recommended;
  const recommendsLowerBudget = budget > 0 && budget >= recommended * BUDGET_OVERSHOOT_RATIO;

  const rate = ratePhrase(plan.conversionRatePct, plan.conversionRateSource);
  const intentNote = plan.intentAdjusted
    ? ", adjusted for this keyword set's funnel mix"
    : "";

  // LINE 1 — expected CPL: what the keywords charge. Always first, and always
  // labelled as the keyword set's COST rather than the business's TARGET.
  // Conflating those two is the defect this whole path was rebuilt around.
  const expectedLine =
    plan.expectedCplSource === "measured"
      ? `Expected cost per lead: ${formatMicros(plan.expectedCplMicros, currency)} — what your ` +
        "leads have actually been costing."
      : `Expected cost per lead: ${formatMicros(plan.expectedCplMicros, currency)} — what this ` +
        `keyword set is likely to charge, at a ${formatCpcMicros(plan.typicalCpcMicros, currency)} ` +
        `median click and ${rate}${intentNote}.`;

  // LINE 2 — target CPL: what the business will pay, and where it came from.
  //
  // A RECOMMENDED target is labelled as one, with its basis, so a merchant can
  // see it rests on their measured performance or their own lead economics
  // rather than on what the keywords happen to cost.
  const targetLine = (() => {
    if (plan.targetCplMicros === null) {
      return (
        " Recommended target cost per lead: not enough data to recommend one. " +
        (recommendation?.basis ?? "")
      );
    }
    if (targetCplSource === "user") {
      return ` Your target cost per lead: ${formatMicros(plan.targetCplMicros, currency)}.`;
    }
    const label =
      targetCplSource === "historical"
        ? "based on your historical performance"
        : "based on your business economics";
    return (
      ` Recommended target cost per lead: ${formatMicros(plan.targetCplMicros, currency)} — ` +
      `${label}. ${recommendation?.basis ?? ""}`
    );
  })();

  // The viability verdict, only when there is a target to judge against.
  const viabilityLine = (() => {
    if (plan.targetCplMicros === null) return "";
    const affordable = formatCpcMicros(plan.maxAffordableCpcMicros ?? 0, currency);
    if (plan.cplOverrun) {
      const floorClause =
        plan.declinedLearningFloorMicros !== null
          ? ` Even a minimum ${MIN_CLICKS_PER_DAY_FOR_LEARNING}-clicks-a-day test would cost ` +
            `${formatMicros(plan.declinedLearningFloorMicros, currency)} a day at these bids, about ` +
            `${formatMultiple(plan.declinedLearningFloorMicros / plan.targetCplMicros)} your target ` +
            "— which is the clearest sign the problem is the keyword set, not the budget."
          : "";
      return (
        ` These keywords may not be viable at that target: ` +
        `${formatMicros(plan.expectedCplMicros, currency)} is about ` +
        `${formatMultiple(plan.expectedCplMicros / plan.targetCplMicros)} it, and hitting it needs a ` +
        `click at or under ${affordable} rather than the ` +
        `${formatCpcMicros(plan.typicalCpcMicros, currency)} these terms bid. Trim to cheaper, ` +
        "higher-intent keywords, lift the landing page's conversion rate, or raise the target — " +
        `more budget will not close that gap.${floorClause}`
      );
    }
    return ` That is inside the target — a click up to ${affordable} still clears it.`;
  })();

  // LINE 3 — the budget.
  const budgetLine = plan.pacedForDiscovery
    ? ` Recommended daily budget: ${formatMicros(recommended, currency)} — a controlled start of ` +
      `about ${formatCount(Math.round(plan.expectedClicksPerDay))} clicks a day, enough to find out ` +
      "what a lead really costs without committing to a price for one. Set a target and we will " +
      "size for a real lead pace."
    : ` Recommended daily budget: ${formatMicros(recommended, currency)} — ${plan.leadsPerDayTarget} ` +
      `lead${plan.leadsPerDayTarget === 1 ? "" : "s"} a day at your target, buying about ` +
      `${formatCount(Math.round(plan.expectedClicksPerDay))} clicks a day.`;

  const floorNote = plan.learningFloorApplied
    ? ` That is the ${MIN_CLICKS_PER_DAY_FOR_LEARNING}-clicks-a-day floor rather than the lead ` +
      "pace: a smaller budget buys too little traffic for the campaign — or for you — to learn " +
      "anything from it."
    : "";

  // Two different findings, and only the first is a problem: "demand cannot fund a
  // usable click stream at any budget" against "demand, not the target, set the
  // number". Demand is an upper bound; it is never a reason to spend more.
  const demandNote = plan.demandLimited
    ? ` Search demand is the limit here, not the budget: these keywords are searched about ` +
      `${formatCount(Math.round(plan.demand!.monthlySearches))} times a month, roughly ` +
      `${formatCount(Math.round(plan.demand!.reachableClicksPerDay))} reachable clicks a day — fewer ` +
      `than the ${MIN_CLICKS_PER_DAY_FOR_LEARNING} a day this campaign needs. Spending more cannot ` +
      "buy traffic that is not there; add keywords instead."
    : plan.demandCapped
      ? ` Capped by search demand: these keywords are searched about ` +
        `${formatCount(Math.round(plan.demand!.monthlySearches))} times a month, roughly ` +
        `${formatCount(Math.round(plan.demand!.reachableClicksPerDay))} reachable clicks a day, so a ` +
        "larger budget would have nothing left to spend on."
      : "";

  const overshootNote = recommendsLowerBudget
    ? ` Your daily budget of ${formatMicros(budget, currency)} is about ` +
      `${formatMultiple(budget / recommended)} that. Lower it to ` +
      `${formatMicros(recommended, currency)} to start, or keep it if you are deliberately buying ` +
      "volume."
    : "";

  const skewNote =
    plan.cpcSkew >= CPC_SKEW_WORTH_REPORTING
      ? ` The mean bid is ${formatCpcMicros(plan.meanCpcMicros, currency)}, pulled up by a few ` +
        "expensive terms — the median above is used instead so they cannot size the campaign."
      : "";
  const demandBasis = plan.demand
    ? ` Demand read from ${plan.demand.keywordsWithVolume} of them.`
    : "";
  const basis =
    ` Median click across ${plan.keywordsMeasured} approved ` +
    `keyword${plan.keywordsMeasured === 1 ? "" : "s"}.${demandBasis}${skewNote}`;

  // An unviable keyword set and a demand shortfall are both things to act on. A
  // controlled discovery start is NOT — it is the correct opening move, so it is
  // reported without a warning.
  const severity: BudgetSeverity =
    plan.cplOverrun || plan.demandLimited || recommendsLowerBudget ? "warning" : "ok";

  return {
    severity,
    message: `${expectedLine}${targetLine}${viabilityLine}${budgetLine}${floorNote}${demandNote}${overshootNote}${basis}`,
    recommendedBudgetMicros: recommended,
    perDayTarget: plan.leadsPerDayTarget,
    hasConversionHistory: hasHistory(settings),
    maxAffordableCpcMicros: plan.maxAffordableCpcMicros,
    recommendsHigherBudget,
    recommendsLowerBudget,
    // This project never sends a bid cap on a lead campaign, so lowering one is
    // not advice it is in a position to give.
    recommendsLowerBidCap: false,
    estimatedRoas: null,
    typicalCpcMicros: plan.typicalCpcMicros,
    keywordsMeasured: plan.keywordsMeasured,
    conversionRatePct: plan.conversionRatePct,
    conversionRateSource: plan.conversionRateSource,
    lead: plan,
  };
}

/** The objective picks the formula. One entry point, so a caller cannot pick wrong. */
export function evaluateBudgetCheck(
  settings: BudgetSettings,
  rows: readonly BudgetKeywordRow[],
): BudgetVerdict | null {
  return settings.objective === "leads"
    ? evaluateLeadBudget(settings, rows)
    : evaluateRoasBudget(settings, rows);
}

/**
 * What is still missing before a verdict can be produced.
 *
 * Exists so the keywords screen can NAME the missing input instead of rendering
 * nothing. Silence beside a full keyword table reads as approval, which is the
 * failure this whole module exists to avoid — so when `evaluateBudgetCheck`
 * returns null, this says why in the merchant's own terms.
 */
export function budgetCheckBlockers(
  settings: BudgetSettings,
  rows: readonly BudgetKeywordRow[],
): string[] {
  const blockers: string[] = [];

  if (!(settings.budgetDailyMicros ?? 0)) {
    blockers.push("Set a daily budget.");
  }

  if (settings.objective === "leads") {
    if (!(settings.targetCplMicros ?? 0) && !settings.history?.conversions) {
      blockers.push(
        "Set a target cost per lead, or run the campaign long enough to record some " +
          "conversions — until then there is no price to judge these keywords against.",
      );
    }
  } else if (!(settings.aovMicros ?? 0)) {
    blockers.push(
      "Set an average order value. Without it there is nothing to compare a click's " +
        "cost against, and any verdict would just be your own numbers multiplied together.",
    );
  }

  const measured = typicalCpc(rows);
  const minKeywords = settings.minKeywordsToJudge ?? MIN_KEYWORDS_TO_JUDGE;
  if (measured.keywordsMeasured < minKeywords) {
    blockers.push(
      `Only ${measured.keywordsMeasured} of your keywords carry a bid estimate, and a budget ` +
        `verdict needs at least ${minKeywords}. One keyword is an anecdote — it would set the ` +
        "average on its own.",
    );
  }

  return blockers;
}
