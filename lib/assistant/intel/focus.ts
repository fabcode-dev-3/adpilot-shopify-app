import { factFormat as f } from "../answer/fact-sheet";
import { buildStatsAdvice, type AdviceKeyword, type StatsFinding } from "../../google-ads/stats/advice";
import type { AssistantContext } from "../context";
import type { AssistantKnowledge, GoogleCampaignKnowledge, MetaCampaignKnowledge } from "../knowledge/types";
import type { MetaObjectPerformance } from "../../meta-ads/stats-view";
import type { EntityMetrics } from "../../google-ads/stats/entity-reads";
import type { CountFacts, EntityReadOutcome, MetaDailyOutcome } from "./sources";
import { resolveDateSpec, type Entity, type MetricKey, type RetrievalPlan } from "./plan";
import { deriveMetaMetrics } from "../../meta-ads/insights";

// ─────────────────────────────────────────────────────────────────────────────
// THE FOCUSED FACTS — pure. What the question asked for, computed and ORDERED
// here, so the model only has to copy it.
//
// The main fact sheet describes the campaign; this block answers the question:
// the count, the ranked table, the attention list, the trend. Three rules:
//
//   1. COMPUTED HERE, NOT BY THE MODEL. Ranking, sorting, counting and the
//      attention rules run in code. The model is told the order is final; the
//      grounding check refuses any number not printed below.
//   2. ONLY WHAT WAS READ. A column is printed only for a metric this source
//      provides; a value it did not report is "—", never 0; an entity with no
//      activity row is named as such, not given zeros.
//   3. SOURCE AND FRESHNESS ON EVERY BLOCK — live Google read (window), or
//      AutoAds AI's saved Stats / Insights (window, when refreshed).
//
// "Needs attention" is NEVER invented: Google keywords are judged by
// `buildStatsAdvice` — the Stats page's own rules and thresholds — and Meta by
// its stored analysis. Where no rule exists (ad groups, ads) the block says so
// and shows the ranking instead of a verdict.
// ─────────────────────────────────────────────────────────────────────────────

export interface FocusInput {
  plan: RetrievalPlan;
  context: AssistantContext;
  primary: AssistantKnowledge;
  entities: EntityReadOutcome | null;
  counts: CountFacts | null;
  /** Saved Meta daily rows for a per-object trend or a named day. */
  metaDaily?: MetaDailyOutcome | null;
  now?: Date;
}

export interface Focus {
  /** Rendered first in the facts. Empty when the question needs nothing beyond the main sheet. */
  text: string;
  included: string[];
  /** Main-sheet blocks this focus replaces (same data from a better source, or a duplicate). */
  suppress: { googleTopKeywords: boolean; googleDaily: boolean; metaTrend: boolean; metaObjects: boolean };
  /** Whether any figure below came from a live platform read. */
  live: boolean;
}

const NO_SUPPRESS = { googleTopKeywords: false, googleDaily: false, metaTrend: false, metaObjects: false };

// ── table helpers ───────────────────────────────────────────────────────────

const DASH = "—";
const cellCount = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? f.count(v) : DASH);
const cellMoney = (v: number | null | undefined, cur: string | null) => (typeof v === "number" && Number.isFinite(v) ? f.micros(v, cur) : DASH);
const cellPct = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? f.percent(v) : DASH);
const cellMultiple = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? `${v.toFixed(2)}x` : DASH);
const quoted = (s: string) => `"${s.replace(/\|/g, "/")}"`;

function table(head: string[], rows: string[][]): string[] {
  return [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.join(" | ")} |`)];
}

const METRIC_LABEL: Record<MetricKey, string> = {
  clicks: "clicks",
  impressions: "impressions",
  cost: "cost",
  conversions: "conversions",
  ctr: "CTR",
  cpc: "average CPC",
  cpm: "CPM",
  cpa: "cost per conversion",
  roas: "ROAS",
  reach: "reach",
  frequency: "frequency",
};

// ── Google entity metrics ───────────────────────────────────────────────────

function googleValue(m: EntityMetrics, metric: MetricKey): number | null {
  switch (metric) {
    case "clicks":
      return m.raw.clicks ?? null;
    case "impressions":
      return m.raw.impressions ?? null;
    case "cost":
      return m.raw.costMicros ?? null;
    case "conversions":
      return m.raw.conversions ?? null;
    case "ctr":
      return m.derived.ctr.value;
    case "cpc":
      return m.derived.averageCpcMicros.value;
    case "cpm":
      return m.derived.cpmMicros.value;
    case "cpa":
      return m.derived.costPerConversionMicros.value;
    case "roas":
      return m.derived.roas.value;
    default:
      return null;
  }
}

/** The metric a ranking orders by: the one asked for, else conversions when any row has one, else clicks. */
function rankMetric<T>(plan: RetrievalPlan, rows: readonly T[], value: (row: T, m: MetricKey) => number | null, supported: readonly MetricKey[]): MetricKey {
  if (plan.metric && supported.includes(plan.metric)) return plan.metric;
  const anyConversions = rows.some((r) => (value(r, "conversions") ?? 0) > 0);
  return anyConversions ? "conversions" : "clicks";
}

/**
 * Sort by the metric, ties by name; a row with no value for the metric is NOT
 * ranked (it would otherwise read as the lowest) and is counted separately.
 */
export function rankRows<T>(
  rows: readonly T[],
  value: (row: T) => number | null,
  name: (row: T) => string,
  order: "top" | "bottom",
): { ranked: T[]; unranked: number } {
  const valued = rows.filter((r) => value(r) !== null);
  valued.sort((a, b) => {
    const diff = (value(b) as number) - (value(a) as number);
    const byValue = order === "top" ? diff : -diff;
    return byValue !== 0 ? byValue : name(a).localeCompare(name(b));
  });
  return { ranked: valued, unranked: rows.length - valued.length };
}

const GOOGLE_METRICS: readonly MetricKey[] = ["clicks", "impressions", "cost", "conversions", "ctr", "cpc", "cpm", "cpa", "roas"];

function sourceLive(o: Extract<EntityReadOutcome, { ok: true }>): string {
  return `Source: live Google Ads read, ${o.window.from} to ${o.window.to} (${o.window.days} days). Read for this question and not saved.`;
}

function googleRankingLines(o: Extract<EntityReadOutcome, { ok: true }>, plan: RetrievalPlan, k: GoogleCampaignKnowledge, currency: string | null): string[] {
  const lines: string[] = [sourceLive(o)];
  const metrics = (m: EntityMetrics) => [
    cellCount(m.raw.impressions),
    cellCount(m.raw.clicks),
    cellPct(m.derived.ctr.value),
    cellMoney(m.derived.averageCpcMicros.value, currency),
    cellMoney(m.raw.costMicros, currency),
    cellCount(m.raw.conversions),
    cellMoney(m.derived.costPerConversionMicros.value, currency),
  ];
  const metricHead = ["Impressions", "Clicks", "CTR", "Avg CPC", "Cost", "Conversions", "Cost/conv."];

  if (o.kind === "google_keyword_metrics") {
    const metric = rankMetric(plan, o.rows, googleValue, GOOGLE_METRICS);
    const { ranked, unranked } = rankRows(o.rows, (r) => googleValue(r, metric), (r) => r.text, plan.order);
    const shown = ranked.slice(0, plan.limit);
    lines.push(
      `Keywords with activity in this window: ${o.rows.length}${o.truncated ? " (Google returned the maximum; more may exist)" : ""}. Google lists only keywords that had activity; the others had none reported.`,
      `Ranked by ${METRIC_LABEL[metric]}, ${plan.order === "top" ? "highest" : "lowest"} first — this order is final. Showing ${shown.length}.${unranked ? ` ${unranked} had no ${METRIC_LABEL[metric]} value and are not ranked.` : ""}`,
      ...table(
        ["#", "Keyword", "Match", "Ad group", ...metricHead],
        shown.map((r, i) => [String(i + 1), quoted(r.text), f.words(r.matchType).toLowerCase(), r.adGroupName ? quoted(r.adGroupName) : DASH, ...metrics(r)]),
      ),
    );
    return lines;
  }

  if (o.kind === "google_ad_group_metrics") {
    const metric = rankMetric(plan, o.rows, googleValue, GOOGLE_METRICS);
    const { ranked, unranked } = rankRows(o.rows, (r) => googleValue(r, metric), (r) => r.name, plan.order);
    const shown = ranked.slice(0, plan.limit);
    const reported = new Set(o.rows.map((r) => r.name));
    const silent = k.detail.adGroups.map((g) => g.name).filter((n) => !reported.has(n));
    lines.push(
      `Ad groups in AutoAds AI's build: ${k.detail.adGroups.length}; with activity in this window: ${o.rows.length}.`,
      `Ranked by ${METRIC_LABEL[metric]}, ${plan.order === "top" ? "highest" : "lowest"} first — this order is final.${unranked ? ` ${unranked} had no ${METRIC_LABEL[metric]} value and are not ranked.` : ""}`,
      ...table(["#", "Ad group", "Status", ...metricHead], shown.map((r, i) => [String(i + 1), quoted(r.name), f.words(r.status).toLowerCase(), ...metrics(r)])),
    );
    if (silent.length) lines.push(`No activity reported in this window (not zero — no row): ${silent.map(quoted).join(", ")}`);
    return lines;
  }

  // ads — numbered as the rest of the facts number them, never by Google's id
  const indexByGoogleId = new Map(k.detail.ads.map((ad, i) => [ad.googleAdId, i + 1]));
  const label = (r: { googleAdId: string }) => {
    const n = indexByGoogleId.get(r.googleAdId);
    return n ? `Ad ${n}` : "An ad not built in AutoAds AI";
  };
  const metric = rankMetric(plan, o.rows, googleValue, GOOGLE_METRICS);
  const { ranked, unranked } = rankRows(o.rows, (r) => googleValue(r, metric), label, plan.order);
  const shown = ranked.slice(0, plan.limit);
  lines.push(
    `Ads in AutoAds AI's build: ${k.detail.ads.length}; with activity in this window: ${o.rows.length}.`,
    `Ranked by ${METRIC_LABEL[metric]}, ${plan.order === "top" ? "highest" : "lowest"} first — this order is final.${unranked ? ` ${unranked} had no ${METRIC_LABEL[metric]} value and are not ranked.` : ""}`,
    ...table(
      ["#", "Ad", "Ad group", "Ad strength", ...metricHead],
      shown.map((r, i) => [String(i + 1), label(r), r.adGroupName ? quoted(r.adGroupName) : DASH, f.words(r.adStrength).toLowerCase(), ...metrics(r)]),
    ),
  );
  return lines;
}

/** Saved spend-ranked keywords, when the live read failed — labelled as exactly that. */
function savedKeywordLines(k: GoogleCampaignKnowledge, plan: RetrievalPlan): string[] {
  if (k.stats.status !== "ok") return [`Saved keyword figures: ${k.stats.status === "unavailable" ? `UNAVAILABLE — ${k.stats.reason}` : "not included"}`];
  const s = k.stats.data;
  if (s.keywords.length === 0) return ["Saved keyword figures: none were saved for this window (a Stats refresh saves the 25 highest-spend keywords)."];
  const value = (kw: AdviceKeyword, m: MetricKey): number | null =>
    m === "clicks" ? kw.clicks ?? null : m === "impressions" ? kw.impressions ?? null : m === "cost" ? kw.costMicros ?? null : m === "conversions" ? kw.conversions ?? null : null;
  const metric = rankMetric(plan, s.keywords, value, ["clicks", "impressions", "cost", "conversions"]);
  const { ranked } = rankRows(s.keywords, (kw) => value(kw, metric), (kw) => kw.text, plan.order);
  return [
    `Source: AutoAds AI's saved Stats, ${s.window.label} — the ${s.keywords.length} highest-spend keywords saved at the last Stats refresh, not every keyword.`,
    `Ranked by ${METRIC_LABEL[metric]} — this order is final.`,
    ...table(
      ["#", "Keyword", "Match", "Impressions", "Clicks", "Cost", "Conversions"],
      ranked.slice(0, plan.limit).map((kw, i) => [String(i + 1), quoted(kw.text), f.words(kw.matchType).toLowerCase(), cellCount(kw.impressions), cellCount(kw.clicks), cellMoney(kw.costMicros, s.currencyCode), cellCount(kw.conversions)]),
    ),
  ];
}

// ── Google attention: the Stats page's own rules over the best keyword data ─

function findingLines(findings: readonly StatsFinding[]): string[] {
  return findings.map(
    (x) =>
      `- [${x.severity}] ${x.entityLabel ? `${quoted(x.entityLabel)}: ` : ""}${x.title} — ${x.reason} Evidence: ${x.metrics.map((m) => `${m.label} ${m.value}`).join("; ") || "none cited"}. Suggested: ${x.suggestedAction}`,
  );
}

function googleAttentionLines(k: GoogleCampaignKnowledge, entities: EntityReadOutcome | null, plan: RetrievalPlan): string[] {
  if (k.stats.status !== "ok") return [`UNAVAILABLE — ${k.stats.status === "unavailable" ? k.stats.reason : "the saved Stats were not included"}. Without the campaign's saved figures AutoAds AI's attention rules cannot run.`];
  const s = k.stats.data;
  const live = entities?.ok && entities.kind === "google_keyword_metrics" ? entities : null;

  let findings: readonly StatsFinding[];
  let skipped: readonly { check: string; reason: string }[];
  let judged: string;
  if (live) {
    // The Stats page's own rules, over the live keyword rows, with the campaign's own targets.
    const advice = buildStatsAdvice({
      summary: { window: s.window, totals: s.totals, derived: s.derived, coverage: s.coverage, comparison: s.comparison, series: s.series },
      keywords: live.rows.map((r) => ({ text: r.text, matchType: r.matchType ?? "", impressions: r.raw.impressions, clicks: r.raw.clicks, costMicros: r.raw.costMicros, conversions: r.raw.conversions })),
      objective: live.targets.objective,
      targetCostMicros: live.targets.targetCostMicros,
      targetRoas: live.targets.targetRoas,
      budgetDailyMicros: live.targets.budgetDailyMicros,
      currencyCode: s.currencyCode,
    });
    findings = advice.findings;
    skipped = advice.skipped;
    judged = `Judged with AutoAds AI's Stats rules over the live keyword figures (${live.window.from} to ${live.window.to}, ${live.rows.length} keywords), against the campaign's saved Stats for the same window.`;
  } else if (k.recommendations.status === "ok") {
    // The findings the Stats page itself shows for this window.
    findings = k.recommendations.data.findings;
    skipped = k.recommendations.data.skipped;
    judged = `Judged with AutoAds AI's Stats rules over the saved Stats (${s.window.label}, the ${s.keywords.length} highest-spend keywords)${entities && !entities.ok ? ` — the live keyword read failed: ${entities.reason}` : ""}.`;
  } else {
    return [`UNAVAILABLE — ${k.recommendations.status === "unavailable" ? k.recommendations.reason : "not included"}`];
  }

  const scoped = findings.filter((x) => (plan.entity === "keyword" ? x.grain === "keyword" : true));
  const lines = [judged, `Items needing attention: ${scoped.length}.`];
  if (scoped.length === 0) lines.push("- None crossed AutoAds AI's attention rules for this window.");
  lines.push(...findingLines(scoped));
  if (skipped.length) lines.push("Not judged:", ...skipped.slice(0, 6).map((x) => `- ${x.check} — ${x.reason}`));
  return lines;
}

// ── Meta ────────────────────────────────────────────────────────────────────

function metaValue(r: MetaObjectPerformance, metric: MetricKey): number | null {
  switch (metric) {
    case "clicks":
      return r.clicks;
    case "impressions":
      return r.impressions;
    case "cost":
      return r.spendMicros;
    case "conversions":
      return r.purchases;
    case "ctr":
      return r.ctr;
    case "cpc":
      return r.cpcMicros;
    case "cpa":
      return r.cpaMicros;
    case "roas":
      return r.roas;
    default:
      return null;
  }
}

const META_OBJECT_METRICS: readonly MetricKey[] = ["clicks", "impressions", "cost", "conversions", "ctr", "cpc", "cpa", "roas"];

function metaSource(k: MetaCampaignKnowledge): string {
  if (k.stats.status !== "ok") return "";
  const v = k.stats.data;
  return `Source: AutoAds AI's saved Meta Insights, ${v.since ?? "?"} to ${v.until ?? "?"} (${v.days} days), last refreshed ${f.date(v.fetchedAt)}${v.stale ? " — more than a day old" : ""}.`;
}

function metaRankingLines(k: MetaCampaignKnowledge, plan: RetrievalPlan): string[] {
  if (k.stats.status !== "ok") return [k.stats.status === "unavailable" ? `UNAVAILABLE — ${k.stats.reason}` : "NOT INCLUDED"];
  const v = k.stats.data;
  if (v.state !== "ready") return [`${metaSource(k)}`, "No Meta figures have been saved for this campaign yet — refresh Stats on the campaign page first."];
  const rows = plan.entity === "ad_set" ? v.adSets : v.ads;
  const noun = plan.entity === "ad_set" ? "Ad set" : "Ad";
  const lines = [metaSource(k)];
  if (plan.metric && !META_OBJECT_METRICS.includes(plan.metric)) {
    lines.push(`${METRIC_LABEL[plan.metric]} is not available per ${noun.toLowerCase()} — Meta reports it for the campaign as a whole (see the campaign figures).`);
  }
  const metric = rankMetric(plan, rows, metaValue, META_OBJECT_METRICS);
  const { ranked, unranked } = rankRows(rows, (r) => metaValue(r, metric), (r) => r.name ?? "", plan.order);
  lines.push(
    `${noun}s with saved figures in this window: ${rows.length}.`,
    `Ranked by ${METRIC_LABEL[metric]}, ${plan.order === "top" ? "highest" : "lowest"} first — this order is final.${unranked ? ` ${unranked} had no ${METRIC_LABEL[metric]} value and are not ranked.` : ""}`,
    ...table(
      ["#", noun, ...(plan.entity === "ad" ? ["Ad set"] : []), "Spend", "Impressions", "Clicks", "CTR", "CPC", "Purchases", "Cost/purchase", "ROAS"],
      ranked.slice(0, plan.limit).map((r, i) => [
        String(i + 1),
        r.name ? quoted(r.name) : `${noun} ${i + 1}`,
        ...(plan.entity === "ad" ? [r.parentName ? quoted(r.parentName) : DASH] : []),
        cellMoney(r.spendMicros, v.currencyCode),
        cellCount(r.impressions),
        cellCount(r.clicks),
        cellPct(r.ctr),
        cellMoney(r.cpcMicros, v.currencyCode),
        cellCount(r.purchases),
        cellMoney(r.cpaMicros, v.currencyCode),
        cellMultiple(r.roas),
      ]),
    ),
  );
  return lines;
}

function metaAttentionLines(k: MetaCampaignKnowledge): string[] {
  const lines: string[] = [];
  if (k.recommendations.status !== "ok") {
    lines.push(`Recommendations: UNAVAILABLE — ${k.recommendations.status === "unavailable" ? k.recommendations.reason : "not included"}`);
  } else {
    const r = k.recommendations.data;
    const attention = (r.analysis?.indicators ?? []).filter((i) => i.tone === "needs_attention");
    lines.push(`From AutoAds AI's stored Meta analysis${r.analysis?.generatedAt ? ` of ${f.date(r.analysis.generatedAt)}` : ""}:`);
    lines.push(attention.length ? attention.map((i) => `- Needs attention: ${i.text}`).join("\n") : "- The stored analysis flags nothing as needing attention.");
    const open = r.items.filter((i) => i.status === "pending");
    lines.push(`Open recommendations: ${open.length}`);
    for (const i of open) lines.push(`- ${i.title} (${f.words(i.type)}, confidence ${i.confidence}) — ${i.rationale}`);
    for (const x of r.analysis?.skipped ?? []) lines.push(`- Not judged: ${f.words(x.rule)} — ${x.reason}`);
  }
  return lines;
}

function metaTrendLines(k: MetaCampaignKnowledge): string[] {
  if (k.stats.status !== "ok" || k.stats.data.state !== "ready") return ["No saved daily Meta figures for this window."];
  const v = k.stats.data;
  return [
    metaSource(k),
    "Daily figures saved (spend and clicks only — Meta's daily impressions are not kept per day here). A day with no row is shown as —, not zero.",
    ...table(["Date", "Spend", "Clicks"], v.trend.map((d) => [d.dateKey, cellMoney(d.spendMicros, v.currencyCode), cellCount(d.clicks)])),
  ];
}

function metaPerformanceLines(k: MetaCampaignKnowledge): string[] {
  if (k.stats.status !== "ok") return [k.stats.status === "unavailable" ? `UNAVAILABLE — ${k.stats.reason}` : "NOT INCLUDED"];
  const v = k.stats.data;
  if (v.state !== "ready") return ["No Meta figures have been saved for this campaign yet — refresh Stats on the campaign page first."];
  return [
    metaSource(k),
    ...v.tiles.map((t) => {
      const value =
        t.value === null
          ? `not available (${t.reason ?? "not measured"})`
          : t.kind === "money"
            ? f.micros(t.value, v.currencyCode)
            : t.kind === "percent"
              ? f.percent(t.value)
              : t.kind === "multiple"
                ? `${t.value.toFixed(2)}x`
                : f.count(t.value);
      return `${t.label}: ${value}`;
    }),
  ];
}

// ── Meta: per-object daily trends and a named day (saved daily rows) ───────

const LEVEL_NOUN = { campaign: "Campaign", adset: "Ad set", ad: "Ad" } as const;

function metaDailySource(o: Extract<MetaDailyOutcome, { ok: true }>): string {
  return `Source: AutoAds AI's saved Meta Insights daily figures, ${o.since === o.until ? o.since : `${o.since} to ${o.until}`}, last refreshed ${f.date(o.fetchedAt)}.`;
}

function metaDailyLines(o: MetaDailyOutcome): string[] {
  if (!o.ok) return [`UNAVAILABLE — ${o.reason}`];
  const cur = o.currencyCode;
  if (o.rows.length === 0) {
    return [metaDailySource(o), `No ${LEVEL_NOUN[o.level].toLowerCase()} figures were saved for ${o.date ?? "these days"} — Meta returns no row for a day with no delivery, so this is "no delivery reported", not zero.`];
  }
  const derivedCells = (t: (typeof o.rows)[number]["totals"]) => {
    const d = deriveMetaMetrics(t);
    return [cellMoney(t.spendMicros, cur), cellCount(t.impressions), cellCount(t.clicks), cellPct(d.ctr), cellMoney(d.cpcMicros, cur), cellCount(t.purchases)];
  };
  // A named day at campaign level → key figures.
  if (o.date && o.level === "campaign") {
    const t = o.rows[0].totals;
    const d = deriveMetaMetrics(t);
    return [
      metaDailySource(o),
      `Spend: ${cellMoney(t.spendMicros, cur)}`,
      `Impressions: ${cellCount(t.impressions)}`,
      `Clicks: ${cellCount(t.clicks)}`,
      `CTR: ${cellPct(d.ctr)}`,
      `CPC: ${cellMoney(d.cpcMicros, cur)}`,
      `CPM: ${cellMoney(d.cpmMicros, cur)}`,
      `Purchases: ${cellCount(t.purchases)}`,
      `Cost per purchase: ${cellMoney(d.cpaMicros, cur)}`,
      "Reach is not available for a single saved day (Meta's reach does not add up across days).",
    ];
  }
  const noun = LEVEL_NOUN[o.level];
  const head = ["Date", ...(o.level === "campaign" ? [] : [noun]), "Spend", "Impressions", "Clicks", "CTR", "CPC", "Purchases"];
  const lines = [metaDailySource(o)];
  if (o.omittedObjects) lines.push(`Showing the ${noun.toLowerCase()}s with the most spend; ${o.omittedObjects} more had lower spend and are not listed.`);
  lines.push(
    "A day an object has no row is a day Meta reported no delivery for it (not zero).",
    ...table(
      head,
      o.rows.map((r) => [r.dateKey, ...(o.level === "campaign" ? [] : [r.objectName ? quoted(r.objectName) : DASH]), ...derivedCells(r.totals)]),
    ),
  );
  return lines;
}

/** A named day from the saved Google daily series (the Stats page's own rows). */
function googleDateLines(k: GoogleCampaignKnowledge, plan: RetrievalPlan, now: Date): string[] {
  if (k.stats.status !== "ok" || !plan.date) return [];
  const s = k.stats.data;
  const day = resolveDateSpec(plan.date, now, s.window.timeZone ?? null);
  if (!day) return ["That day has not finished yet, or is not a real date, so there are no figures for it."];
  const row = s.series.find((d) => d.dateKey === day);
  if (!row) return [`${day} is outside the saved window (${s.window.from} to ${s.window.to}), so AutoAds AI has no saved figures for it.`];
  const raw = { impressions: row.impressions, clicks: row.clicks, costMicros: row.costMicros, conversions: row.conversions };
  const noRow = [row.impressions, row.clicks, row.costMicros, row.conversions].every((v) => v === undefined || v === null);
  if (noRow) return [`Source: AutoAds AI's saved Stats, ${day}.`, `No figures were saved for ${day} — Google returned no row for that day (not zero).`];
  const c = s.currencyCode;
  return [
    `Source: AutoAds AI's saved Stats, ${day} — as last refreshed on the Stats page.`,
    `Impressions: ${cellCount(raw.impressions)}`,
    `Clicks: ${cellCount(raw.clicks)}`,
    `Cost: ${cellMoney(raw.costMicros, c)}`,
    `Conversions: ${cellCount(raw.conversions)}`,
  ];
}

// ── Google campaign performance and trend (saved Stats) ────────────────────

function googleSource(k: GoogleCampaignKnowledge): string {
  return k.stats.status === "ok" ? `Source: AutoAds AI's saved Stats, ${k.stats.data.window.label} — as last refreshed on the Stats page.` : "";
}

function googlePerformanceLines(k: GoogleCampaignKnowledge): string[] {
  if (k.stats.status !== "ok") return [k.stats.status === "unavailable" ? `UNAVAILABLE — ${k.stats.reason}` : "NOT INCLUDED"];
  const s = k.stats.data;
  const c = s.currencyCode;
  const lines = [
    googleSource(k),
    `Impressions: ${f.count(s.totals.impressions)}`,
    `Clicks: ${f.count(s.totals.clicks)}`,
    `CTR: ${f.derived(s.derived.ctr, (x) => f.percent(x))}`,
    `Average CPC: ${f.derived(s.derived.averageCpcMicros, (x) => f.micros(x, c))}`,
    `Cost: ${f.micros(s.totals.costMicros, c)}`,
    `Conversions: ${f.count(s.totals.conversions)}`,
    `Cost per conversion: ${f.derived(s.derived.costPerConversionMicros, (x) => f.micros(x, c))}`,
    `Conversion rate: ${f.derived(s.derived.conversionRate, (x) => f.percent(x))}`,
    `CPM: ${f.derived(s.derived.cpmMicros, (x) => f.micros(x, c))}`,
    `ROAS: ${f.derived(s.derived.roas, (x) => `${x.toFixed(2)}x`)}`,
  ];
  if (s.coverageNote) lines.push(`Coverage: ${s.coverageNote}`);
  if (s.comparison) {
    const ch = s.comparison.changes;
    lines.push(
      `Change vs the previous ${s.comparison.window.days} days: impressions ${f.signedPercent(ch.impressions)}, clicks ${f.signedPercent(ch.clicks)}, cost ${f.signedPercent(ch.costMicros)}, conversions ${f.signedPercent(ch.conversions)}`,
    );
  }
  return lines;
}

function googleTrendLines(k: GoogleCampaignKnowledge): string[] {
  if (k.stats.status !== "ok") return [k.stats.status === "unavailable" ? `UNAVAILABLE — ${k.stats.reason}` : "NOT INCLUDED"];
  const s = k.stats.data;
  const lines = [googleSource(k), "Daily figures (a day with no saved row is —, not zero):"];
  lines.push(
    ...table(
      ["Date", "Impressions", "Clicks", "Cost", "Conversions"],
      s.series.map((d) => [d.dateKey, cellCount(d.impressions), cellCount(d.clicks), cellMoney(d.costMicros, s.currencyCode), cellCount(d.conversions)]),
    ),
  );
  if (s.comparison) {
    const ch = s.comparison.changes;
    lines.push(`Change vs the previous ${s.comparison.window.days} days: impressions ${f.signedPercent(ch.impressions)}, clicks ${f.signedPercent(ch.clicks)}, cost ${f.signedPercent(ch.costMicros)}, conversions ${f.signedPercent(ch.conversions)}`);
  }
  return lines;
}

// ── counts ──────────────────────────────────────────────────────────────────

function countLines(input: FocusInput): string[] {
  const { primary, counts } = input;
  if (primary.scope === "google_campaign" && primary.google.status === "ok" && "detail" in primary.google.data) {
    const d = (primary.google.data as GoogleCampaignKnowledge).detail;
    const lines = ["Source: AutoAds AI's saved campaign build (what AutoAds AI created on Google Ads)."];
    lines.push(`Ad groups: ${d.adGroups.length}`, `Ads: ${d.ads.length}`);
    if (counts?.google) {
      lines.push(
        `Keywords sent to Google at launch: ${counts.google.keywordsLaunchable}`,
        `Keywords researched for this campaign (including excluded ones): ${counts.google.keywordsResearched}`,
      );
    } else {
      lines.push(`Keywords saved for this campaign: ${d.keywords.length}${d.keywordsTruncated ? " or more (list capped)" : ""}`);
    }
    for (const g of d.adGroups) lines.push(`- Ad group ${quoted(g.name)}: ${g.keywordCount} keywords`);
    return lines;
  }
  if (primary.scope === "meta_campaign" && primary.meta.status === "ok" && "detail" in primary.meta.data) {
    const lines = ["Source: AutoAds AI's saved campaign build (what AutoAds AI created on Meta)."];
    if (counts?.meta) lines.push(`Ad sets: ${counts.meta.adSets}`, `Ads: ${counts.meta.ads}`);
    else lines.push("Counts could not be read just now.");
    return lines;
  }
  return [];
}

// ── the focus ───────────────────────────────────────────────────────────────

function googleKnowledge(p: AssistantKnowledge): GoogleCampaignKnowledge | null {
  return p.scope === "google_campaign" && p.google.status === "ok" && "detail" in p.google.data ? (p.google.data as GoogleCampaignKnowledge) : null;
}
function metaKnowledge(p: AssistantKnowledge): MetaCampaignKnowledge | null {
  return p.scope === "meta_campaign" && p.meta.status === "ok" && "detail" in p.meta.data ? (p.meta.data as MetaCampaignKnowledge) : null;
}

const ENTITY_WORD: Record<Entity, string> = { campaign: "CAMPAIGN", ad_group: "AD GROUPS", keyword: "KEYWORDS", ad: "ADS", ad_set: "AD SETS" };

export function buildFocus(input: FocusInput): Focus {
  const { plan, primary, entities } = input;
  const sections: { heading: string; lines: string[] }[] = [];
  const suppress = { ...NO_SUPPRESS };
  const g = googleKnowledge(primary);
  const m = metaKnowledge(primary);
  const currency = g && g.stats.status === "ok" ? g.stats.data.currencyCode : null;

  if (plan.intent === "count") {
    const lines = countLines(input);
    if (lines.length) sections.push({ heading: "COUNTS", lines });
  }

  if (g) {
    if (plan.entity === "keyword" && plan.intent === "attention") {
      sections.push({ heading: "KEYWORDS THAT NEED ATTENTION", lines: googleAttentionLines(g, entities, plan) });
      suppress.googleTopKeywords = true;
    } else if (entities && (plan.intent === "ranking" || plan.intent === "performance" || plan.intent === "attention")) {
      if (entities.ok) {
        sections.push({ heading: `${ENTITY_WORD[plan.entity]} BY PERFORMANCE`, lines: googleRankingLines(entities, plan, g, currency) });
        if (plan.intent === "attention") {
          sections[sections.length - 1].lines.push(
            `AutoAds AI has no attention rule for ${plan.entity === "ad" ? "individual ads" : "ad groups"}; the ranking above is the evidence, not a verdict.`,
          );
        }
      } else {
        const fallback = plan.entity === "keyword" ? savedKeywordLines(g, plan) : [];
        sections.push({ heading: `${ENTITY_WORD[plan.entity]} BY PERFORMANCE`, lines: [`Live figures UNAVAILABLE — ${entities.reason}`, ...fallback] });
      }
      if (plan.entity === "keyword") suppress.googleTopKeywords = true;
    } else if (plan.entity === "campaign" && plan.date) {
      sections.push({ heading: "ONE DAY", lines: googleDateLines(g, plan, input.now ?? new Date()) });
    } else if (plan.entity === "campaign" && (plan.intent === "performance" || plan.intent === "general")) {
      if (plan.intent === "performance") sections.push({ heading: "CAMPAIGN PERFORMANCE", lines: googlePerformanceLines(g) });
    } else if (plan.intent === "trend") {
      sections.push({ heading: "TREND", lines: googleTrendLines(g) });
      suppress.googleDaily = true;
    } else if (plan.intent === "attention" && plan.entity === "campaign") {
      sections.push({ heading: "WHAT NEEDS ATTENTION", lines: googleAttentionLines(g, null, { ...plan, entity: "campaign" }) });
    }
  }

  if (m && input.metaDaily) {
    const heading = input.metaDaily.ok && input.metaDaily.date ? "ONE DAY" : `${ENTITY_WORD[plan.entity]} TREND`;
    sections.push({ heading, lines: metaDailyLines(input.metaDaily) });
    suppress.metaTrend = true;
    if (plan.entity === "ad" || plan.entity === "ad_set") suppress.metaObjects = true;
  } else if (m) {
    if ((plan.entity === "ad" || plan.entity === "ad_set") && (plan.intent === "ranking" || plan.intent === "performance" || plan.intent === "list")) {
      sections.push({ heading: `${ENTITY_WORD[plan.entity]} BY PERFORMANCE`, lines: metaRankingLines(m, plan) });
      suppress.metaObjects = true;
    } else if (plan.intent === "attention") {
      sections.push({ heading: "WHAT NEEDS ATTENTION", lines: metaAttentionLines(m) });
      if (plan.entity === "ad" || plan.entity === "ad_set") sections.push({ heading: `${ENTITY_WORD[plan.entity]} BY PERFORMANCE`, lines: metaRankingLines(m, { ...plan, order: "bottom" }) });
    } else if (plan.intent === "trend") {
      sections.push({ heading: "TREND", lines: metaTrendLines(m) });
      suppress.metaTrend = true;
    } else if (plan.entity === "campaign" && plan.intent === "performance") {
      sections.push({ heading: "CAMPAIGN PERFORMANCE", lines: metaPerformanceLines(m) });
    }
  }

  if (sections.length === 0) return { text: "", included: [], suppress, live: false };
  if (plan.windowNote) sections[0].lines.unshift(`Window note: ${plan.windowNote}`);
  const text = sections.map((s) => [`## FOCUS — ${s.heading}`, ...s.lines].join("\n")).join("\n\n");
  return {
    text,
    included: sections.map((s) => `FOCUS — ${s.heading}`),
    suppress,
    live: Boolean(entities?.ok),
  };
}

// ── follow-ups — derived from the plan, no read and no model ───────────────

export function followUpsFor(plan: RetrievalPlan, context: AssistantContext, asked: readonly string[]): string[] {
  const seen = new Set(asked.map((q) => q.trim().toLowerCase()));
  let pool: string[];
  if (context.campaign && context.platform === "google") {
    const byEntity: Record<Entity, string[]> = {
      keyword:
        plan.intent === "attention"
          ? ["Which keywords get the most clicks?", "Which ad group is performing best?", "What do the recommendations say?"]
          : ["Which keywords need attention?", "Which ad group is performing best?", "How has this campaign trended over the last 30 days?"],
      ad_group: ["Which keywords get the most clicks?", "Which ads get the most impressions?", "Which keywords need attention?"],
      ad: ["Which ad group is performing best?", "Which keywords get the most clicks?", "How is this campaign performing?"],
      ad_set: ["How is this campaign performing?"],
      campaign:
        plan.intent === "trend"
          ? ["Which keywords get the most clicks?", "Which keywords need attention?", "What do the recommendations say?"]
          : plan.intent === "count"
            ? ["Which keywords get the most clicks?", "Which ad group is performing best?", "How is this campaign performing?"]
            : ["Which keywords need attention?", "How has this campaign trended over the last 30 days?", "Which ad group is performing best?"],
    };
    pool = byEntity[plan.entity];
  } else if (context.campaign && context.platform === "meta") {
    pool =
      plan.entity === "ad" || plan.entity === "ad_set"
        ? ["How is this campaign performing?", "What needs attention in this campaign?", "How has spend trended over the last 7 days?"]
        : plan.intent === "trend"
          ? ["Which ad gets the most impressions?", "What needs attention in this campaign?", "Which ad set performs better?"]
          : ["Which ad gets the most impressions?", "What needs attention in this campaign?", "How has spend trended over the last 7 days?"];
  } else {
    pool = ["Which campaign needs my attention right now?", "Compare my Google Ads and Meta campaigns.", "How is this business doing overall?"];
  }
  return pool.filter((q) => !seen.has(q.toLowerCase())).slice(0, 3);
}

// ── how the answer should be shaped — per question, never one format ───────

export function answerFormatFor(plan: RetrievalPlan, focus: Focus): string {
  const has = focus.text !== "";
  const source = "Finish with one line starting \"Source:\" that repeats the source and dates given in the FOCUS block (no times of day).";
  switch (plan.intent) {
    case "count":
      return "Answer in one or two sentences with the count(s) from FOCUS — COUNTS. No table. " + source;
    case "ranking":
    case "list":
      return has
        ? `One sentence naming the leader and its figure. Then a markdown table copied from the FOCUS table — same columns, same order, at most ${plan.limit} rows; you may drop columns that are all "—". Then **What this shows**: at most two bullets, each citing the figures it rests on. Then **Recommended** only if the facts list a finding or recommendation for these items (with its evidence, marked advisory). ${source}`
        : "Say plainly which figures are not available for this, and why, using the facts.";
    case "attention":
      return has
        ? `One sentence saying how many items need attention. Then one bullet per item: **name** — the problem, its evidence figures, and the suggested action, exactly as FOCUS gives them. If none, say so and list what was not judged. Never add an item or a threshold that FOCUS does not state. ${source}`
        : "Answer from the recommendations in the facts; each point with its evidence.";
    case "performance":
      return has
        ? `One-sentence verdict first. Then the key figures as "Label: value" lines (one per line, copied from FOCUS). Then **What this shows**: at most three bullets on the changes vs the previous period, each with its figure. Then **Recommended** only if the facts list a recommendation or finding (with its evidence, marked advisory). ${source}`
        : "Answer with the saved figures in the facts, as \"Label: value\" lines after a one-sentence verdict.";
    case "trend":
      return `One sentence on the direction, citing the change vs the previous period (or, for one named day, that day's key figures as "Label: value" lines). If the rows cover 14 days or fewer, a table of the daily rows copied from FOCUS; otherwise two or three bullets naming the notable days with their figures. Then **What this shows** in at most two bullets. ${source}`;
    case "recommendation":
      return "Use short sections with bold labels: **Recommended** (each item with the evidence figures beside it and that it is advisory) and **Not judged** (what could not be checked and why), only as the facts provide them.";
    case "diagnosis":
      return "Lead with the most likely cause the facts support, in one sentence. Then bullets of evidence (figures, statuses, errors) from the facts. Say what is not known.";
    default:
      return "Answer directly in a short paragraph or a few bullets, using only the facts.";
  }
}
