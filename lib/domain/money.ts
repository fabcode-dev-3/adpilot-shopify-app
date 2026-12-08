// ─────────────────────────────────────────────────────────────────────────────
// MONEY, IN MICROS, IN THE ACCOUNT'S OWN CURRENCY. **PURE.**
//
// ── WHY MICROS EVERYWHERE ──
//
// Google Ads takes and returns micros (1 unit = 1,000,000), so every figure that
// reaches or comes from the transport is already in them. Converting at any other
// boundary would put a rounding step between what a merchant typed and what their
// account received. Every stored amount in this project is therefore an INTEGER
// number of micros, and this module is the only place that turns one into text.
//
// ── WHY THE CURRENCY IS ALWAYS AN ARGUMENT ──
//
// The reference hardcodes the rupee sign into forty-odd sentences across its
// budget check, its lead-budget planner and its stats formatter — `₹${budget}` —
// because it runs for exactly one business in exactly one country. In a
// multi-tenant product that is not a cosmetic problem: a merchant in Toronto
// reading "₹5,565/day" about their own CAD budget has been shown a number in
// somebody else's money, and the number is not even converted. It is the same
// figure with the wrong symbol on it.
//
// So there is no default currency here and no fallback symbol. The code comes
// from the CONNECTED ACCOUNT (`GoogleAdsConnection.currencyCode`, cached at
// account selection), and a caller that does not have one gets the amount with
// the ISO code spelled out rather than a guessed symbol — truthful, and visibly
// missing a piece rather than quietly wrong.
//
// ── AND WHY THERE IS NO CONVERSION ──
//
// Nothing in this file converts between currencies, and nothing in this project
// does. A conversion needs a rate, a rate needs a source and a timestamp, and a
// budget displayed at yesterday's rate is a number the merchant cannot reconcile
// against their own Google Ads bill. Every figure is shown in the currency it was
// actually denominated in.
// ─────────────────────────────────────────────────────────────────────────────

export const MICROS_PER_UNIT = 1_000_000;

/** Major units → micros, rounded to a whole micro. */
export function toMicros(units: number): number {
  return Math.round(units * MICROS_PER_UNIT);
}

/** Micros → major units, unrounded. For arithmetic, not for display. */
export function fromMicros(micros: number): number {
  return micros / MICROS_PER_UNIT;
}

/**
 * Formats an amount for a merchant to read.
 *
 * `Intl.NumberFormat` with `style: "currency"` places the symbol, the grouping
 * and the decimal places the way the CURRENCY's own conventions require — which
 * is not a detail: an Indian merchant expects `₹1,23,456` (lakh grouping) and the
 * naive `toLocaleString("en-IN")` the reference reaches for gets that right only
 * because its one deployment is Indian.
 *
 * The locale is deliberately `undefined` — the runtime's own — because the
 * grouping convention that matters here belongs to the READER, while the symbol
 * and the decimal count belong to the currency. Passing `en-IN` for every
 * currency, as a single-tenant app can, would show a Canadian merchant their CAD
 * budget in lakhs.
 *
 * A missing or unusable code falls back to a bare number, never to a symbol.
 */
export function formatMicros(
  micros: number,
  currencyCode: string | null | undefined,
  options?: { maximumFractionDigits?: number },
): string {
  const units = fromMicros(micros);
  const code = currencyCode?.trim().toUpperCase();

  if (code && /^[A-Z]{3}$/.test(code)) {
    try {
      return new Intl.NumberFormat(undefined, {
        style: "currency",
        currency: code,
        // Whole units by default. A daily budget of "₹500.00" is noise, and the
        // one place fractions matter — a CPC — asks for them explicitly.
        maximumFractionDigits: options?.maximumFractionDigits ?? 0,
      }).format(units);
    } catch {
      // An ISO-shaped code Intl does not know. Fall through rather than throw:
      // a budget check must not fail because a currency table is out of date.
    }
  }

  const amount = new Intl.NumberFormat(undefined, {
    maximumFractionDigits: options?.maximumFractionDigits ?? 0,
  }).format(units);
  return code ? `${amount} ${code}` : amount;
}

/** A CPC or other per-click figure, where the fractional part carries meaning. */
export function formatCpcMicros(
  micros: number,
  currencyCode: string | null | undefined,
): string {
  return formatMicros(micros, currencyCode, { maximumFractionDigits: 2 });
}

/** A whole number with the reader's own grouping. For counts, not money. */
export function formatCount(value: number): string {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(value);
}

/**
 * A ratio as a multiple, in whole numbers where it is one.
 *
 * "3× the starter pace" is a sentence a merchant can act on; "199% above" is not,
 * and "3.0×" reads as spurious precision. Rounds to a whole multiple only when it
 * is within 5% of one.
 */
export function formatMultiple(ratio: number): string {
  const rounded = Math.round(ratio);
  return Math.abs(ratio - rounded) < 0.05 ? `${rounded}×` : `${ratio.toFixed(1)}×`;
}

/** A percentage, trimmed of a pointless trailing zero. */
export function formatPercent(pct: number): string {
  const rounded = Math.round(pct * 100) / 100;
  return `${rounded}%`;
}

// ── whole-unit rounding, for figures a merchant types back in ───────────────
//
// A recommended budget and an affordable CPC are numbers a person enters into a
// form, so they are whole currency units — the reference computes both in major
// units and rounds there (`Math.ceil` / `Math.floor`). Doing the same arithmetic
// in micros and rounding to the micro instead yields ₹1,666.67 where the
// reference says ₹1,667, and an "apply this" button that writes a fraction of a
// paisa.

/** Round a micro amount UP to the next whole currency unit. */
export function ceilToUnitMicros(micros: number): number {
  return Math.ceil(micros / MICROS_PER_UNIT) * MICROS_PER_UNIT;
}

/** Round a micro amount DOWN to a whole currency unit. */
export function floorToUnitMicros(micros: number): number {
  return Math.floor(micros / MICROS_PER_UNIT) * MICROS_PER_UNIT;
}
