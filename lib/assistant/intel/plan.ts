import type { AssistantContext } from "../context";
import { dateInTimeZone, shiftDate } from "../../google-ads/stats/window";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT A QUESTION NEEDS — deterministic, pure, no model.
//
// The reference assistant (`google-adsPilot`) lets the MODEL choose live reads
// from 25 tools, which means a simple count can trigger a full stats assembly,
// and nothing checks the numbers afterwards. This app keeps the model out of
// retrieval entirely: this router reads the user's words and the RESOLVED page
// context and returns a bounded PLAN — which entity, which metric, which order,
// which window, and exactly which reads. The server runs them; the model only
// words the result, and `grounding.ts` still checks every number.
//
//   · a count             → no live read (AutoAds AI's saved structure)
//   · entity metrics       → ONE live read of that entity's grain (Google)
//   · campaign performance → the saved Stats view (the Stats page's own source)
//   · a trend              → the saved daily series, bounded to the window
//   · attention / advice   → the existing deterministic rules and their evidence
//   · Meta anything        → the saved Insights view (Meta Stats' own source)
//
// The model never picks an id, a campaign or a platform: the target is always
// the campaign the context resolved `{ _id, workspaceId }`, and a Google read is
// only planned on a Google campaign, a Meta view only on a Meta campaign.
// ─────────────────────────────────────────────────────────────────────────────

export type Intent =
  | "count"
  | "ranking"
  | "attention"
  | "performance"
  | "trend"
  | "recommendation"
  | "diagnosis"
  | "list"
  | "general";

export type Entity = "campaign" | "ad_group" | "keyword" | "ad" | "ad_set";

export type MetricKey =
  | "clicks"
  | "impressions"
  | "cost"
  | "conversions"
  | "ctr"
  | "cpc"
  | "cpm"
  | "cpa"
  | "roas"
  | "reach"
  | "frequency";

export type LiveRead = "google_keyword_metrics" | "google_ad_group_metrics" | "google_ad_metrics";

export type WindowDays = 7 | 14 | 30 | 90;

export interface RetrievalPlan {
  intent: Intent;
  entity: Entity;
  /** The metric a ranking orders by, or null when none was named. */
  metric: MetricKey | null;
  order: "top" | "bottom";
  /** How many ranked rows to show. */
  limit: number;
  windowDays: WindowDays;
  /** The user named the window (so it is stated back), rather than the default. */
  windowExplicit: boolean;
  /** A window the saved data cannot express ("today", "yesterday"), stated rather than guessed. */
  windowNote: string | null;
  /** The live platform reads this question needs. Empty for most questions. */
  liveReads: LiveRead[];
  /** A single day the question is about ("yesterday", "on 2026-09-20"), resolved later in the account's zone. */
  date: DateSpec | null;
}

/** A day named in the question — resolved against the ACCOUNT's time zone by `resolveDateSpec`. */
export type DateSpec = { kind: "iso"; date: string } | { kind: "yesterday" } | { kind: "month_day"; month: number; day: number };

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** The one day a question names, if any. A range ("last 7 days") is a window, not a date. */
export function detectDate(question: string): DateSpec | null {
  const q = question.toLowerCase();
  const iso = /\b(20\d{2})-(\d{2})-(\d{2})\b/.exec(q);
  if (iso) return { kind: "iso", date: `${iso[1]}-${iso[2]}-${iso[3]}` };
  if (/\byesterday\b/.test(q)) return { kind: "yesterday" };
  const month = "(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*";
  const a = new RegExp(`\\b${month}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`).exec(q);
  const b = a ? null : new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${month}\\b`).exec(q);
  const m = a ? { mon: a[1], day: Number(a[2]) } : b ? { mon: b[2], day: Number(b[1]) } : null;
  if (!m || m.day < 1 || m.day > 31) return null;
  return { kind: "month_day", month: MONTHS.indexOf(m.mon.slice(0, 3)) + 1, day: m.day };
}

/**
 * A DateSpec → the account-local \`YYYY-MM-DD\`, or null when it names no real
 * day. A month-day without a year is this year's, or last year's when that day
 * has not happened yet. A future day is refused (null) — there is no data for it.
 */
export function resolveDateSpec(spec: DateSpec, now: Date, timeZone: string | null): string | null {
  const today = dateInTimeZone(now, timeZone ?? "UTC");
  let date: string;
  if (spec.kind === "iso") date = spec.date;
  else if (spec.kind === "yesterday") date = shiftDate(today, -1);
  else {
    const year = Number(today.slice(0, 4));
    const mm = String(spec.month).padStart(2, "0");
    const dd = String(spec.day).padStart(2, "0");
    date = `${year}-${mm}-${dd}` > today ? `${year - 1}-${mm}-${dd}` : `${year}-${mm}-${dd}`;
  }
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return null;
  return date >= today ? null : date;
}

export const DEFAULT_RANK_LIMIT = 10;
export const MAX_RANK_LIMIT = 25;

// An entity is named explicitly; "ad group" / "ad set" / "ad copy" are checked before a bare "ad".
const AD_GROUP = /\bad[\s-]?groups?\b/i;
const AD_SET = /\bad[\s-]?sets?\b/i;
const KEYWORD = /\b(?:key\s?words?|search keywords?)\b/i;
const AD = /\b(?:ads|ad(?!\s*(?:groups?|sets?|copy|account|spend|budget|library|manager))|creatives?)\b/i;

const COUNT = /\b(?:how many|number of|count of|count the|total number)\b/i;
const ATTENTION =
  /\b(?:need(?:s|ing)?\s+(?:my\s+)?attention|attention|underperform\w*|wast\w*|problem\w*|poor(?:ly)?|struggl\w*|not (?:working|converting|performing)|losing money|worst|weak(?:est)?|flag\w*|concern\w*)\b/i;
const RANKING =
  /\b(?:most|least|top|bottom|best|highest|lowest|biggest|smallest|fewest|rank\w*|leading|which \w+(?: \w+)? (?:gets?|has|have|had|drives?|brings?|spends?)|more|better|compare)\b/i;
const TREND = /\b(?:trend\w*|over time|daily|per day|each day|day by day|by day|week over week|compared (?:to|with) (?:last|the previous)|going up|going down|dropp?\w*|spik\w*|declin\w*)\b/i;
const RECOMMEND = /\b(?:recommend\w*|suggest\w*|advice|advise|should i|what should|next steps?|how (?:can|do) i improve|improve|optimi[sz]\w*)\b/i;
const DIAGNOSIS = /\b(?:why|what'?s wrong|diagnos\w*|reason|errors?|issues?|disapprov\w*|rejected|policy|not (?:serving|delivering|running|spending))\b/i;
const PERFORMANCE = /\b(?:perform\w*|how (?:is|are|was|did)|how'?s|doing|going|results?|stats?|statistics|metrics?|numbers|overview|summary)\b/i;
const LIST = /\b(?:list|show(?: me)?|what are|which are|name)\b/i;

const METRICS: readonly [MetricKey, RegExp][] = [
  ["ctr", /\b(?:ctr|click[\s-]?through(?: rate)?)\b/i],
  ["cpc", /\b(?:cpc|cost per click|avg\.? cpc|average cpc)\b/i],
  ["cpm", /\b(?:cpm|cost per (?:1,?000|thousand|mille))\b/i],
  ["cpa", /\b(?:cpa|cpl|cost per (?:conversion|acquisition|lead|purchase|result))\b/i],
  ["roas", /\b(?:roas|return on ad spend|return)\b/i],
  ["reach", /\breach\b/i],
  ["frequency", /\bfrequency\b/i],
  ["conversions", /\b(?:conversions?|converts?|converting|purchases?|sales|leads?|results)\b/i],
  ["impressions", /\b(?:impressions?|views?|seen|shown|visibility)\b/i],
  ["clicks", /\b(?:clicks?|clicked|traffic|visits?)\b/i],
  ["cost", /\b(?:cost|costs|spend\w*|spent|expensive|cheapest|money)\b/i],
];

const LOW_WORDS = /\b(?:least|lowest|bottom|fewest|smallest|worst|cheapest|weakest)\b/i;

function detectEntity(question: string): Entity {
  if (AD_GROUP.test(question)) return "ad_group";
  if (AD_SET.test(question)) return "ad_set";
  if (KEYWORD.test(question)) return "keyword";
  if (AD.test(question)) return "ad";
  return "campaign";
}

function detectMetric(question: string): MetricKey | null {
  for (const [key, pattern] of METRICS) if (pattern.test(question)) return key;
  return null;
}

/** The window the user named. Only windows the saved data and the live reads can express. */
export function detectWindow(question: string): { days: WindowDays; explicit: boolean; note: string | null } {
  const q = question.toLowerCase();
  if (/\b(?:today|right now|this morning|so far today)\b/.test(q)) {
    return { days: 7, explicit: true, note: "Today's figures are not available here — AutoAds AI's data ends yesterday. The last 7 days are shown instead." };
  }
  const n = /\b(?:last|past|previous)\s+(\d{1,3})\s+days?\b/.exec(q);
  if (n) {
    const asked = Number(n[1]);
    const days: WindowDays = asked <= 7 ? 7 : asked <= 14 ? 14 : asked <= 30 ? 30 : 90;
    return {
      days,
      explicit: true,
      note: days === asked ? null : `A ${asked}-day window is not available — the nearest available window (${days} days) is shown.`,
    };
  }
  if (/\b(?:last|this|past|previous)\s+week\b|\bweekly\b|\b7[\s-]?days?\b/.test(q)) return { days: 7, explicit: true, note: null };
  if (/\b(?:two|2)\s+weeks\b|\bfortnight\b|\b14[\s-]?days?\b/.test(q)) return { days: 14, explicit: true, note: null };
  if (/\b(?:last|this|past|previous)\s+month\b|\bmonthly\b|\b30[\s-]?days?\b/.test(q)) return { days: 30, explicit: true, note: null };
  if (/\b(?:quarter|three months|3 months|90[\s-]?days?)\b/.test(q)) return { days: 90, explicit: true, note: null };
  return { days: 30, explicit: false, note: null };
}

function detectLimit(question: string): number {
  const m = /\b(?:top|bottom|best|worst|first|last)\s+(\d{1,2})\b/i.exec(question);
  if (!m) return DEFAULT_RANK_LIMIT;
  return Math.min(Math.max(Number(m[1]), 1), MAX_RANK_LIMIT);
}

function detectIntent(question: string, entity: Entity): Intent {
  if (COUNT.test(question)) return "count";
  if (ATTENTION.test(question)) return "attention";
  if (TREND.test(question)) return "trend";
  if (RECOMMEND.test(question)) return "recommendation";
  if (DIAGNOSIS.test(question)) return "diagnosis";
  if (entity !== "campaign" && RANKING.test(question)) return "ranking";
  if (entity !== "campaign" && detectMetric(question)) return "ranking";
  if (PERFORMANCE.test(question) || detectMetric(question)) return entity === "campaign" ? "performance" : "ranking";
  if (entity !== "campaign" && LIST.test(question)) return "list";
  return "general";
}

/** Which live read an entity question on a Google campaign needs — at most one. */
function liveReadFor(intent: Intent, entity: Entity, context: AssistantContext): LiveRead[] {
  if (!context.campaign || context.platform !== "google") return [];
  // A count, a list, a trend or advice never needs per-entity live metrics.
  const wantsMetrics = intent === "ranking" || intent === "attention" || intent === "performance";
  if (!wantsMetrics) return [];
  if (entity === "keyword") return ["google_keyword_metrics"];
  if (entity === "ad_group") return ["google_ad_group_metrics"];
  if (entity === "ad") return ["google_ad_metrics"];
  return [];
}

export function planRetrieval(question: string, context: AssistantContext): RetrievalPlan {
  let entity = detectEntity(question);
  // D50: a Meta campaign has AD SETS, a Google campaign AD GROUPS. The user's word
  // is mapped to the platform's own grain rather than refused.
  if (context.platform === "meta" && entity === "ad_group") entity = "ad_set";
  if (context.platform === "google" && entity === "ad_set") entity = "ad_group";
  // Keywords exist only on Google.
  const intent = detectIntent(question, entity);
  const window = detectWindow(question);
  const metric = detectMetric(question);
  const order = LOW_WORDS.test(question) && !/\bleast (?:expensive|costly)\b/i.test(question) ? "bottom" : "top";
  return {
    intent,
    entity,
    metric,
    order: /\bcheapest\b/i.test(question) ? "bottom" : order,
    limit: detectLimit(question),
    windowDays: window.days,
    windowExplicit: window.explicit,
    windowNote: window.note,
    liveReads: liveReadFor(intent, entity, context),
    date: detectDate(question),
  };
}
