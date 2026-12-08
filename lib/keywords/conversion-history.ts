import type { ConversionHistory } from "./budget-check";

// ─────────────────────────────────────────────────────────────────────────────
// HAS THIS WORKSPACE EVER PROVEN IT CONVERTS? **PURE — no I/O.**
//
// The budget check declares a `history` input and, until now, NOTHING SUPPLIED
// IT. Every recommendation this app has ever made was paced for an unproven
// account, and a workspace with months of recorded conversions was told the same
// number as one that launched yesterday. The measured conversion rate and the
// measured cost per lead — both of which the check prefers over its planning
// assumptions when present — were never reachable at all.
//
// ── LOCAL EVIDENCE ONLY, AND THAT IS DELIBERATE ──
//
// This reads `campaign_reports` rows THIS APP ALREADY WROTE rather than asking
// Google. A live read would be a stronger signal and it is exactly what the
// reference decided against, for a reason worth repeating: the recommendation is
// rendered on a page load, a Google Ads API call on render is a call per view,
// and a throttled Ads account mid-launch costs far more than a slightly
// conservative budget. The same rule the stats layer follows.
//
// So: the numbers are REAL — they are what the platform reported and this app
// stored — but they are as fresh as the last stats sync, not as fresh as this
// second. Nothing here pretends otherwise.
//
// GOOGLE ONLY. Meta campaigns write to the same collection and their conversions
// are real, but this sizes a Google budget and mixing the platforms would make
// the number unexplainable. The caller passes Google campaigns' rows.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Lifetime conversions before a workspace is paced as established.
 *
 * One conversion is an anecdote — it can be someone testing their own checkout.
 * Ten is where "this funnel converts" stops being a hypothesis, and it is still
 * low enough that a genuinely working store clears it inside its first campaign.
 */
export const CONVERSIONS_FOR_ESTABLISHED = 10;

/**
 * Clicks below which a measured conversion RATE is not worth believing.
 *
 * 100, matching the reference. This project shipped 200 on its own reasoning,
 * and that is a real parity difference rather than a stylistic one: an account
 * with 150 clicks and recorded conversions gets its OWN measured rate in the
 * reference and the 2% planning assumption here, which changes the expected CPL,
 * the affordable CPC and the recommended budget.
 */
export const MIN_CLICKS_FOR_MEASURED_RATE = 100;

/** Conversions below which a measured COST PER LEAD is not worth believing. */
export const MIN_CONVERSIONS_FOR_MEASURED_CPL = 5;

export interface ReportRow {
  clicks?: number | null;
  costMicros?: number | null;
  conversions?: number | null;
  /** Conversion value, in micros. What a lead was WORTH, not what it cost. */
  conversionValueMicros?: number | null;
}

export interface AccountHistory extends ConversionHistory {
  /** Paces the recommendation: one conversion a day, or three. */
  hasConversionHistory: boolean;
  /** Clicks the rate was measured over. Reported so the caller can say so. */
  clicks: number;
}

/**
 * Fold a workspace's stored Google reports into the budget check's history input.
 *
 * EVERY FIGURE IS NULL UNTIL IT IS WORTH BELIEVING, and the thresholds are the
 * point of the function. A measured conversion rate from 12 clicks is noise
 * wearing a decimal point, and handing it to the check would let it override a
 * planning assumption with something far less reliable than the assumption. Null
 * means "keep your assumption", which is the honest fallback.
 */
export function summarizeConversionHistory(rows: readonly ReportRow[]): AccountHistory {
  let clicks = 0;
  let conversions = 0;
  let costMicros = 0;
  let conversionValueMicros = 0;

  for (const row of rows) {
    clicks += numberOr0(row.clicks);
    conversions += numberOr0(row.conversions);
    costMicros += numberOr0(row.costMicros);
    conversionValueMicros += numberOr0(row.conversionValueMicros);
  }

  const measuredConversionRatePct =
    clicks >= MIN_CLICKS_FOR_MEASURED_RATE && conversions > 0
      ? (conversions / clicks) * 100
      : null;

  // Cost per conversion, which for a leads campaign is the cost per lead. Needs
  // BOTH enough conversions to be a rate rather than an accident and some spend
  // — a conversion that cost nothing is a tracking artefact, not a lead.
  const measuredCplMicros =
    conversions >= MIN_CONVERSIONS_FOR_MEASURED_CPL && costMicros > 0
      ? Math.round(costMicros / conversions)
      : null;

  // What a lead has been WORTH — the numerator of the Target CPL recommendation
  // for a lead-gen account. Same reliability bar as the measured CPL: a value
  // averaged over one or two conversions is an anecdote, not the worth of a lead.
  const measuredLeadValueMicros =
    conversions >= MIN_CONVERSIONS_FOR_MEASURED_CPL && conversionValueMicros > 0
      ? Math.round(conversionValueMicros / conversions)
      : null;

  return {
    conversions,
    clicks,
    measuredConversionRatePct,
    measuredCplMicros,
    measuredLeadValueMicros,
    hasConversionHistory: conversions >= CONVERSIONS_FOR_ESTABLISHED,
  };
}

/** An account nothing has been recorded for. Named, so callers do not invent one. */
export function emptyConversionHistory(): AccountHistory {
  return {
    conversions: 0,
    clicks: 0,
    measuredConversionRatePct: null,
    measuredCplMicros: null,
    measuredLeadValueMicros: null,
    hasConversionHistory: false,
  };
}

function numberOr0(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}
