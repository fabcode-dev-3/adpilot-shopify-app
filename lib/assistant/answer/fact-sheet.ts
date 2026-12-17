import { describeContext, type AssistantContext } from "../context";
import { minorUnitExponent } from "../../meta-ads/budget";
import { META_ADS_ENABLED } from "../../ui/features";
import type { Derived } from "../../google-ads/stats/derived";
import { asksFor, wants, type QuestionAnalysis } from "./question";
import type {
  AssistantKnowledge,
  GoogleCampaignKnowledge,
  GoogleOverview,
  MetaCampaignKnowledge,
  MetaOverview,
  Section,
  ShopifyKnowledge,
  StoreGrounding,
} from "../knowledge/types";

// ─────────────────────────────────────────────────────────────────────────────
// THE FACT SHEET — the ONLY business facts the model is given. Pure.
//
// Deterministic code decides what is true; the model only puts it in words
// (the `analysis-summary.ts` rule, extended from one campaign's tiles to the
// assistant's whole retrieved knowledge). Three properties:
//
//   1. RELEVANT, NOT EVERYTHING. What is rendered follows the question's
//      topics (`question.ts`): the full keyword list only for a keyword
//      question, the daily series only for a trend question, the other platform
//      only on an explicit cross-platform ask.
//   2. ABSENCE IS STATED. A section that could not be read says UNAVAILABLE
//      with its reason; one outside the question's scope says NOT INCLUDED. The
//      model is told to repeat that rather than guess — "a fact that is not
//      listed was not measured".
//   3. NO INTERNAL IDENTIFIERS. Names, never ids: no workspace / campaign / ad
//      set / ad / pipeline id, no platform object id, no storage path. Error
//      codes are rendered as words. The text of this sheet is also the source
//      of every number the reply may contain (`grounding.ts`).
// ─────────────────────────────────────────────────────────────────────────────

export const MAX_FACT_SHEET_CHARS = 30_000;
const DEFAULT_KEYWORDS_SHOWN = 25;

export interface FactSheetInput {
  primary: AssistantKnowledge;
  /** The workspace overview, retrieved ONLY for an explicit cross-platform ask on a campaign page. */
  overview: AssistantKnowledge | null;
  context: AssistantContext;
  analysis: QuestionAnalysis;
  now: Date;
  /**
   * The focused facts for THIS question (`intel/focus.ts`), rendered first. Its
   * `suppress` drops main-sheet blocks it replaces, so the same figure never
   * appears twice from two sources or windows.
   */
  focus?: { text: string; included: string[]; live: boolean; suppress: Suppress };
}

type Suppress = { googleTopKeywords: boolean; googleDaily: boolean; metaTrend: boolean; metaObjects: boolean };
const KEEP: Suppress = { googleTopKeywords: false, googleDaily: false, metaTrend: false, metaObjects: false };

export interface FactSheet {
  text: string;
  /** Headings of the sections rendered with data — what the answer can draw on. */
  included: string[];
  truncated: boolean;
}

// ── formatting ──────────────────────────────────────────────────────────────

/** A stored row may predate a field; a missing value renders as "not recorded", never a crash. */
function upper(value: string | null | undefined): string {
  return value ? value.toUpperCase() : "type not recorded";
}

function words(code: string | null | undefined): string {
  return code ? code.replace(/[_-]+/g, " ").trim() : "none";
}

function date(iso: string | null | undefined): string {
  return iso ? iso.slice(0, 10) : "not recorded";
}

function micros(value: number | null | undefined, currency: string | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "not recorded";
  return `${(value / 1_000_000).toFixed(2)} ${currency ?? "(account currency)"}`;
}

function minorUnits(value: number | null | undefined, currency: string | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "not recorded";
  if (!currency) return `${value} (minor units, currency not recorded)`;
  try {
    const exponent = minorUnitExponent(currency);
    return `${(value / 10 ** exponent).toFixed(exponent)} ${currency}`;
  } catch {
    return `${value} (minor units of ${currency})`;
  }
}

function count(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? String(Math.round(value * 100) / 100) : "not recorded";
}

function percent(ratio: number | null | undefined): string {
  return typeof ratio === "number" && Number.isFinite(ratio) ? `${(ratio * 100).toFixed(2)}%` : "not recorded";
}

function derived(d: Derived | undefined, render: (v: number) => string): string {
  if (!d) return "not recorded";
  return d.value === null ? `not available (${d.reason ?? "not measured"})` : render(d.value);
}

function signedPercent(d: Derived | undefined): string {
  return derived(d, (v) => `${v >= 0 ? "+" : ""}${(v * 100).toFixed(2)}%`);
}

function statusLine(status: string, confirmedAt: string | null): string {
  return `${words(status)} (as last confirmed ${confirmedAt ? `on ${date(confirmedAt)}` : "— no confirmation recorded"}; not a live read)`;
}

function absent(section: Exclude<Section<unknown>, { status: "ok" }>): string {
  return section.status === "unavailable" ? `UNAVAILABLE — ${section.reason}` : `NOT INCLUDED — ${section.reason}`;
}

/** The same renderers, for the focused facts (`intel/focus.ts`), so a number prints identically in both. */
export const factFormat = { words, date, micros, minorUnits, count, percent, derived, signedPercent, statusLine } as const;

// ── sections ────────────────────────────────────────────────────────────────

function storeLines(store: StoreGrounding, analysis: QuestionAnalysis): string[] {
  const lines = [
    `Store name: ${store.storeName ?? "not recorded"}`,
    `Store website: ${store.storeUrl ?? "not recorded"}`,
    `Niche: ${store.niche ?? "not recorded"}`,
    `Brand tone: ${store.brandTone ?? "not recorded"}`,
    `Brand voice: ${store.brandVoice ?? "not recorded"}`,
    `Target audience: ${store.targetAudience ?? "not recorded"}`,
    store.activeCrawl
      ? `Website last read: ${date(store.activeCrawl.crawledAt)} (${count(store.activeCrawl.pageCount)} pages, ${count(store.activeCrawl.productCount)} products found)`
      : "Website read: no completed store crawl is live",
  ];
  if (store.activeCrawl && asksFor(analysis, "store", "keywords") && store.activeCrawl.seeds.length > 0) {
    lines.push(`Seed search terms from the website: ${store.activeCrawl.seeds.join("; ")}`);
  }
  if (store.pendingCrawl) {
    lines.push(
      `A website read is ${words(store.pendingCrawl.status)}${store.pendingCrawl.failedStep ? ` (stopped at: ${words(store.pendingCrawl.failedStep)})` : ""}${store.pendingCrawl.error ? ` — ${store.pendingCrawl.error}` : ""}`,
    );
  }
  return lines;
}

function googleOverviewLines(o: GoogleOverview): string[] {
  const lines = [`Google Ads campaigns (${o.campaigns.length}):`];
  if (o.campaigns.length === 0) lines.push("- none recorded");
  for (const c of o.campaigns) {
    lines.push(
      `- "${c.name}" — ${upper(c.campaignType)} campaign, status ${statusLine(c.status, c.statusConfirmedAt)}, daily budget ${micros(c.budgetDailyMicros, null)}, launched ${date(c.launchedAt)}`,
    );
  }
  lines.push(`Google Ads campaign builds (${o.builds.length}):`);
  if (o.builds.length === 0) lines.push("- none recorded");
  for (const b of o.builds) {
    lines.push(
      `- "${b.name}" — stage ${words(b.stage)}, objective ${words(b.objective)}, policy check ${words(b.policyStatus)}, last error ${words(b.lastErrorCode)}${b.lastErrorAt ? ` on ${date(b.lastErrorAt)}` : ""}`,
    );
  }
  return lines;
}

function metaOverviewLines(o: MetaOverview): string[] {
  const lines = [`Meta campaigns (${o.campaigns.length}):`];
  if (o.campaigns.length === 0) lines.push("- none recorded");
  for (const c of o.campaigns) {
    lines.push(
      `- "${c.name}" — objective ${words(c.objective)}, status ${statusLine(c.status, c.statusConfirmedAt)}, daily budget ${minorUnits(c.budgetDailyMinorUnits, c.currencyCode)}, launched ${date(c.launchedAt)}`,
    );
  }
  lines.push(`Meta campaign builds (${o.builds.length}):`);
  if (o.builds.length === 0) lines.push("- none recorded");
  for (const b of o.builds) {
    lines.push(
      `- "${b.name}" — stage ${words(b.stage)}, objective ${words(b.objective)}, last error ${words(b.lastErrorCode)}${b.lastErrorAt ? ` on ${date(b.lastErrorAt)}` : ""}`,
    );
  }
  return lines;
}

function googleCampaignLines(k: GoogleCampaignKnowledge, analysis: QuestionAnalysis, suppress: Suppress = KEEP): string[] {
  const d = k.detail;
  const currency = k.stats.status === "ok" ? k.stats.data.currencyCode : null;
  const lines = [
    `Campaign: "${d.campaign.name}" (${upper(d.campaign.campaignType)})`,
    `Status: ${statusLine(d.campaign.status, d.campaign.statusConfirmedAt)}`,
    `Daily budget: ${micros(d.campaign.budgetDailyMicros, currency)}`,
    `Bidding: ${words(d.campaign.biddingStrategy)}`,
    `Launched: ${date(d.campaign.launchedAt)}`,
  ];
  if (d.build) {
    lines.push(
      `Objective: ${words(d.build.objective)}; build stage: ${words(d.build.stage)}; landing page: ${d.build.landingPageUrl ?? "the business website"}; target market: ${d.build.targetMarketName ?? "not recorded"}`,
    );
  }

  lines.push(`Ad groups (${d.adGroups.length}): ${d.adGroups.map((g) => `"${g.name}" (${g.keywordCount} keywords)`).join(", ") || "none recorded"}`);

  if (wants(analysis, "keywords")) {
    const shown = asksFor(analysis, "keywords") ? d.keywords : d.keywords.slice(0, DEFAULT_KEYWORDS_SHOWN);
    lines.push(
      `Keywords saved for this campaign (${d.keywords.length}${d.keywordsTruncated ? "+, list capped" : ""}${shown.length < d.keywords.length ? `, first ${shown.length} shown` : ""}):`,
    );
    for (const kw of shown) {
      lines.push(
        `- "${kw.text}" [${kw.matchType}]${kw.adGroupName ? ` in "${kw.adGroupName}"` : ""}${kw.enabled ? "" : " (excluded)"}${kw.verdict ? `, verdict ${words(kw.verdict)}` : ""}${kw.avgMonthlySearches !== null ? `, about ${kw.avgMonthlySearches} monthly searches` : ""}`,
      );
    }
  } else {
    lines.push(`Keywords saved for this campaign: ${d.keywords.length} (not listed — not asked about)`);
  }

  if (wants(analysis, "ads", "policy", "creative")) {
    const groupName = new Map(d.adGroups.map((g) => [g.id, g.name]));
    lines.push(`Ads (${d.ads.length}):`);
    d.ads.forEach((ad, i) => {
      lines.push(`- Ad ${i + 1}${groupName.get(ad.adGroupId) ? ` in "${groupName.get(ad.adGroupId)}"` : ""}: ${ad.headlineCount} headlines, ${ad.descriptionCount} descriptions`);
    });
    if (d.adCopy) {
      lines.push(`Headlines: ${d.adCopy.headlines.map((h) => `"${h}"`).join("; ") || "none"}`);
      lines.push(`Descriptions: ${d.adCopy.descriptions.map((h) => `"${h}"`).join("; ") || "none"}`);
    } else {
      lines.push("Ad copy: none saved");
    }
  }

  lines.push("", "Saved performance:");
  if (k.stats.status !== "ok") {
    lines.push(absent(k.stats));
  } else {
    const s = k.stats.data;
    lines.push(`Window: ${s.window.label}`);
    if (s.coverageNote) lines.push(`Coverage: ${s.coverageNote}`);
    lines.push(
      `Impressions ${count(s.totals.impressions)}; clicks ${count(s.totals.clicks)}; cost ${micros(s.totals.costMicros, s.currencyCode)}; conversions ${count(s.totals.conversions)}; conversion value ${micros(s.totals.conversionValueMicros, s.currencyCode)}`,
      `CTR ${derived(s.derived.ctr, (v) => percent(v))}; average CPC ${derived(s.derived.averageCpcMicros, (v) => micros(v, s.currencyCode))}; conversion rate ${derived(s.derived.conversionRate, (v) => percent(v))}; cost per conversion ${derived(s.derived.costPerConversionMicros, (v) => micros(v, s.currencyCode))}; ROAS ${derived(s.derived.roas, (v) => v.toFixed(2))}`,
    );
    if (s.comparison) {
      const c = s.comparison.changes;
      lines.push(
        `Change vs the previous ${s.comparison.window.days} days: impressions ${signedPercent(c.impressions)}, clicks ${signedPercent(c.clicks)}, cost ${signedPercent(c.costMicros)}, conversions ${signedPercent(c.conversions)}`,
      );
    }
    if (!suppress.googleTopKeywords && asksFor(analysis, "keywords", "stats") && s.keywords.length > 0) {
      lines.push(`Top keywords by spend in this window (the ${s.keywords.length} saved at the last Stats refresh):`);
      for (const kw of s.keywords) {
        lines.push(`- "${kw.text}" [${kw.matchType}]: ${count(kw.impressions)} impressions, ${count(kw.clicks)} clicks, cost ${micros(kw.costMicros, s.currencyCode)}, ${count(kw.conversions)} conversions`);
      }
    }
    if (!suppress.googleDaily && asksFor(analysis, "trend")) {
      lines.push("Daily (date: clicks, cost):");
      for (const day of s.series) {
        lines.push(`- ${day.dateKey}: ${count(day.clicks)} clicks, ${micros(day.costMicros, s.currencyCode)}`);
      }
    }
  }

  lines.push("", "Recommendations (from AutoAds AI's rules — advisory):");
  if (k.recommendations.status !== "ok") {
    lines.push(absent(k.recommendations));
  } else {
    const r = k.recommendations.data;
    if (r.findings.length === 0) lines.push("- no findings for this window");
    for (const f of r.findings.slice(0, 10)) {
      lines.push(
        `- [${words(f.severity)}] ${f.title} — ${f.reason} Suggested: ${f.suggestedAction} (figures: ${f.metrics.map((m) => `${m.label} ${m.value}`).join("; ")})`,
      );
    }
    for (const s of r.skipped.slice(0, 10)) lines.push(`- Not judged: ${s.check} — ${s.reason}`);
    if (asksFor(analysis, "recommendations")) {
      for (const run of r.optimizerRuns) {
        lines.push(`- Optimizer run ${date(run.ranAt)}: ${run.summary ?? "no summary"} (${run.findingCount} findings, ${run.criticalCount} critical, action ${words(run.actionTaken)})`);
      }
    }
  }

  lines.push("", "Review and errors:");
  if (k.review.status !== "ok") {
    lines.push(absent(k.review));
  } else {
    const r = k.review.data;
    lines.push(
      r.adCopyPolicy
        ? `Ad copy policy check: ${words(r.adCopyPolicy.status)} on ${date(r.adCopyPolicy.checkedAt)} (${r.adCopyPolicy.issueCount} issues)${r.adCopyPolicy.summary ? ` — ${r.adCopyPolicy.summary}` : ""}; assets: ${words(r.adCopyPolicy.assetStatus)}${r.adCopyPolicy.assetSummary ? ` — ${r.adCopyPolicy.assetSummary}` : ""}`
        : "Ad copy policy check: not run",
      `Build policy status: ${words(r.buildPolicyStatus)}; last error: ${words(r.lastErrorCode)}${r.lastErrorAt ? ` on ${date(r.lastErrorAt)}` : ""}`,
    );
    if (r.failedChanges.length === 0) lines.push("Failed account changes: none recorded");
    for (const c of r.failedChanges) lines.push(`- Failed change: ${words(c.kind)} on ${date(c.createdAt)} (${words(c.errorCode)})`);
  }
  return lines;
}

function metaCampaignLines(k: MetaCampaignKnowledge, analysis: QuestionAnalysis, suppress: Suppress = KEEP): string[] {
  const d = k.detail;
  const lines = [
    `Campaign: "${d.campaign.name}" (objective ${words(d.campaign.objective)})`,
    `Status: ${statusLine(d.campaign.status, d.campaign.statusConfirmedAt)}`,
    `Daily budget: ${minorUnits(d.campaign.budgetDailyMinorUnits, d.campaign.currencyCode)}`,
    `Launched: ${date(d.campaign.launchedAt)}`,
  ];
  if (d.build) lines.push(`Build stage: ${words(d.build.stage)}; landing page: ${d.build.landingPageUrl ?? "the business website"}`);
  lines.push(
    d.adSet
      ? `Ad set: "${d.adSet.name}", status ${words(d.adSet.status)}, daily budget ${minorUnits(d.adSet.budgetDailyMinorUnits, d.campaign.currencyCode)}`
      : "Ad set: none recorded",
  );
  if (wants(analysis, "targeting") && d.targeting) {
    const t = d.targeting;
    lines.push(
      `Targeting: ages ${t.ageMin ?? "?"}–${t.ageMax ?? "?"}, genders ${words(t.genders)}, ${t.locationCodes.length} location(s), placements ${words(t.placementMode)}${t.publisherPlatforms.length ? ` (${t.publisherPlatforms.join(", ")})` : ""}`,
    );
  }
  lines.push(d.ad ? `Ad: "${d.ad.name}", status ${words(d.ad.status)}, button ${words(d.ad.callToAction)}` : "Ad: none recorded");
  if (wants(analysis, "ads", "creative", "policy")) {
    if (d.creative) {
      lines.push(
        `Ad format: ${words(d.creative.format)}${d.creative.cardCount ? ` (${d.creative.cardCount} cards)` : ""}`,
        `Primary text: ${d.creative.primaryText ? `"${d.creative.primaryText}"` : "none"}`,
        `Headline: ${d.creative.headline ? `"${d.creative.headline}"` : "none"}`,
        `Description: ${d.creative.description ? `"${d.creative.description}"` : "none"}`,
      );
      if (d.creative.subjectLabel) lines.push(`Ad is about: ${d.creative.subjectLabel}`);
    } else {
      lines.push("Ad text: none saved");
    }
    lines.push(`Images (${d.images.length}):`);
    for (const img of d.images) {
      lines.push(
        `- ${words(img.source)} image, ${words(img.status)}${img.aspectRatio ? `, ${img.aspectRatio}` : ""}${img.placement ? ` for ${words(img.placement)}` : ""}${img.selected ? ", selected for the ad" : ""}${img.uploadedToMeta ? ", uploaded to Meta" : ""}${img.lastErrorCode ? `, last error ${words(img.lastErrorCode)}` : ""}`,
      );
    }
  }

  lines.push("", "Saved performance:");
  if (k.stats.status !== "ok") {
    lines.push(absent(k.stats));
  } else {
    const s = k.stats.data;
    if (s.state === "never_refreshed") {
      lines.push("No figures have been read from Meta for this campaign yet.");
    } else {
      lines.push(`Window: ${s.since ?? "?"} to ${s.until ?? "?"} (${s.days} days); figures saved ${date(s.fetchedAt)}${s.stale ? " — these figures are stale" : ""}`);
      if (s.lastRefreshFailed) lines.push("The last refresh from Meta failed; these are the previous figures.");
      if (s.partial.length) lines.push(`The last refresh did not complete: ${s.partial.join("; ")}`);
      if (s.noDelivery) lines.push("Meta reported no delivery in this window.");
      for (const tile of s.tiles) {
        const value =
          tile.value === null
            ? `not available (${tile.reason ?? "not measured"})`
            : tile.kind === "money"
              ? micros(tile.value, s.currencyCode)
              : tile.kind === "percent"
                ? percent(tile.value)
                : tile.kind === "multiple"
                  ? tile.value.toFixed(2)
                  : count(tile.value);
        lines.push(`${tile.label}: ${value}`);
      }
      const perf = (label: string, rows: typeof s.adSets) => {
        if (rows.length === 0) return;
        lines.push(`${label}:`);
        for (const row of rows) {
          lines.push(
            `- "${row.name ?? "unnamed"}": spend ${micros(row.spendMicros, s.currencyCode)}, ${count(row.impressions)} impressions, ${count(row.clicks)} clicks, CTR ${percent(row.ctr)}, CPC ${micros(row.cpcMicros, s.currencyCode)}, ${count(row.purchases)} purchases`,
          );
        }
      };
      if (!suppress.metaObjects) {
        perf("By ad set", s.adSets);
        perf("By ad", s.ads);
      }
      if (!suppress.metaTrend && asksFor(analysis, "trend")) {
        lines.push("Daily (date: spend, clicks; blank = no delivery saved):");
        for (const p of s.trend) lines.push(`- ${p.dateKey}: ${micros(p.spendMicros, s.currencyCode)}, ${count(p.clicks)} clicks`);
      }
    }
  }

  lines.push("", "Recommendations (from AutoAds AI's rules — advisory):");
  if (k.recommendations.status !== "ok") {
    lines.push(absent(k.recommendations));
  } else {
    const r = k.recommendations.data;
    if (r.items.length === 0) lines.push("- none recorded");
    for (const item of r.items) {
      lines.push(
        `- [${words(item.status)}] ${item.title} — ${item.rationale} (confidence ${item.confidence}${item.proposedChange ? `; proposes a daily budget of ${micros(item.proposedChange.toMicros, d.campaign.currencyCode)} from ${micros(item.proposedChange.fromMicros, d.campaign.currencyCode)}` : ""})`,
      );
    }
    if (r.analysis) {
      if (r.analysis.summary) lines.push(`Saved analysis summary (${date(r.analysis.generatedAt)}): ${r.analysis.summary}`);
      for (const i of r.analysis.indicators) lines.push(`- ${words(i.tone)}: ${i.text}`);
      for (const c of r.analysis.caveats) lines.push(`- Caveat: ${c}`);
      for (const sk of r.analysis.skipped) lines.push(`- Not judged: ${words(sk.rule)} — ${sk.reason}`);
    }
  }

  lines.push("", "Review, launch and errors:");
  if (k.review.status !== "ok") {
    lines.push(absent(k.review));
  } else {
    const r = k.review.data;
    if (r.adPolicy) {
      lines.push(`Ad policy review: ${words(r.adPolicy.status)} (${words(r.adPolicy.freshness)}), checked ${date(r.adPolicy.checkedAt)}${r.adPolicy.summary ? ` — ${r.adPolicy.summary}` : ""}`);
      for (const f of r.adPolicy.findings) lines.push(`- ${words(f.severity)} on ${f.field}: ${f.message}`);
    } else {
      lines.push("Ad policy review: not run");
    }
    if (r.launch) {
      lines.push(
        `Launch state: ${words(r.launch.state)}; created on Meta: ${r.launch.created.map(words).join(", ") || "nothing"}${r.launch.failedStep ? `; failed at ${words(r.launch.failedStep)}` : ""}${r.launch.failureMessage ? ` — ${r.launch.failureMessage}` : ""}`,
      );
    }
    if (r.readiness) {
      lines.push(`Launch readiness: ${r.readiness.ready ? "ready" : "not ready"}`);
      for (const b of r.readiness.blockers) lines.push(`- Blocker (${b.field}): ${b.problem} ${b.why}`);
      for (const w of r.readiness.warnings) lines.push(`- Warning (${w.field}): ${w.problem}`);
    }
  }
  return lines;
}

function shopifyLines(s: ShopifyKnowledge, firstLine: string): string[] {
  const lines = [firstLine];
  for (const p of s.products) {
    const price =
      p.priceMinMicros === null
        ? "price not recorded"
        : p.priceMaxMicros !== null && p.priceMaxMicros !== p.priceMinMicros
          ? `${micros(p.priceMinMicros, p.currencyCode)} to ${micros(p.priceMaxMicros, p.currencyCode)}`
          : micros(p.priceMinMicros, p.currencyCode);
    lines.push(`- "${p.title}" — ${price}, inventory ${count(p.totalInventory)}, ${p.availableForAds ? "available" : "not available"} for ads${p.status ? `, ${words(p.status)}` : ""}`);
  }
  if (s.productsTruncated) lines.push("(more products exist than are listed)");
  return lines;
}

// ── the sheet ───────────────────────────────────────────────────────────────

function isGoogleCampaign(data: object): data is GoogleCampaignKnowledge {
  return "detail" in data;
}
function isMetaCampaign(data: object): data is MetaCampaignKnowledge {
  return "detail" in data;
}

export function buildFactSheet(input: FactSheetInput): FactSheet {
  const { primary, overview, context, analysis } = input;
  const focus = input.focus && input.focus.text ? input.focus : null;
  const suppress = focus?.suppress ?? KEEP;
  const included: string[] = [];
  const out: string[] = [
    focus?.live
      ? `Data as of ${input.now.toISOString().slice(0, 10)}. The FOCUS block below includes a live Google Ads read made for this question (it says so); everything else was saved in AutoAds AI earlier.`
      : `Data as of ${input.now.toISOString().slice(0, 10)}. Everything below was saved in AutoAds AI earlier; nothing was fetched live from Google Ads${META_ADS_ENABLED ? " or Meta" : ""}.`,
  ];
  if (focus) {
    out.push("", "The FOCUS block answers this question directly. Its rankings and counts are final — copy them; do not re-sort or recount.", "", focus.text);
    included.push(...focus.included);
  }

  const section = (heading: string, body: string[] | string, withData: boolean) => {
    out.push("", `## ${heading}`, ...(Array.isArray(body) ? body : [body]));
    if (withData) included.push(heading);
  };

  if (primary.workspace.status === "ok") {
    const w = primary.workspace.data;
    section("BUSINESS", [
      `Business: ${w.name} (${w.websiteUrl})`,
      `Connections: Google Ads ${words(w.connections.google)}; ${META_ADS_ENABLED ? `Meta ${words(w.connections.meta)}; ` : ""}Shopify ${words(w.connections.shopify)}`,
      `The user is looking at: ${describeContext(context)}`,
    ], true);
  } else {
    section("BUSINESS", absent(primary.workspace), false);
  }

  section("STORE", primary.store.status === "ok" ? storeLines(primary.store.data, analysis) : absent(primary.store), primary.store.status === "ok");

  // ── the platforms ──
  const google = primary.google;
  const meta = primary.meta;
  if (primary.scope === "workspace") {
    if (analysis.platforms.google) {
      section("GOOGLE ADS", google.status === "ok" && !isGoogleCampaign(google.data) ? googleOverviewLines(google.data) : google.status === "ok" ? [] : absent(google), google.status === "ok");
    } else {
      section("GOOGLE ADS", "NOT INCLUDED — the question is about Meta only.", false);
    }
    // Meta Ads is switched off (lib/ui/features.ts): no META section is written at all.
    if (!META_ADS_ENABLED) {
      // nothing
    } else if (analysis.platforms.meta) {
      section("META", meta.status === "ok" && !isMetaCampaign(meta.data) ? metaOverviewLines(meta.data) : meta.status === "ok" ? [] : absent(meta), meta.status === "ok");
    } else {
      section("META", "NOT INCLUDED — the question is about Google Ads only.", false);
    }
  } else if (primary.scope === "google_campaign") {
    section(
      "GOOGLE ADS — THE CAMPAIGN THE USER IS LOOKING AT",
      google.status === "ok" && isGoogleCampaign(google.data) ? googleCampaignLines(google.data, analysis, suppress) : google.status === "ok" ? [] : absent(google),
      google.status === "ok",
    );
    if (META_ADS_ENABLED && !analysis.crossPlatform) section("META", meta.status === "ok" ? [] : absent(meta), false);
  } else {
    section(
      "META — THE CAMPAIGN THE USER IS LOOKING AT",
      meta.status === "ok" && isMetaCampaign(meta.data) ? metaCampaignLines(meta.data, analysis, suppress) : meta.status === "ok" ? [] : absent(meta),
      meta.status === "ok",
    );
    if (!analysis.crossPlatform) section("GOOGLE ADS", google.status === "ok" ? [] : absent(google), false);
  }

  // ── an explicit cross-platform ask on a campaign page: both platforms' lists ──
  if (overview && primary.scope !== "workspace") {
    const og = overview.google;
    const om = overview.meta;
    section("ACROSS THE BUSINESS — GOOGLE ADS", og.status === "ok" && !isGoogleCampaign(og.data) ? googleOverviewLines(og.data) : og.status === "ok" ? [] : absent(og), og.status === "ok");
    if (META_ADS_ENABLED) section("ACROSS THE BUSINESS — META", om.status === "ok" && !isMetaCampaign(om.data) ? metaOverviewLines(om.data) : om.status === "ok" ? [] : absent(om), om.status === "ok");
  }

  // ── Shopify: counts always; product rows only when relevant ──
  const shop = primary.shopify;
  if (shop.status !== "ok") {
    section("SHOPIFY PRODUCTS", absent(shop), false);
  } else if (primary.scope === "meta_campaign") {
    const c = shop.data.counts;
    section(
      "SHOPIFY PRODUCTS",
      shopifyLines(shop.data, `Products this ad uses (${shop.data.products.length}); the store has ${c.total} synced, ${c.available} available for ads`),
      true,
    );
  } else if (asksFor(analysis, "products")) {
    const c = shop.data.counts;
    section("SHOPIFY PRODUCTS", shopifyLines(shop.data, `Shopify products: ${c.total} synced, ${c.available} available for ads`), true);
  } else {
    section("SHOPIFY PRODUCTS", `Shopify products: ${shop.data.counts.total} synced, ${shop.data.counts.available} available for ads (not listed — not asked about)`, true);
  }

  let text = out.join("\n");
  let truncated = false;
  if (text.length > MAX_FACT_SHEET_CHARS) {
    text = `${text.slice(0, MAX_FACT_SHEET_CHARS)}\n[The facts were cut off here for length. Anything not shown was not retrieved.]`;
    truncated = true;
  }
  return { text, included, truncated };
}
