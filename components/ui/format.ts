/**
 * PRESENTATION-ONLY FORMATTING. No business rules, no defaults that invent a
 * value.
 *
 * Every function here returns an em dash for `null`/`undefined` rather than a
 * zero. That is the same rule the repository layer follows for an absent report
 * day — "an absent day is not a zero day" — carried through to the pixels: a
 * merchant must never read a fabricated 0 as a fact about their account.
 */

export const NO_VALUE = "—";

/** Micros → the account's currency. Micros are what Google and this app store. */
export function formatMicros(
  micros: number | null | undefined,
  currency: string | null | undefined,
  options: { maximumFractionDigits?: number } = {},
): string {
  if (micros === null || micros === undefined || !Number.isFinite(micros)) return NO_VALUE;
  const amount = micros / 1_000_000;
  try {
    return new Intl.NumberFormat(undefined, {
      style: currency ? "currency" : "decimal",
      currency: currency ?? undefined,
      maximumFractionDigits: options.maximumFractionDigits ?? (amount < 100 ? 2 : 0),
    }).format(amount);
  } catch {
    // An unrecognised currency code must not blank the number out.
    return `${amount.toFixed(2)}${currency ? ` ${currency}` : ""}`;
  }
}

export function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return NO_VALUE;
  return new Intl.NumberFormat().format(value);
}

export function formatPercent(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return NO_VALUE;
  return `${(value * 100).toFixed(digits)}%`;
}

export function formatDate(value: Date | string | null | undefined): string {
  if (!value) return NO_VALUE;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return NO_VALUE;
  return date.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

export function formatDateTime(value: Date | string | null | undefined): string {
  if (!value) return NO_VALUE;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return NO_VALUE;
  return date.toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * "3 days ago". Computed against a caller-supplied `now` so a server render and
 * a client render of the same value cannot disagree by a hydration frame.
 */
export function formatRelative(
  value: Date | string | null | undefined,
  now: Date = new Date(),
): string {
  if (!value) return NO_VALUE;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return NO_VALUE;

  const seconds = Math.round((date.getTime() - now.getTime()) / 1000);
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["second", 60],
    ["minute", 60],
    ["hour", 24],
    ["day", 7],
    ["week", 4.35],
    ["month", 12],
    ["year", Infinity],
  ];

  let amount = seconds;
  for (const [unit, divisor] of units) {
    if (Math.abs(amount) < divisor || divisor === Infinity) {
      try {
        return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(
          Math.round(amount),
          unit,
        );
      } catch {
        return formatDate(date);
      }
    }
    amount = amount / divisor;
  }
  return formatDate(date);
}

/** A host, for showing a workspace's site without the scheme noise. */
export function hostOf(url: string | null | undefined): string {
  if (!url) return NO_VALUE;
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/** Human labels for the stored stage vocabularies. Display only. */
export const PIPELINE_STAGE_LABELS: Record<string, string> = {
  draft: "Draft",
  keywords_ready: "Keywords added",
  copy_ready: "Ad copy ready",
  launch_pending: "Launching",
  launched: "Launched",
  launch_failed: "Launch failed",
};

/**
 * The Meta stage, in an advertiser's words rather than the schema's.
 *
 * `creative_ready` is the stage machine's name for "the ad has copy"; "Creative
 * ready" is a phrase a media buyer uses and a shop owner does not. "Launched"
 * deliberately does NOT say "(paused)": everything is created paused, but a
 * merchant may resume it in Ads Manager and this badge is the BUILD's stage,
 * not a live status — claiming "paused" would be reporting a state this app
 * stopped being able to see.
 */
export const META_STAGE_LABELS: Record<string, string> = {
  draft: "Draft",
  creative_ready: "Ad written",
  launch_pending: "Launching",
  launched: "Launched",
  launch_failed: "Launch failed",
};

export const CAMPAIGN_TYPE_LABELS: Record<string, string> = {
  rsa: "Search",
  shopping: "Shopping",
  pmax: "Performance Max",
  app: "App",
  local: "Local store visits",
  youtube: "YouTube",
  meta_ad: "Meta ad",
};

export const OBJECTIVE_LABELS: Record<string, string> = {
  sales: "Sales",
  leads: "Leads",
  website_traffic: "Website traffic",
  app_promotion: "App promotion",
  local_store_visits: "Local store visits",
  youtube_reach: "YouTube reach",
};

export const CAMPAIGN_STATUS_LABELS: Record<string, string> = {
  paused: "Paused",
  enabled: "Serving",
  removed: "Removed",
  unknown: "Unknown",
};

/**
 * A Meta budget, stored in the ad account's MINOR CURRENCY UNIT.
 *
 * The exponent is derived from the currency itself via `Intl`, not assumed to
 * be 2 — JPY and KRW have none, and dividing a yen figure by 100 would show a
 * budget a hundred times too small. `lib/meta-ads/budget.ts` derives it the
 * same way on the transport side, which is why this must too.
 */
export function formatMinorUnits(
  minorUnits: number | null | undefined,
  currency: string | null | undefined,
): string {
  if (minorUnits === null || minorUnits === undefined || !Number.isFinite(minorUnits)) {
    return NO_VALUE;
  }
  if (!currency) return new Intl.NumberFormat().format(minorUnits);
  try {
    const formatter = new Intl.NumberFormat(undefined, { style: "currency", currency });
    const digits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
    return formatter.format(minorUnits / 10 ** digits);
  } catch {
    return `${minorUnits} ${currency}`;
  }
}
