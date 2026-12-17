import type { ExistingFactsResult, ExistingHeaderResult, ExistingListResult } from "../../campaigns/existing-reads";
import type { ExistingCampaignMetrics } from "../../campaigns/existing-metrics";

// ─────────────────────────────────────────────────────────────────────────────
// THE FACT SHEET FOR A CAMPAIGN THAT ALREADY EXISTS ON THE AD ACCOUNT. **PURE.**
//
// The ONLY business facts the model sees for such a campaign. Everything was read
// LIVE for this question and nothing is saved — the sheet says so, because the
// shared prompt otherwise tells the model statuses are "as last confirmed".
//
//   · NAMES, NEVER IDS. The platform campaign id is never rendered.
//   · ABSENT IS NEVER ZERO. A figure the platform did not report reads "not
//     reported"; a part that could not be read is UNAVAILABLE with its reason.
//   · A FAILED READ IS NEVER A FINDING. Nothing here turns a failure into "no
//     data" or "no problems".
//   · RECOMMENDATIONS are only the rule-based findings (advice, never applied).
//     For Google none are produced — the campaign's objective is unknown, and
//     which metric to judge depends on it — and the sheet says that.
//
// Relative imports only (jiti), type-only on the reads module: this file loads no
// platform code.
// ─────────────────────────────────────────────────────────────────────────────

export interface ExternalFactSheet {
  text: string;
  included: string[];
  truncated: boolean;
}

export const MAX_EXTERNAL_SHEET_CHARS = 24_000;
const MAX_DAILY_ROWS = 31;
const MAX_BREAKDOWN_ROWS = 15;

const NR = "not reported";

function money(micros: number | null, currency: string | null): string {
  return micros === null ? NR : `${(micros / 1_000_000).toFixed(2)}${currency ? ` ${currency}` : ""}`;
}
const count = (n: number | null) => (n === null ? NR : String(Math.round(n)));
const pct = (r: number | null) => (r === null ? NR : `${(r * 100).toFixed(2)}%`);
const mult = (r: number | null) => (r === null ? NR : r.toFixed(2));
const conv = (n: number | null) => (n === null ? NR : String(Math.round(n * 100) / 100));
const words = (s: string | null) => (s ? s.replace(/_/g, " ").toLowerCase() : "not reported");

function figures(m: ExistingCampaignMetrics, currency: string | null, platform: "google" | "meta"): string[] {
  return [
    `Spend: ${money(m.spendMicros, currency)}`,
    `Impressions: ${count(m.impressions)}`,
    `Clicks: ${count(m.clicks)}`,
    `CTR: ${pct(m.ctr)}`,
    `CPC: ${money(m.cpcMicros, currency)}`,
    `${platform === "google" ? "Conversions (Google-reported)" : "Purchases (Meta-reported)"}: ${conv(m.conversions)}`,
    `Cost per ${platform === "google" ? "conversion" : "purchase"}: ${money(m.costPerConversionMicros, currency)}`,
    `${platform === "google" ? "Conversion value ÷ spend" : "ROAS"}: ${mult(m.roas)}`,
  ];
}

export function buildExternalFactSheet(input: {
  platform: "google" | "meta";
  header: ExistingHeaderResult;
  facts: ExistingFactsResult | null;
  now: Date;
}): ExternalFactSheet {
  const { platform, header, facts, now } = input;
  const platformName = platform === "google" ? "Google Ads" : "Meta";
  const included: string[] = [];
  const out: string[] = [
    `Data as of ${now.toISOString().slice(0, 10)}. Everything below was read LIVE from ${platformName} just now, for this question, for a campaign that already exists on the connected ad account and was NOT created in AutoAds AI. AutoAds AI did not save any of it, and its status is as ${platformName} reports it right now.`,
  ];

  // ── the campaign ──
  out.push("", "## CAMPAIGN");
  if (!header.ok) {
    out.push(`UNAVAILABLE — ${header.message}`);
  } else {
    const h = header.header;
    included.push("Campaign");
    out.push(
      `Name: ${h.name}`,
      `Platform: ${platformName}`,
      `Status: ${words(h.status)}`,
      `${platform === "google" ? "Type" : "Objective"}: ${words(h.typeLabel)}`,
      `Daily budget: ${
        h.dailyBudgetMicros !== null
          ? `${money(h.dailyBudgetMicros, h.currencyCode)}${h.budgetShared ? " (a budget shared with other campaigns)" : ""}`
          : platform === "meta"
            ? "not set at campaign level (it may be set on the ad sets) — not reported here"
            : NR
      }`,
    );
  }

  const currency = header.ok ? header.header.currencyCode : null;

  // ── the figures ──
  if (!facts) {
    out.push("", "## FIGURES", "UNAVAILABLE — the figures could not be read just now.");
  } else if (!facts.ok) {
    out.push("", "## FIGURES", `UNAVAILABLE — ${facts.message}`);
  } else {
    const f = facts.facts;
    out.push("", `## FIGURES — ${f.windowLabel}`);
    included.push("Figures");
    out.push(...figures(f.totals, currency, platform));
    out.push("A figure marked 'not reported' was not reported for this window — it is not zero.");

    if (f.series.length > 0) {
      included.push("Daily figures");
      out.push("", "## DAILY (date | spend | clicks | conversions)");
      for (const d of f.series.slice(-MAX_DAILY_ROWS)) {
        out.push(`${d.dateKey} | ${money(d.costMicros, currency)} | ${count(d.clicks)} | ${conv(d.conversions)}`);
      }
      out.push("A day that is not listed had no figures reported — it is not a day of zero spend.");
    }

    out.push("", `## ${f.breakdownLabel.toUpperCase()} (ranked by spend; ${f.breakdownLabel === "Ad groups" ? "ad groups" : "ad sets"} with no delivery are not listed)`);
    if (f.breakdown.length === 0) {
      out.push(`No ${f.breakdownLabel.toLowerCase()} reported delivery in this window.`);
    } else {
      included.push(f.breakdownLabel);
      out.push(`(name | spend | impressions | clicks | CTR | ${platform === "google" ? "conversions" : "purchases"} | cost per ${platform === "google" ? "conversion" : "purchase"})`);
      for (const r of f.breakdown.slice(0, MAX_BREAKDOWN_ROWS)) {
        const m = r.metrics;
        out.push(
          `${r.name} | ${money(m.spendMicros, currency)} | ${count(m.impressions)} | ${count(m.clicks)} | ${pct(m.ctr)} | ${conv(m.conversions)} | ${money(m.costPerConversionMicros, currency)}`,
        );
      }
      if (f.breakdown.length > MAX_BREAKDOWN_ROWS) out.push(`(${f.breakdown.length - MAX_BREAKDOWN_ROWS} more not shown)`);
    }

    for (const e of f.errors) out.push("", `NOT INCLUDED — ${e}`);

    // ── recommendations ──
    out.push("", "## RECOMMENDATIONS (advice only — AutoAds AI has applied nothing)");
    if (!f.report) {
      out.push(
        "No rule-based recommendations were run for this campaign: which figure to judge depends on the campaign's objective, which AutoAds AI does not know for a campaign it did not create.",
      );
    } else {
      included.push("Recommendations");
      const r = f.report;
      for (const c of r.caveats) out.push(`Caveat: ${c}`);
      for (const i of r.indicators) out.push(`${i.tone === "working_well" ? "Working well" : "Needs attention"}: ${i.text}`);
      if (r.findings.length === 0) out.push("No rule met its threshold. That is not the same as everything being fine.");
      for (const x of r.findings) {
        out.push(`- ${x.title}: ${x.reason} ${x.suggestedAction}`);
      }
      for (const s of r.skipped) out.push(`Not checked — ${s.check}: ${s.reason}`);
      for (const a of r.assumptions) out.push(`Assumption: ${a}`);
    }
  }

  let text = out.join("\n");
  let truncated = false;
  if (text.length > MAX_EXTERNAL_SHEET_CHARS) {
    text = `${text.slice(0, MAX_EXTERNAL_SHEET_CHARS)}\n…(the rest was left out to keep this short)`;
    truncated = true;
  }
  return { text, included, truncated };
}

/** How this answer should be shaped. One short rule set — the question decides the rest. */
export const EXTERNAL_ANSWER_FORMAT = [
  "This is a campaign that already exists on the ad account and was not created in AutoAds AI; its figures were read live for this question.",
  "Lead with the direct answer. Copy numbers exactly as written; do not compute new ones.",
  "Recommendations come ONLY from the RECOMMENDATIONS section, and are advice — say that, and that AutoAds AI has applied nothing. If that section says none were run, say so plainly rather than inventing any.",
  "If a figure is 'not reported', or a part is UNAVAILABLE, say AutoAds AI does not have it and why.",
  "End with one source line: which platform, that it was read live just now, and the window it covers.",
].join("\n");

/** An action request about an existing campaign is refused here — it is handled by the controls, behind their own confirmation. */
export const EXTERNAL_ACTION_REFUSED =
  "I can't change an existing campaign from the chat. To pause it, resume it or change its daily budget, use the controls on its row in Campaigns → “Already on your ad accounts” — each one asks you to confirm first. Nothing was changed.";

// ── the whole ad account, for "what campaigns do I have?" ────────────────────
//
// A SECTION appended to the ordinary fact sheet (never a sheet of its own): the
// campaigns that already exist on the connected ad account(s), read live. Names,
// never ids. A platform that could not be read is UNAVAILABLE with its reason —
// never an empty list, never "none".

const MAX_LIST_ROWS = 25;

export interface ExistingListSection {
  text: string;
  included: string[];
  /** True when at least one row of live figures was rendered (so the answer must not be stored). */
  hasLiveRows: boolean;
}

export function buildExistingListSection(input: {
  google: ExistingListResult | null;
  meta: ExistingListResult | null;
  now: Date;
}): ExistingListSection {
  const out: string[] = [
    "",
    "## EXISTING CAMPAIGNS ON THE CONNECTED AD ACCOUNT(S)",
    `Read LIVE just now for this question (${input.now.toISOString().slice(0, 10)}). AutoAds AI did not save any of it, and the statuses and figures below are as the platform reports them right now — unlike the saved AutoAds AI sections elsewhere in these facts. A campaign marked 'created in AutoAds AI: yes' is also described in the saved sections; do not count it twice.`,
  ];
  const included: string[] = [];
  let hasLiveRows = false;

  for (const [platform, result] of [
    ["Google Ads", input.google],
    ["Meta", input.meta],
  ] as const) {
    if (result === null) continue;
    out.push("", `### ${platform}`);
    if (!result.ok) {
      out.push(`UNAVAILABLE — ${result.message} That is not the same as having no campaigns.`);
      continue;
    }
    included.push(`${platform} existing campaigns`);
    if (result.rows.length === 0) {
      out.push("This ad account has no active or paused campaigns.");
      continue;
    }
    hasLiveRows = true;
    out.push(
      `Window for the figures: the last ${result.windowDays} days. (name | created in AutoAds AI | status | type or objective | daily budget | spend | impressions | clicks | conversions or purchases)`,
    );
    for (const row of result.rows.slice(0, MAX_LIST_ROWS)) {
      const m = row.metrics;
      out.push(
        [
          row.name,
          row.managedByAdsPilot ? "yes" : "no",
          words(row.status),
          words(row.typeLabel),
          money(row.dailyBudgetMicros, result.currencyCode),
          m ? money(m.spendMicros, result.currencyCode) : "no delivery reported in this window",
          m ? count(m.impressions) : NR,
          m ? count(m.clicks) : NR,
          m ? conv(m.conversions) : NR,
        ].join(" | "),
      );
    }
    if (result.rows.length > MAX_LIST_ROWS) out.push(`(${result.rows.length - MAX_LIST_ROWS} more not shown)`);
    if (result.truncated) out.push("The platform returned only its first page of campaigns; there may be more.");
    if (result.metricsError) out.push(`NOT INCLUDED — the figures could not be read: ${result.metricsError}`);
    out.push("'not reported' or 'no delivery reported' means the platform returned no figure — it is not zero.");
  }
  return { text: out.join("\n"), included, hasLiveRows };
}

/** How to shape an answer that lists existing campaigns. */
export const EXISTING_LIST_ANSWER_FORMAT = [
  "The facts include the campaigns that already exist on the connected ad account(s), read live. Include them when the question is about the user's campaigns, not only the ones built in AutoAds AI.",
  "When listing campaigns across both, use a table: name, platform, status, daily budget, spend. Copy the values exactly; do not add or compute totals.",
  "Say which campaigns were created in AutoAds AI and which were not, and that the existing ones were read live and are not saved by AutoAds AI.",
].join("\n");
