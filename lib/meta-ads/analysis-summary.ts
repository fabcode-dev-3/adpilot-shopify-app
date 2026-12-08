import { createHash } from "node:crypto";
import type { MetaStatsView } from "./stats-view";
import type { MetaAnalysis } from "./analysis";

// ─────────────────────────────────────────────────────────────────────────────
// THE AI CAMPAIGN SUMMARY — prose over a FIXED FACT SHEET. **PURE** (the model
// call is the caller's; everything that decides what the model may say is here).
//
// Deterministic code decides what is true; the model only puts it in words.
// Three boundaries, each ENFORCED on the reply rather than only asked for:
//
//   1. NO NUMBER THE SHEET DOES NOT CONTAIN. Every number in the reply must be
//      one of the sheet's own tokens, or the reply is refused.
//   2. NO RECOMMENDATION. The reply may describe, never advise — wording that
//      proposes an action is refused. Recommendations come only from the rules.
//   3. A REFUSED OR FAILED REPLY FALLS BACK to a fixed template built from the
//      same sheet. The page never shows model text that failed a check.
// ─────────────────────────────────────────────────────────────────────────────

export interface FactSheet {
  window: string;
  currency: string | null;
  facts: { label: string; value: string }[];
  indicators: string[];
  caveats: string[];
}

function plainMoney(micros: number): string {
  return (micros / 1_000_000).toFixed(2);
}

function plainValue(kind: string, value: number): string {
  switch (kind) {
    case "money":
      return plainMoney(value);
    case "percent":
      return `${(value * 100).toFixed(2)}%`;
    case "multiple":
      return value.toFixed(2);
    default:
      return String(Math.round(value));
  }
}

/** The ONLY facts the model is given — the saved 7-day view and the rules' own indicators. */
export function buildFactSheet(view: MetaStatsView, analysis: MetaAnalysis): FactSheet {
  return {
    window: view.since && view.until ? `${view.since} to ${view.until}` : "no window",
    currency: view.currencyCode,
    facts: view.tiles
      .filter((tile) => tile.value !== null)
      .map((tile) => ({ label: tile.label, value: plainValue(tile.kind, tile.value as number) })),
    indicators: analysis.indicators.map((i) => i.text),
    caveats: analysis.caveats,
  };
}

export function factsFingerprint(sheet: FactSheet): string {
  return createHash("sha256").update(JSON.stringify(sheet)).digest("hex").slice(0, 32);
}

export const SUMMARY_SYSTEM_PROMPT = [
  "You write a short, plain-English summary of one Meta ad campaign's last 7 days for the business that runs it.",
  "Hard rules:",
  "1. Use ONLY the facts provided. Do not state any number that is not written in the facts exactly as given.",
  "2. Do not estimate, round differently, compare with anything not provided, or infer causes.",
  "3. A fact that is not listed was not measured — never describe it as zero.",
  "4. Do not give advice or recommend any action. Describe only.",
  "5. Say 'Meta reports' when describing conversions.",
  "6. Two to four sentences. No headings, no lists.",
  'Reply with JSON only: {"summary": "..."}',
].join("\n");

export function buildSummaryPrompt(sheet: FactSheet): string {
  return [
    `Window: ${sheet.window}`,
    `Currency: ${sheet.currency ?? "not reported"}`,
    "Facts:",
    ...sheet.facts.map((f) => `- ${f.label}: ${f.value}`),
    sheet.indicators.length ? "Observations:" : "",
    ...sheet.indicators.map((i) => `- ${i}`),
    sheet.caveats.length ? "Caveats:" : "",
    ...sheet.caveats.map((c) => `- ${c}`),
  ]
    .filter(Boolean)
    .join("\n");
}

const NUMBER = /\d+(?:[.,]\d+)*/g;
const ADVICE =
  /\b(recommend\w*|should|consider\w*|suggest\w*|increase\w*|decrease\w*|raise|raising|lower(?:ing)?|pause\w*|scal(?:e|ing)|boost\w*|cut(?:ting)?|try|test(?:ing)?)\b/i;
export const MAX_SUMMARY_CHARS = 700;

function allowedNumbers(sheet: FactSheet): Set<string> {
  const text = [sheet.window, ...sheet.facts.map((f) => f.value), ...sheet.indicators, ...sheet.caveats, "7"].join(" ");
  return new Set((text.match(NUMBER) ?? []).map((n) => n.replace(/,/g, "")));
}

export type SummaryCheck = { ok: true; summary: string } | { ok: false; reason: string };

/** Enforce the fact boundary on a reply. */
export function checkSummaryReply(raw: unknown, sheet: FactSheet): SummaryCheck {
  const summary = raw !== null && typeof raw === "object" ? (raw as { summary?: unknown }).summary : undefined;
  if (typeof summary !== "string" || summary.trim().length === 0) return { ok: false, reason: "no summary in the reply" };
  const text = summary.trim();
  if (text.length > MAX_SUMMARY_CHARS) return { ok: false, reason: "the summary was too long" };
  if (ADVICE.test(text)) return { ok: false, reason: "the summary gave advice, which only the rules may do" };
  const allowed = allowedNumbers(sheet);
  for (const n of text.match(NUMBER) ?? []) {
    if (!allowed.has(n.replace(/,/g, ""))) return { ok: false, reason: `the summary stated a number (${n}) not in the facts` };
  }
  return { ok: true, summary: text };
}

/** The fixed template, from the same sheet. Always true to the facts. */
export function fallbackSummary(sheet: FactSheet): string {
  if (sheet.facts.length === 0) {
    return sheet.caveats[0] ?? "No figures have been read from Meta for this window yet.";
  }
  const get = (label: string) => sheet.facts.find((f) => f.label === label)?.value;
  const parts: string[] = [];
  const spend = get("Spend");
  if (spend) parts.push(`spend ${spend}${sheet.currency ? ` ${sheet.currency}` : ""}`);
  const impressions = get("Impressions");
  if (impressions) parts.push(`${impressions} impressions`);
  const clicks = get("Clicks");
  const ctr = get("CTR");
  if (clicks) parts.push(`${clicks} clicks${ctr ? ` (${ctr} click-through)` : ""}`);
  const conversions = get("Conversions");
  parts.push(conversions ? `${conversions} Meta-reported conversions` : "no Meta-reported conversions");
  return `From ${sheet.window}, this campaign had ${parts.join(", ")}.`;
}
