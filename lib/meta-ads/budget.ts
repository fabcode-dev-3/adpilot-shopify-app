// ─────────────────────────────────────────────────────────────────────────────
// BUDGET, IN META'S MINOR CURRENCY UNITS — AND A CORRECTION TO THE REFERENCE.
//
// This project stores budgets as INTEGER MICROS (1 unit = 1_000_000), because
// that is what Google Ads takes and converting at the boundary keeps rounding
// out from between what a merchant typed and what their account received.
//
// Meta takes the **minor currency unit** as an integer instead: paise for INR,
// cents for USD. So this module converts micros → minor units, once, here.
//
// ── THE REFERENCE'S CONVERSION IS WRONG FOR SOME CURRENCIES ──
//
// `adpilot/lib/meta-ads/client.ts` has:
//
//     export function toMinorUnits(amountInMajorUnits: number): number {
//       return Math.round(amountInMajorUnits * 100);
//     }
//
// A flat ×100 assumes every currency has two decimal places. **JPY, KRW, VND,
// CLP and ISK have zero**, so for a Japanese ad account ×100 sends a budget one
// hundred times larger than the merchant asked for. That is invisible in a
// single-tenant app pinned to one INR account, and it is a real multi-tenant
// hazard here: `GoogleAdsConnection`/`MetaAdsConnection` cache a per-workspace
// `currencyCode` precisely because currency is per-account.
//
// Overspending a merchant's money by 100× is the most expensive class of bug
// this product can ship, so the exponent is derived from the currency and an
// UNKNOWN currency is REFUSED rather than assumed to be a two-decimal one.
//
// PURE: no I/O.
// ─────────────────────────────────────────────────────────────────────────────

export const MICROS_PER_UNIT = 1_000_000;

/**
 * Currencies with no minor unit — the amount IS the integer.
 *
 * ISO 4217 exponent 0. This is the list that matters for advertising; a
 * currency absent from BOTH this list and the two-decimal default is refused,
 * so a wrong answer is never guessed.
 */
const ZERO_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  "BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW",
  "PYG", "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF",
]);

/** Currencies with three minor digits. Rare, and wrong by 10× if defaulted. */
const THREE_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  "BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND",
]);

/**
 * The currencies this project will convert a budget for.
 *
 * DELIBERATELY AN ALLOW-LIST. Everything else is refused — see
 * `minorUnitExponent`. A currency we have not thought about is a currency whose
 * exponent we would be guessing, and the cost of guessing is a 10× or 100×
 * budget error on a real merchant's account.
 */
const TWO_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  "AED", "ARS", "AUD", "BDT", "BRL", "CAD", "CHF", "CNY", "COP", "CZK",
  "DKK", "EGP", "EUR", "GBP", "HKD", "HUF", "IDR", "ILS", "INR", "KES",
  "LKR", "MAD", "MXN", "MYR", "NGN", "NOK", "NZD", "PEN", "PHP", "PKR",
  "PLN", "QAR", "RON", "RUB", "SAR", "SEK", "SGD", "THB", "TRY", "TWD",
  "UAH", "USD", "VES", "ZAR",
]);

export class UnsupportedCurrencyError extends Error {
  readonly currencyCode: string;
  constructor(currencyCode: string) {
    super(
      `This app does not know how many decimal places "${currencyCode}" uses, so it ` +
        "refuses to convert a budget into it. Sending the wrong exponent would over- or " +
        "under-spend a real advertising budget by a factor of 10 or 100. Add the " +
        "currency to lib/meta-ads/budget.ts once its ISO 4217 exponent is confirmed.",
    );
    this.name = "UnsupportedCurrencyError";
    this.currencyCode = currencyCode;
  }
}

/**
 * How many decimal digits this currency's minor unit has, or a refusal.
 *
 * NEVER DEFAULTS. See the header: a flat assumption is what makes the
 * reference's helper wrong for JPY.
 */
export function minorUnitExponent(currencyCode: string): number {
  const code = currencyCode?.trim().toUpperCase() ?? "";
  if (ZERO_DECIMAL_CURRENCIES.has(code)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(code)) return 3;
  if (TWO_DECIMAL_CURRENCIES.has(code)) return 2;
  throw new UnsupportedCurrencyError(code || "(unset)");
}

/** True when a budget can be converted for this currency without guessing. */
export function isSupportedCurrency(currencyCode: string | null | undefined): boolean {
  if (typeof currencyCode !== "string") return false;
  try {
    minorUnitExponent(currencyCode);
    return true;
  } catch {
    return false;
  }
}

/**
 * Integer micros → the integer minor-unit amount Meta expects.
 *
 * Refuses a non-integer, negative or non-finite input rather than rounding it:
 * a fractional micro reaching here means a caller computed a budget wrong, and
 * silently rounding hides that at the exact point where money is decided.
 */
export function microsToMinorUnits(micros: number, currencyCode: string): number {
  if (!Number.isInteger(micros) || micros < 0) {
    throw new RangeError(
      "A budget in micros must be a non-negative integer before it is converted.",
    );
  }
  const exponent = minorUnitExponent(currencyCode);
  // micros → major units → minor units, in one step so there is no intermediate
  // float to accumulate error in: minor = micros * 10^exponent / 1_000_000.
  const scaled = (micros * 10 ** exponent) / MICROS_PER_UNIT;
  return Math.round(scaled);
}

/**
 * Meta's own minimum daily budget, in minor units.
 *
 * Meta enforces a floor per currency and rejects an ad set below it. The exact
 * figures are Meta's and vary; this is a SANITY FLOOR only — one minor unit is
 * always too small, and catching that here turns a Graph rejection mid-launch
 * into a refusal before anything is created. It deliberately does NOT claim to
 * be Meta's real per-currency minimum, because that is a documentation fact
 * this codebase has not verified.
 */
export const SANITY_MIN_MINOR_UNITS = 100;

export interface BudgetCheck {
  ok: boolean;
  minorUnits: number | null;
  reason: string | null;
}

/**
 * Convert and sanity-check in one call, returning a verdict rather than
 * throwing — so a launch gate can list this alongside its other problems.
 */
export function checkDailyBudget(micros: number, currencyCode: string | null | undefined): BudgetCheck {
  if (typeof currencyCode !== "string" || currencyCode.trim().length === 0) {
    return {
      ok: false,
      minorUnits: null,
      reason:
        "This workspace's Meta ad account currency is not known yet, so a budget cannot " +
        "be converted. Re-select the ad account to refresh it.",
    };
  }

  let minorUnits: number;
  try {
    minorUnits = microsToMinorUnits(micros, currencyCode);
  } catch (err) {
    return {
      ok: false,
      minorUnits: null,
      reason:
        err instanceof UnsupportedCurrencyError
          ? err.message
          : "The daily budget must be a whole number of micros at or above zero.",
    };
  }

  if (minorUnits < SANITY_MIN_MINOR_UNITS) {
    return {
      ok: false,
      minorUnits,
      reason:
        `That daily budget is too small for Meta to accept. Meta enforces a minimum ` +
        `daily budget per currency; raise the budget and try again.`,
    };
  }

  return { ok: true, minorUnits, reason: null };
}
