// ─────────────────────────────────────────────────────────────────────────────
// META INSIGHTS — the vocabulary, the parsing and the arithmetic. **PURE.**
//
// No I/O, no clock of its own (every "now" is an argument), no database, no
// transport. Everything a Meta Insights row turns into before it is stored, and
// every ratio worked out from stored rows, lives here so it can be tested
// without a network or a Mongo.
//
// ── PURCHASES ARE MATCHED BY EXACT TYPE, IN PRIORITY ORDER — NEVER BY SUBSTRING ──
//
// Meta reports ONE purchase under several `action_type`s at once
// (`offsite_conversion.fb_pixel_purchase`, `purchase`, `omni_purchase`, …).
// Summing every type that contains "purchase" counts the same sale two or three
// times and inflates conversions, CPA and ROAS — the reference's per-campaign
// path does exactly that and documents it. So the FIRST type in the priority
// list that is present wins, nothing is ever added across types, and the value
// is read from the SAME type as the count.
//
// ── ABSENT IS NOT ZERO ──
//
// A field Meta did not return is `null`, and a ratio whose inputs are absent or
// whose denominator is zero is `null` with a reason — never `0`.
//
// ── MONEY IS INTEGER MICROS IN THE AD ACCOUNT'S OWN CURRENCY ──
//
// Meta returns `spend` as a decimal string in the account currency. It is
// parsed digit by digit into micros (no float round-trip), and the currency
// code travels beside it. Nothing here names a currency or a timezone.
// ─────────────────────────────────────────────────────────────────────────────

export const META_INSIGHT_LEVELS = ["campaign", "adset", "ad"] as const;
export type MetaInsightLevel = (typeof META_INSIGHT_LEVELS)[number];

export const META_INSIGHT_GRAINS = ["day", "window"] as const;
export type MetaInsightGrain = (typeof META_INSIGHT_GRAINS)[number];

/** The windows the stats page offers, in days. */
export const META_STATS_WINDOWS = [7, 14, 30] as const;
export type MetaStatsWindow = (typeof META_STATS_WINDOWS)[number];
export const DEFAULT_META_STATS_WINDOW: MetaStatsWindow = 7;
/** A refresh reads the longest window once; every shorter one is a slice of it. */
export const META_REFRESH_DAYS = 30;

export function parseMetaStatsWindow(value: unknown): MetaStatsWindow {
  const n = typeof value === "string" ? Number(value) : value;
  return (META_STATS_WINDOWS as readonly unknown[]).includes(n) ? (n as MetaStatsWindow) : DEFAULT_META_STATS_WINDOW;
}

/**
 * The attribution the figures were read under. No `action_attribution_windows`
 * is sent, so Meta applies the ad account's own setting; this label is stored
 * on every row so a later change of setting is visible rather than silent.
 */
export const META_ATTRIBUTION_SETTING = "account_default";

/** Purchase action types, most specific first. Exact match only. */
export const PURCHASE_ACTION_PRIORITY = [
  "offsite_conversion.fb_pixel_purchase",
  "purchase",
  "omni_purchase",
  "onsite_web_purchase",
  "onsite_web_app_purchase",
  "web_in_store_purchase",
] as const;

const BASE_FIELDS = ["spend", "impressions", "reach", "clicks", "inline_link_clicks", "actions", "action_values"];

/** The exact `fields` sent per level. */
export const META_INSIGHT_FIELDS: Readonly<Record<MetaInsightLevel, string>> = {
  campaign: [...BASE_FIELDS, "campaign_id", "campaign_name"].join(","),
  adset: [...BASE_FIELDS, "adset_id", "adset_name"].join(","),
  ad: [...BASE_FIELDS, "ad_id", "ad_name", "adset_id", "adset_name"].join(","),
};

// ── parsing ────────────────────────────────────────────────────────────────

/** A decimal amount ("12.34" or 12.34) → integer micros. Null when absent or unreadable. */
export function parseMoneyToMicros(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? Math.round(value * 1_000_000) : null;
  }
  if (typeof value !== "string") return null;
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) return null;
  const whole = Number(match[1]);
  const frac = (match[2] ?? "").slice(0, 6).padEnd(6, "0");
  const micros = whole * 1_000_000 + Number(frac);
  return Number.isSafeInteger(micros) ? micros : null;
}

/** A non-negative count ("123" or 123). Meta sends counts as strings. */
export function parseCount(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  return Number(trimmed);
}

interface ActionEntry {
  action_type?: unknown;
  value?: unknown;
}

export interface ResolvedPurchases {
  purchases: number | null;
  purchaseValueMicros: number | null;
  /** Which exact type the count came from — so a figure can always be explained. */
  purchaseActionType: string | null;
}

export function resolvePurchases(actions: unknown, actionValues: unknown): ResolvedPurchases {
  const none: ResolvedPurchases = { purchases: null, purchaseValueMicros: null, purchaseActionType: null };
  if (!Array.isArray(actions)) return none;
  const entries = actions.filter((a): a is ActionEntry => a !== null && typeof a === "object");
  for (const type of PURCHASE_ACTION_PRIORITY) {
    const hit = entries.find((a) => a.action_type === type);
    if (!hit) continue;
    const purchases = parseCount(hit.value);
    if (purchases === null) continue;
    const values = Array.isArray(actionValues)
      ? actionValues.filter((a): a is ActionEntry => a !== null && typeof a === "object")
      : [];
    // The value is pinned to the SAME type as the count, or it is absent.
    const valueEntry = values.find((a) => a.action_type === type);
    return {
      purchases,
      purchaseValueMicros: valueEntry ? parseMoneyToMicros(valueEntry.value) : null,
      purchaseActionType: type,
    };
  }
  return none;
}

export interface NormalizedInsightRow {
  level: MetaInsightLevel;
  objectId: string;
  objectName: string | null;
  /** The ad set an ad belongs to. Null for campaign and ad-set rows. */
  parentId: string | null;
  parentName: string | null;
  dateStart: string;
  dateStop: string;
  spendMicros: number | null;
  impressions: number | null;
  reach: number | null;
  clicks: number | null;
  linkClicks: number | null;
  purchases: number | null;
  purchaseValueMicros: number | null;
  purchaseActionType: string | null;
}

const ID_FIELD: Readonly<Record<MetaInsightLevel, string>> = {
  campaign: "campaign_id",
  adset: "adset_id",
  ad: "ad_id",
};
const NAME_FIELD: Readonly<Record<MetaInsightLevel, string>> = {
  campaign: "campaign_name",
  adset: "adset_name",
  ad: "ad_name",
};

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const META_ID = /^\d{1,30}$/;

/** One Graph insights row → our shape, or null when it cannot be attributed. */
export function normalizeInsightRow(raw: unknown, level: MetaInsightLevel): NormalizedInsightRow | null {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const objectId = r[ID_FIELD[level]];
  if (typeof objectId !== "string" || !META_ID.test(objectId)) return null;
  const dateStart = r.date_start;
  const dateStop = r.date_stop;
  if (typeof dateStart !== "string" || !DATE_KEY.test(dateStart)) return null;
  if (typeof dateStop !== "string" || !DATE_KEY.test(dateStop)) return null;
  const name = r[NAME_FIELD[level]];
  const parentId = level === "ad" && typeof r.adset_id === "string" && META_ID.test(r.adset_id) ? r.adset_id : null;
  return {
    level,
    objectId,
    objectName: typeof name === "string" ? name.slice(0, 400) : null,
    parentId,
    parentName: parentId && typeof r.adset_name === "string" ? r.adset_name.slice(0, 400) : null,
    dateStart,
    dateStop,
    spendMicros: parseMoneyToMicros(r.spend),
    impressions: parseCount(r.impressions),
    reach: parseCount(r.reach),
    clicks: parseCount(r.clicks),
    linkClicks: parseCount(r.inline_link_clicks),
    ...resolvePurchases(r.actions, r.action_values),
  };
}

// ── arithmetic ─────────────────────────────────────────────────────────────

export interface MetaMetricTotals {
  spendMicros: number | null;
  impressions: number | null;
  /** NOT additive across days — null for any sum of daily rows. */
  reach: number | null;
  clicks: number | null;
  linkClicks: number | null;
  purchases: number | null;
  purchaseValueMicros: number | null;
}

function add(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return a + b;
}

/**
 * Sum daily rows. Additive counters only; a counter no row reported stays null.
 * REACH IS NEVER SUMMED — the same person on two days is one person, so a sum
 * of daily reach overstates it. Reach for a window comes from a window row.
 */
export function sumDailyMetrics(rows: readonly MetaMetricTotals[]): MetaMetricTotals {
  let totals: MetaMetricTotals = {
    spendMicros: null,
    impressions: null,
    reach: null,
    clicks: null,
    linkClicks: null,
    purchases: null,
    purchaseValueMicros: null,
  };
  for (const row of rows) {
    totals = {
      spendMicros: add(totals.spendMicros, row.spendMicros),
      impressions: add(totals.impressions, row.impressions),
      reach: null,
      clicks: add(totals.clicks, row.clicks),
      linkClicks: add(totals.linkClicks, row.linkClicks),
      purchases: add(totals.purchases, row.purchases),
      purchaseValueMicros: add(totals.purchaseValueMicros, row.purchaseValueMicros),
    };
  }
  return totals;
}

export interface MetaDerivedMetrics {
  /** Clicks ÷ impressions, as a ratio (0–1). */
  ctr: number | null;
  cpcMicros: number | null;
  cpmMicros: number | null;
  cpaMicros: number | null;
  /** Purchase value ÷ spend. */
  roas: number | null;
  /** Impressions ÷ reach. */
  frequency: number | null;
}

function ratio(numerator: number | null, denominator: number | null): number | null {
  if (numerator === null || denominator === null || denominator === 0) return null;
  return numerator / denominator;
}

export function deriveMetaMetrics(t: MetaMetricTotals): MetaDerivedMetrics {
  const cpm = ratio(t.spendMicros, t.impressions);
  return {
    ctr: ratio(t.clicks, t.impressions),
    cpcMicros: ratio(t.spendMicros, t.clicks),
    cpmMicros: cpm === null ? null : cpm * 1000,
    cpaMicros: ratio(t.spendMicros, t.purchases),
    roas: ratio(t.purchaseValueMicros, t.spendMicros),
    frequency: ratio(t.impressions, t.reach),
  };
}

// ── dates, in the AD ACCOUNT's timezone ────────────────────────────────────

/** Today's date (YYYY-MM-DD) in an IANA timezone, or null for an unusable zone. */
export function todayInTimeZone(now: Date, timeZone: string): string | null {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const get = (type: string) => parts.find((p) => p.type === type)?.value;
    const key = `${get("year")}-${get("month")}-${get("day")}`;
    return DATE_KEY.test(key) ? key : null;
  } catch {
    return null;
  }
}

export function addDaysToKey(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return date.toISOString().slice(0, 10);
}

/** The inclusive range of an N-day window ending on `until`. */
export function windowRange(days: number, until: string): { since: string; until: string } {
  return { since: addDaysToKey(until, -(days - 1)), until };
}

/** Every date in an inclusive range, oldest first. */
export function datesInRange(since: string, until: string): string[] {
  const out: string[] = [];
  for (let key = since; key <= until && out.length < 400; key = addDaysToKey(key, 1)) out.push(key);
  return out;
}

/** The window-row key for an N-day window. */
export function windowPeriodKey(days: number): string {
  return `last_${days}d`;
}

// ── live status ───────────────────────────────────────────────────────────

const STATUS_WORD = /^[A-Z_]{2,40}$/;

/**
 * Meta's CONFIGURED status → our local status. Only the three values with an
 * unambiguous meaning are mapped; anything else is `unknown`, because a status
 * we do not recognise is not evidence of anything.
 */
export function localStatusFromMeta(status: unknown): "enabled" | "paused" | "removed" | "unknown" {
  if (status === "ACTIVE") return "enabled";
  if (status === "PAUSED") return "paused";
  if (status === "DELETED" || status === "ARCHIVED") return "removed";
  return "unknown";
}

/** A Meta status word, kept only if it looks like one — never free text from a response. */
export function sanitizeMetaStatus(value: unknown): string | null {
  return typeof value === "string" && STATUS_WORD.test(value) ? value : null;
}
