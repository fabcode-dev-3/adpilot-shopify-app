// ─────────────────────────────────────────────────────────────────────────────
// DATE WINDOWS, IN THE ACCOUNT'S OWN TIME ZONE. **PURE — no I/O, no clock read.**
//
// Every function here takes `now` as an argument rather than calling `Date.now()`
// itself, which is what makes a window testable at a boundary instead of only at
// whatever time the test happens to run.
//
// ── WHY THE TIME ZONE IS THE ACCOUNT'S AND NOT THE SERVER'S ──
//
// A serverless function runs in UTC. A Google Ads account has its own time zone
// (`customer.time_zone`, cached on `GoogleAdsConnection` at account selection),
// and Google buckets every metric by THAT zone. Asking for "yesterday" in UTC
// for an account on Asia/Calcutta is five and a half hours out, so for every
// request made before 05:30 local the window lands on the wrong day — and the
// figures this app shows then disagree with the figures in the merchant's own
// Google Ads UI, for no visible reason.
//
// That is why `GoogleAdsConnection.timeZone` is a required cached field rather
// than a nicety, and why `CampaignReport.dateKey` is an account-local
// `YYYY-MM-DD` STRING: a `Date` would reintroduce a zone at every read.
//
// ── TODAY IS EXCLUDED FROM EVERY WINDOW ──
//
// Today's metrics are still accruing. A window ending today compares a partial
// day against complete ones, which makes every trend look like a decline in the
// morning and a recovery in the evening. So a window ends YESTERDAY, and the
// exclusion is stated in the window's own label rather than left to be inferred.
//
// ── AND CONVERSIONS LAG FURTHER STILL ──
//
// Google attributes a conversion to the date of the CLICK, not the date of the
// conversion, so the last several days of any report are still being written to
// after the fact. A decision made on them reads a partial conversion count as a
// final one — which systematically makes recent traffic look worse than it was,
// and is exactly how a converting keyword gets cut as waste. `decisionWindow`
// cuts that tail off; `statsWindow` does not, because a merchant LOOKING at
// yesterday's clicks should see yesterday's clicks.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `YYYY-MM-DD` for `now` as seen in `timeZone`.
 *
 * `en-CA` because it formats as `YYYY-MM-DD` directly, which avoids
 * reassembling parts by hand — a step that is easy to get wrong for a
 * single-digit month.
 *
 * AN UNRECOGNISED ZONE FALLS BACK TO UTC rather than throwing. A stats page must
 * not fail to render because a cached time zone string is one Google uses and
 * the runtime's ICU build does not; UTC is the honest fallback and the only one
 * available without a source. The fallback is reported by `resolveWindow`.
 */
export function dateInTimeZone(now: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/** True when the runtime can actually resolve this zone. */
export function isUsableTimeZone(timeZone: string | null | undefined): boolean {
  if (!timeZone?.trim()) return false;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

/**
 * Shifts a `YYYY-MM-DD` by whole days.
 *
 * Done in UTC arithmetic on purpose: the string is a CALENDAR DAY, not an
 * instant, so "three days earlier" must not be affected by a daylight-saving
 * transition in whatever zone the process happens to be in.
 */
export function shiftDate(isoDate: string, deltaDays: number): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  const base = Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1);
  return new Date(base + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

/** Whole days between two `YYYY-MM-DD` strings, inclusive of both ends. */
export function dayCount(from: string, to: string): number {
  const parse = (iso: string) => {
    const [y, m, d] = iso.split("-").map(Number);
    return Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
  };
  return Math.round((parse(to) - parse(from)) / 86_400_000) + 1;
}

/** Every `YYYY-MM-DD` in a window, ascending. Used to find days with no row. */
export function datesInWindow(from: string, to: string): string[] {
  const out: string[] = [];
  for (let date = from; date <= to; date = shiftDate(date, 1)) out.push(date);
  return out;
}

/** Days at the end of a report whose conversions are still landing. See the header. */
export const CONVERSION_LAG_DAYS = 7;

/** The windows this product offers. Each is a whole number of complete days. */
export const WINDOW_PRESETS = [7, 14, 30, 90] as const;
export type WindowPreset = (typeof WINDOW_PRESETS)[number];
export const DEFAULT_WINDOW: WindowPreset = 30;

export interface StatsWindow {
  /** First day, account-local `YYYY-MM-DD`, inclusive. */
  from: string;
  /** Last day, account-local `YYYY-MM-DD`, inclusive. Never today. */
  to: string;
  days: number;
  /** The zone the window was resolved in — the account's, or the fallback. */
  timeZone: string;
  /**
   * True when the account's zone could not be used and UTC was substituted.
   *
   * REPORTED rather than silent, because it is the one condition under which
   * these figures can legitimately disagree with the merchant's Google Ads UI.
   */
  timeZoneFallback: boolean;
  /** The sentence shown above the figures. Says what is and is not included. */
  label: string;
}

export const UTC_FALLBACK = "UTC";

/**
 * The window to read metrics for.
 *
 * Ends YESTERDAY in the account's zone — see the header. The label states that
 * outright, because a merchant comparing this against their Google Ads UI at
 * 4pm needs to know why today's spend is not in it.
 */
export function resolveWindow(input: {
  now: Date;
  timeZone: string | null | undefined;
  days?: number;
}): StatsWindow {
  const usable = isUsableTimeZone(input.timeZone);
  const timeZone = usable ? input.timeZone!.trim() : UTC_FALLBACK;
  const days = clampDays(input.days ?? DEFAULT_WINDOW);

  const today = dateInTimeZone(input.now, timeZone);
  const to = shiftDate(today, -1);
  const from = shiftDate(to, -(days - 1));

  return {
    from,
    to,
    days,
    timeZone,
    timeZoneFallback: !usable,
    label:
      `The ${days} complete days to ${to}, in ${timeZone}. Today is not included — its ` +
      "figures are still accruing, so comparing it against whole days would show a fall " +
      "every morning and a recovery every evening." +
      (usable
        ? ""
        : " Your account's own time zone could not be read, so these days are counted in " +
          "UTC and may not line up with what you see in Google Ads."),
  };
}

/**
 * The window a DECISION may be made on — the stats window minus the conversion
 * lag.
 *
 * Separate from `resolveWindow` and deliberately shorter. Showing a merchant
 * yesterday's clicks is right; CUTTING A KEYWORD on yesterday's conversion count
 * is not, because that count is still being written to. The two windows differ,
 * they are used by different callers, and giving them one function with a flag
 * is how the flag ends up defaulted wrong.
 */
export function resolveDecisionWindow(input: {
  now: Date;
  timeZone: string | null | undefined;
  days?: number;
}): StatsWindow {
  const base = resolveWindow(input);
  const to = shiftDate(base.to, -CONVERSION_LAG_DAYS);
  const from = shiftDate(to, -(base.days - 1));

  return {
    ...base,
    from,
    to,
    label:
      `The ${base.days} days to ${to}, in ${base.timeZone}. The most recent ` +
      `${CONVERSION_LAG_DAYS} days are excluded: Google records a conversion against the day ` +
      "of the click, so recent days are still being written to and would make new traffic " +
      "look worse than it was.",
  };
}

function clampDays(days: number): number {
  if (!Number.isFinite(days)) return DEFAULT_WINDOW;
  const whole = Math.round(days);
  // Bounded rather than free: one day is not a trend, and a window longer than
  // the 13-month retention would silently return a partial answer as a whole one.
  return Math.min(396, Math.max(1, whole));
}

/**
 * The window immediately BEFORE this one, of the same length.
 *
 * For period-on-period comparison, and the equal length is the whole point: a
 * 30-day window compared against 14 days of history reports a halving that is an
 * artefact of the comparison.
 */
export function previousWindow(window: StatsWindow): StatsWindow {
  const to = shiftDate(window.from, -1);
  const from = shiftDate(to, -(window.days - 1));
  return {
    ...window,
    from,
    to,
    label: `The ${window.days} days to ${to}, for comparison.`,
  };
}

/** The GAQL `BETWEEN` clause for a window. Dates are already account-local. */
export function gaqlBetween(window: StatsWindow): string {
  return `segments.date BETWEEN '${window.from}' AND '${window.to}'`;
}
