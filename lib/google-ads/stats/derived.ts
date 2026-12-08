import { formatCount, formatCpcMicros, formatMicros, formatPercent } from "../../domain/money";

// ─────────────────────────────────────────────────────────────────────────────
// DERIVED METRICS — "a number, or the reason there isn't one". **PURE.**
//
// ── THE ONE CONTRACT THIS FILE EXISTS TO ENFORCE: UNSET IS NEVER ZERO ──
//
// Every rate here is a division, and every division has a denominator that can
// legitimately be zero or missing. The tempting shape is `clicks / impressions
// || 0`, and it is wrong in a way that is invisible:
//
//   • a campaign with no impressions has NO click-through rate. It does not have
//     a click-through rate of 0%. Rendering 0% tells a merchant their ad is being
//     shown and ignored, when in fact it has not been shown.
//   • a `NaN` that escapes renders as "NaN" and POISONS EVERY SUM IT ENTERS, so
//     one missing counter silently zeroes a whole dashboard column.
//   • a day we could not read has no row at all, which is different again from a
//     day Google reported as zero — and only the second is a fact about the
//     campaign.
//
// So every derived value is `{ value: number | null, reason?: string }`, the
// reason is present exactly when the value is null, and a caller that wants to
// render something has to decide what to render for "not available" rather than
// being handed a zero that looks like data.
//
// This is the same rule the budget check holds ("a failed read is not a
// finding") and the same rule `CampaignReport` holds ("absence is not zero"),
// applied at the arithmetic.
// ─────────────────────────────────────────────────────────────────────────────

/** A derived number, or the reason there isn't one. Never both. */
export interface Derived {
  value: number | null;
  /** Present exactly when `value` is null. */
  reason?: string;
}

/**
 * Wraps a computed number.
 *
 * Non-finite input becomes an unavailability rather than propagating: a `NaN`
 * always means an upstream counter was missing, which is a REASON, not a value.
 */
export function available(value: number): Derived {
  if (!Number.isFinite(value)) {
    return { value: null, reason: "the calculation did not produce a finite number" };
  }
  return { value };
}

export function unavailable(reason: string): Derived {
  return { value: null, reason };
}

/**
 * A ratio, or the reason there is none.
 *
 * `denominatorLabel` is what makes the reason readable — "no impressions were
 * recorded" rather than "division by zero", which is a fact about our code and
 * not about the campaign.
 */
export function ratio(
  numerator: number | null | undefined,
  denominator: number | null | undefined,
  denominatorLabel: string,
): Derived {
  if (typeof numerator !== "number" || !Number.isFinite(numerator)) {
    return unavailable("the figure it is calculated from was not recorded");
  }
  if (typeof denominator !== "number" || !Number.isFinite(denominator)) {
    return unavailable(`${denominatorLabel} were not recorded`);
  }
  if (denominator === 0) {
    return unavailable(`there were no ${denominatorLabel}`);
  }
  return available(numerator / denominator);
}

/** The counters a report row carries. Every one optional — absence is not zero. */
export interface RawMetrics {
  impressions?: number | null;
  clicks?: number | null;
  costMicros?: number | null;
  conversions?: number | null;
  conversionValueMicros?: number | null;
}

export interface DerivedMetrics {
  /** Clicks ÷ impressions. */
  ctr: Derived;
  /** Cost ÷ clicks, in micros. */
  averageCpcMicros: Derived;
  /** Conversions ÷ clicks. */
  conversionRate: Derived;
  /** Cost ÷ conversions, in micros — cost per acquisition, or per lead. */
  costPerConversionMicros: Derived;
  /** Conversion value ÷ cost. Meaningless without a value; says so. */
  roas: Derived;
  /** Cost ÷ impressions × 1000, in micros. */
  cpmMicros: Derived;
}

/**
 * Derives every rate from one set of counters.
 *
 * NOTHING IS ROUNDED HERE. Rounding is a presentation decision and doing it in
 * the arithmetic makes a total-of-rounded-parts disagree with a rounded total —
 * which a merchant WILL notice, because the column does not add up.
 */
export function deriveMetrics(raw: RawMetrics): DerivedMetrics {
  return {
    ctr: ratio(raw.clicks, raw.impressions, "impressions"),
    averageCpcMicros: ratio(raw.costMicros, raw.clicks, "clicks"),
    conversionRate: ratio(raw.conversions, raw.clicks, "clicks"),
    costPerConversionMicros: ratio(raw.costMicros, raw.conversions, "conversions"),
    // ROAS is the one derived figure that can be unavailable for a reason other
    // than a zero denominator: an account with no conversion VALUE configured
    // records conversions and no revenue, so cost is real and the return is
    // genuinely unknown rather than zero.
    roas:
      typeof raw.conversionValueMicros !== "number"
        ? unavailable(
            "this account does not record a value for its conversions, so there is no return " +
              "to divide by the spend",
          )
        : ratio(raw.conversionValueMicros, raw.costMicros, "spend"),
    cpmMicros:
      typeof raw.costMicros === "number" && typeof raw.impressions === "number"
        ? ratio(raw.costMicros * 1000, raw.impressions, "impressions")
        : unavailable("spend or impressions were not recorded"),
  };
}

/**
 * Sums a set of daily rows into one window total.
 *
 * A COUNTER IS SUMMED ONLY OVER THE DAYS THAT CARRY IT, and the total is `null`
 * when NO day did. That is not the same as zero: a window in which nothing was
 * ever read has no spend figure, while a window Google reported as zero spend
 * has a spend of zero. `daysWithData` is returned so a caller can say which.
 *
 * RATES ARE NEVER AVERAGED. A window's click-through rate is total clicks over
 * total impressions, not the mean of the daily rates — the mean weights a day
 * with three impressions the same as a day with thirty thousand, and on a
 * campaign that ramps up it is wrong by a wide margin.
 */
export function sumMetrics(rows: readonly RawMetrics[]): RawMetrics & {
  daysWithData: number;
} {
  const total: RawMetrics = {};
  let daysWithData = 0;

  const add = (key: keyof RawMetrics, value: number | null | undefined) => {
    if (typeof value !== "number" || !Number.isFinite(value)) return;
    total[key] = (total[key] ?? 0) + value;
  };

  for (const row of rows) {
    const any =
      typeof row.impressions === "number" ||
      typeof row.clicks === "number" ||
      typeof row.costMicros === "number" ||
      typeof row.conversions === "number" ||
      typeof row.conversionValueMicros === "number";
    if (any) daysWithData += 1;

    add("impressions", row.impressions);
    add("clicks", row.clicks);
    add("costMicros", row.costMicros);
    add("conversions", row.conversions);
    add("conversionValueMicros", row.conversionValueMicros);
  }

  return { ...total, daysWithData };
}

/**
 * A period-on-period change, or the reason there isn't one.
 *
 * `null` when either side is missing OR when the previous period was zero. That
 * last one is deliberate: "clicks went from 0 to 40" is a real and useful fact,
 * but expressing it as a PERCENTAGE is not — it is infinite, and rendering
 * "+∞%" or "+4000%" (from a fabricated 1) is worse than saying the previous
 * period had none.
 */
export function change(current: number | null | undefined, previous: number | null | undefined): Derived {
  if (typeof current !== "number" || !Number.isFinite(current)) {
    return unavailable("this period was not recorded");
  }
  if (typeof previous !== "number" || !Number.isFinite(previous)) {
    return unavailable("the previous period was not recorded");
  }
  if (previous === 0) {
    return unavailable("there was nothing in the previous period to compare against");
  }
  return available((current - previous) / previous);
}

// ─────────────────────────────────────────────────────────────────────────────
// RENDERING
//
// In this module rather than in a component because the "or the reason there
// isn't one" contract has to survive to the screen. A component that reaches for
// `?? 0` at render undoes every guarantee above, and it will, unless there is an
// obvious right thing to call instead.
// ─────────────────────────────────────────────────────────────────────────────

/** A dash and the reason, or the formatted value. Never a zero standing in. */
export function renderDerived(
  derived: Derived,
  format: (value: number) => string,
): { text: string; title: string | null } {
  if (derived.value === null) {
    // AN EM DASH, NOT "0" AND NOT "N/A". A dash reads as "nothing here"; "0"
    // reads as a measurement, and that is exactly the confusion this file
    // exists to prevent. The reason goes in the tooltip so it is available
    // without cluttering a table.
    return { text: "—", title: derived.reason ?? null };
  }
  return { text: format(derived.value), title: null };
}

export function renderPercent(derived: Derived): { text: string; title: string | null } {
  return renderDerived(derived, (value) => formatPercent(value * 100));
}

export function renderMoney(
  derived: Derived,
  currencyCode: string | null,
): { text: string; title: string | null } {
  return renderDerived(derived, (value) => formatCpcMicros(value, currencyCode));
}

export function renderMultiple(derived: Derived): { text: string; title: string | null } {
  return renderDerived(derived, (value) => `${value.toFixed(2)}×`);
}

/** A raw counter, or a dash. Same contract, applied to the counters themselves. */
export function renderCounter(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? formatCount(value) : "—";
}

export function renderSpend(
  micros: number | null | undefined,
  currencyCode: string | null,
): string {
  return typeof micros === "number" && Number.isFinite(micros)
    ? formatMicros(micros, currencyCode)
    : "—";
}
