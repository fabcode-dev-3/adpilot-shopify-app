import { test } from "node:test";
import assert from "node:assert/strict";

import { answerFormatFor, buildFocus, followUpsFor, rankRows } from "./focus";
import { planRetrieval } from "./plan";
import { deriveMetrics, type RawMetrics } from "../../google-ads/stats/derived";
import { EMPTY_CONTEXT, type AssistantContext } from "../context";
import type { AssistantKnowledge, GoogleCampaignKnowledge, MetaCampaignKnowledge, Section } from "../knowledge/types";
import type { EntityReadOutcome } from "./sources";
import type { StatsWindow } from "../../google-ads/stats/window";

// Phase B: the focused facts — computed, ordered and labelled in code so the
// model only copies them. Every retrieval category, platform separation, the
// "—, never 0" rule, sources, follow-ups and per-question answer shapes.

const ok = <T>(data: T): Section<T> => ({ status: "ok", data });
const WINDOW = { from: "2026-08-26", to: "2026-09-24", days: 30, timeZone: "Asia/Kolkata", label: "Last 30 days" } as StatsWindow;
const TARGETS = { objective: "sales" as const, targetCostMicros: 100_000_000, targetRoas: null, budgetDailyMicros: 500_000_000 };

const GOOGLE_CTX: AssistantContext = { ...EMPTY_CONTEXT, platform: "google", campaign: { id: "g-1", name: "Search — shoes", status: "enabled" } };
const META_CTX: AssistantContext = { ...EMPTY_CONTEXT, platform: "meta", campaign: { id: "m-1", name: "Autumn sale", status: "enabled" } };

function metrics(raw: RawMetrics) {
  return { raw, derived: deriveMetrics(raw) };
}

function googleKnowledge(overrides: Partial<GoogleCampaignKnowledge> = {}): AssistantKnowledge {
  const g: GoogleCampaignKnowledge = {
    detail: {
      campaign: { id: "g-1", name: "Search — shoes", campaignType: "rsa", status: "enabled", statusConfirmedAt: null, budgetDailyMicros: 500_000_000, launchedAt: null, biddingStrategy: null, locationCode: null },
      build: { id: "p-1", objective: "sales", stage: "launched", landingPageUrl: null, targetMarketName: null, languageCodes: [] },
      adGroups: [
        { id: "ag-1", name: "Running", keywordCount: 3, finalUrl: null },
        { id: "ag-2", name: "Trail", keywordCount: 2, finalUrl: null },
        { id: "ag-3", name: "Kids", keywordCount: 1, finalUrl: null },
      ],
      keywords: [],
      keywordsTruncated: false,
      ads: [
        { id: "ad-1", adGroupId: "ag-1", googleAdId: "700001", headlineCount: 10, descriptionCount: 4 },
        { id: "ad-2", adGroupId: "ag-2", googleAdId: "700002", headlineCount: 10, descriptionCount: 4 },
      ],
      adCopy: null,
    },
    stats: ok({
      window: WINDOW,
      totals: { impressions: 12000, clicks: 340, costMicros: 12_345_670_000, conversions: 7, conversionValueMicros: undefined },
      derived: deriveMetrics({ impressions: 12000, clicks: 340, costMicros: 12_345_670_000, conversions: 7 }),
      coverage: { days: 30, daysWithData: 30, missingDays: [], complete: true },
      coverageNote: null,
      comparison: null,
      series: [
        { dateKey: "2026-09-23", impressions: 400, clicks: 11, costMicros: 400_000_000, conversions: 1 },
        { dateKey: "2026-09-24", impressions: undefined, clicks: undefined, costMicros: undefined, conversions: undefined },
      ],
      headline: null,
      keywords: [{ text: "saved kw", matchType: "PHRASE", impressions: 900, clicks: 30, costMicros: 800_000_000, conversions: 0 }],
      currencyCode: "INR",
      refreshed: false,
    } as never),
    recommendations: ok({ findings: [], skipped: [], optimizerRuns: [] }),
    review: ok({ adCopyPolicy: null, buildPolicyStatus: null, lastErrorCode: null, lastErrorAt: null, failedChanges: [] }),
    ...overrides,
  };
  return { scope: "google_campaign", google: ok(g), meta: { status: "not_in_scope", reason: "x" } } as unknown as AssistantKnowledge;
}

const keywordRead: EntityReadOutcome = {
  ok: true,
  kind: "google_keyword_metrics",
  source: "live_google",
  window: WINDOW,
  truncated: false,
  targets: TARGETS,
  rows: [
    { text: "trail shoes", matchType: "EXACT", adGroupName: "Trail", status: "ENABLED", ...metrics({ impressions: 1000, clicks: 50, costMicros: 900_000_000, conversions: 0 }) },
    { text: "running shoes", matchType: "PHRASE", adGroupName: "Running", status: "ENABLED", ...metrics({ impressions: 3000, clicks: 120, costMicros: 2_400_000_000, conversions: 4 }) },
    { text: "kids shoes", matchType: "BROAD", adGroupName: "Kids", status: "ENABLED", ...metrics({ impressions: 200, clicks: undefined, costMicros: undefined, conversions: undefined }) },
  ],
};

function focusFor(question: string, primary: AssistantKnowledge, entities: EntityReadOutcome | null, context = GOOGLE_CTX, counts = null as Parameters<typeof buildFocus>[0]["counts"]) {
  return buildFocus({ plan: planRetrieval(question, context), context, primary, entities, counts });
}

// ── Google ──────────────────────────────────────────────────────────────────

test("GOOGLE KEYWORD METRICS: a ranked table by clicks, the order final, a missing value '—' and never ranked as zero", () => {
  const focus = focusFor("Which keywords get the most clicks?", googleKnowledge(), keywordRead);
  assert.match(focus.text, /FOCUS — KEYWORDS BY PERFORMANCE/);
  assert.match(focus.text, /Source: live Google Ads read, 2026-08-26 to 2026-09-24 \(30 days\)/);
  assert.match(focus.text, /Ranked by clicks, highest first — this order is final/);
  const rows = focus.text.split("\n").filter((l) => /^\| \d/.test(l));
  assert.match(rows[0], /^\| 1 \| "running shoes" \| phrase \| "Running" \| 3000 \| 120 \|/);
  assert.match(rows[1], /^\| 2 \| "trail shoes"/);
  assert.equal(rows.length, 2, "the keyword with no clicks value is not ranked");
  assert.match(focus.text, /1 had no clicks value and are not ranked/);
  assert.equal(focus.live, true);
  assert.equal(focus.suppress.googleTopKeywords, true, "the saved top-25 is not shown beside the live table");
  assert.doesNotMatch(focus.text, /kids shoes/, "a keyword Google reported no clicks for is not printed as a row of zeros");
  assert.match(rows[1], /\| 0 \| — \|$/, "a real zero stays 0; cost per conversion with no conversions is —, not 0");
});

test("GOOGLE KEYWORD ATTENTION: judged by the Stats page's OWN rules and targets over the live rows, with evidence", () => {
  const focus = focusFor("Which keywords need attention?", googleKnowledge(), keywordRead);
  assert.match(focus.text, /FOCUS — KEYWORDS THAT NEED ATTENTION/);
  assert.match(focus.text, /Judged with AutoAds AI's Stats rules over the live keyword figures/);
  // "trail shoes": 900 INR spent against a 100 INR target, no conversions → the existing spend-without-conversions rule.
  assert.match(focus.text, /\[critical\] "trail shoes \(exact\)": Spent more than a conversion is worth/);
  assert.match(focus.text, /Your target is ₹100 per sale/, "the campaign's own target, not an invented threshold");
  assert.match(focus.text, /Evidence: Spend ₹900; Clicks 50/);
  assert.match(focus.text, /Suggested: /);
});

test("GOOGLE ATTENTION falls back to the SAVED findings when the live read fails — and says so", () => {
  const failed: EntityReadOutcome = { ok: false, kind: "google_keyword_metrics", category: "not_connected", reason: "Google Ads is not connected for this business, so live figures could not be read." };
  const focus = focusFor("Which keywords need attention?", googleKnowledge(), failed);
  assert.match(focus.text, /over the saved Stats/);
  assert.match(focus.text, /the live keyword read failed: Google Ads is not connected/);
  assert.equal(focus.live, false);
});

test("GOOGLE KEYWORD RANKING, live read failed → UNAVAILABLE stated, then the SAVED top keywords labelled as exactly that", () => {
  const failed: EntityReadOutcome = { ok: false, kind: "google_keyword_metrics", category: "rate_limited", reason: "Rate limited. Live figures could not be read." };
  const focus = focusFor("Which keywords get the most clicks?", googleKnowledge(), failed);
  assert.match(focus.text, /Live figures UNAVAILABLE — Rate limited/);
  assert.match(focus.text, /AutoAds AI's saved Stats, Last 30 days — the 1 highest-spend keywords saved at the last Stats refresh, not every keyword/);
  assert.match(focus.text, /\| 1 \| "saved kw" \|/);
});

test("GOOGLE AD GROUP METRICS: ranked, and an ad group with NO activity row is named — not given zeros", () => {
  const read: EntityReadOutcome = {
    ok: true, kind: "google_ad_group_metrics", source: "live_google", window: WINDOW, truncated: false, targets: TARGETS,
    rows: [
      { name: "Trail", status: "ENABLED", ...metrics({ impressions: 1000, clicks: 50, costMicros: 900_000_000, conversions: 1 }) },
      { name: "Running", status: "ENABLED", ...metrics({ impressions: 3000, clicks: 120, costMicros: 2_400_000_000, conversions: 4 }) },
    ],
  };
  const focus = focusFor("Which ad group is performing best?", googleKnowledge(), read);
  assert.match(focus.text, /Ad groups in AutoAds AI's build: 3; with activity in this window: 2/);
  assert.match(focus.text, /Ranked by conversions/, "best = conversions when any exist");
  assert.match(focus.text.split("\n").find((l) => l.startsWith("| 1 |")) ?? "", /"Running"/);
  assert.match(focus.text, /No activity reported in this window \(not zero — no row\): "Kids"/);
});

test("GOOGLE AD METRICS: ads are numbered as the facts number them — Google's ad id NEVER appears", () => {
  const read: EntityReadOutcome = {
    ok: true, kind: "google_ad_metrics", source: "live_google", window: WINDOW, truncated: false, targets: TARGETS,
    rows: [
      { googleAdId: "700002", adGroupName: "Trail", status: "ENABLED", adStrength: "GOOD", ...metrics({ impressions: 5000, clicks: 90, costMicros: 1_000_000_000, conversions: 2 }) },
      { googleAdId: "700001", adGroupName: "Running", status: "ENABLED", adStrength: "AVERAGE", ...metrics({ impressions: 800, clicks: 20, costMicros: 300_000_000, conversions: 0 }) },
    ],
  };
  const focus = focusFor("Which ads get the most impressions?", googleKnowledge(), read);
  assert.match(focus.text.split("\n").find((l) => l.startsWith("| 1 |")) ?? "", /^\| 1 \| Ad 2 \| "Trail" \| good \| 5000/);
  assert.doesNotMatch(focus.text, /7000\d\d/);
});

test("GOOGLE COUNTS come from the saved build — ad groups, ads, keywords sent at launch vs researched", () => {
  const focus = focusFor("How many keywords are in this campaign?", googleKnowledge(), null, GOOGLE_CTX, { google: { keywordsResearched: 120, keywordsLaunchable: 25 }, meta: null });
  assert.match(focus.text, /FOCUS — COUNTS/);
  assert.match(focus.text, /Ad groups: 3/);
  assert.match(focus.text, /Ads: 2/);
  assert.match(focus.text, /Keywords sent to Google at launch: 25/);
  assert.match(focus.text, /Keywords researched for this campaign \(including excluded ones\): 120/);
  assert.equal(focus.live, false);
});

test("GOOGLE PERFORMANCE and TREND come from the saved Stats (the Stats page's own figures); a day with no row is —", () => {
  const perf = focusFor("How is this campaign performing?", googleKnowledge(), null);
  assert.match(perf.text, /Source: AutoAds AI's saved Stats, Last 30 days/);
  assert.match(perf.text, /^Clicks: 340$/m);
  assert.match(perf.text, /^Cost: 12345\.67 INR$/m);
  assert.match(perf.text, /^ROAS: not available \(/m, "unavailable is said, not zero");
  const trend = focusFor("How has it trended over time?", googleKnowledge(), null);
  assert.match(trend.text, /\| 2026-09-23 \| 400 \| 11 \| 400\.00 INR \| 1 \|/);
  assert.match(trend.text, /\| 2026-09-24 \| — \| — \| — \| — \|/);
  assert.equal(trend.suppress.googleDaily, true);
});

test("GOOGLE DIAGNOSTICS / RECOMMENDATIONS use the main sheet's deterministic findings — the focus adds nothing invented", () => {
  const withFinding = googleKnowledge({
    recommendations: ok({
      findings: [{ id: "f", grain: "campaign", entityLabel: null, entityId: null, severity: "critical", title: "Spend without conversions", reason: "12345.67 INR spent, 0 conversions.", metrics: [{ label: "Cost", value: "12345.67 INR" }], actionType: "check_tracking", suggestedAction: "Check conversion tracking.", spendMicros: 1 }],
      skipped: [],
      optimizerRuns: [],
    } as never),
  });
  const focus = focusFor("What needs attention in this campaign?", withFinding, null);
  assert.match(focus.text, /FOCUS — WHAT NEEDS ATTENTION/);
  assert.match(focus.text, /\[critical\] Spend without conversions — 12345\.67 INR spent, 0 conversions\. Evidence: Cost 12345\.67 INR\. Suggested: Check conversion tracking\./);
});

// ── Meta ────────────────────────────────────────────────────────────────────

function metaKnowledge(): AssistantKnowledge {
  const row = (name: string, spend: number, impressions: number, clicks: number, purchases: number | null) => ({
    objectId: `META_${name}`, name, parentName: "India 25-44", spendMicros: spend, impressions, clicks, ctr: clicks / impressions, cpcMicros: Math.round(spend / clicks), purchases, cpaMicros: purchases ? Math.round(spend / purchases) : null, roas: null,
  });
  const m: MetaCampaignKnowledge = {
    detail: {
      campaign: { id: "m-1", name: "Autumn sale", objective: "OUTCOME_SALES", status: "enabled", statusConfirmedAt: null, budgetDailyMinorUnits: 50000, currencyCode: "INR", launchedAt: null, metaPipelineId: "mp-1" },
      build: null, adSet: null, targeting: null, ad: null, creative: null, images: [],
    },
    stats: ok({
      state: "ready", days: 30, since: "2026-08-26", until: "2026-09-24", currencyCode: "INR", timeZone: "Asia/Kolkata", fetchedAt: "2026-09-24T08:00:00Z", attemptedAt: null,
      stale: false, partial: [], lastRefreshFailed: false, noDelivery: false, reachAvailable: true, effectiveStatus: "ACTIVE",
      tiles: [
        { key: "spend", label: "Spend", value: 3_000_000_000, kind: "money", reason: null },
        { key: "reach", label: "Reach", value: 9000, kind: "count", reason: null },
        { key: "frequency", label: "Frequency", value: 1.8, kind: "multiple", reason: null },
        { key: "roas", label: "ROAS", value: null, kind: "multiple", reason: "no purchase value was recorded" },
      ],
      trend: [{ dateKey: "2026-09-23", spendMicros: 100_000_000, clicks: 12 }, { dateKey: "2026-09-24", spendMicros: null, clicks: null }],
      adSets: [row("India 25-44", 3_000_000_000, 16000, 300, 6)],
      ads: [row("Carousel A", 1_000_000_000, 4000, 80, 1), row("Video B", 2_000_000_000, 12000, 220, 5)],
    }),
    recommendations: ok({
      items: [{ id: "r1", rule: "low_ctr", type: "copy_update", title: "Refresh the ad copy", rationale: "CTR 0.8% is below 1%.", confidence: "medium", status: "pending", proposedChange: null, windowSince: null, windowUntil: null }],
      analysis: { generatedAt: "2026-09-24T08:00:00Z", summary: null, summarySource: null, caveats: [], indicators: [{ tone: "needs_attention", text: "Click-through of 0.80% is low." }, { tone: "working_well", text: "x" }], skipped: [{ rule: "high_cpa", dataSufficiency: "insufficient", reason: "No Meta target yet." }] },
    }),
    review: { status: "unavailable", reason: "x" },
  };
  return { scope: "meta_campaign", meta: ok(m), google: { status: "not_in_scope", reason: "x" } } as unknown as AssistantKnowledge;
}

test("META AD METRICS: ranked by impressions from the saved Insights, labelled with its window and refresh date", () => {
  const focus = focusFor("Which ad has the most impressions?", metaKnowledge(), null, META_CTX);
  assert.match(focus.text, /Source: AutoAds AI's saved Meta Insights, 2026-08-26 to 2026-09-24 \(30 days\), last refreshed 2026-09-24/);
  assert.match(focus.text.split("\n").find((l) => l.startsWith("| 1 |")) ?? "", /^\| 1 \| "Video B" \| "India 25-44" \| 2000\.00 INR \| 12000 \| 220 \|/);
  assert.equal(focus.suppress.metaObjects, true);
  assert.equal(focus.live, false, "Meta uses saved Insights — no live read");
});

test("META AD SET comparison, and a metric Meta keeps only per campaign (reach) is SAID, not faked per ad set", () => {
  const focus = focusFor("Which ad set has the most reach?", metaKnowledge(), null, META_CTX);
  assert.match(focus.text, /reach is not available per ad set/);
  assert.match(focus.text, /Ad sets with saved figures in this window: 1/);
});

test("META COUNTS, PERFORMANCE, TREND and ATTENTION", () => {
  const counts = focusFor("How many ads are in this campaign?", metaKnowledge(), null, META_CTX, { google: null, meta: { adSets: 1, ads: 2 } });
  assert.match(counts.text, /Ad sets: 1\nAds: 2/);
  const perf = focusFor("How is this campaign performing?", metaKnowledge(), null, META_CTX);
  assert.match(perf.text, /^Reach: 9000$/m);
  assert.match(perf.text, /^Frequency: 1\.80x$/m);
  assert.match(perf.text, /^ROAS: not available \(no purchase value was recorded\)$/m);
  const trend = focusFor("How has spend trended over the last 30 days?", metaKnowledge(), null, META_CTX);
  assert.match(trend.text, /\| 2026-09-24 \| — \| — \|/);
  const attention = focusFor("What needs attention in this campaign?", metaKnowledge(), null, META_CTX);
  assert.match(attention.text, /Needs attention: Click-through of 0\.80% is low\./);
  assert.match(attention.text, /Refresh the ad copy \(copy update, confidence medium\) — CTR 0\.8% is below 1%\./);
  assert.match(attention.text, /Not judged: high cpa — No Meta target yet\./);
  assert.doesNotMatch(attention.text, /working_well|: x$/m, "only needs-attention indicators are listed");
});

// ── separation, ranking, follow-ups, formats ────────────────────────────────

test("PLATFORM SEPARATION: a Meta campaign's focus never carries Google blocks, and vice versa", () => {
  const meta = focusFor("Which keywords get the most clicks?", metaKnowledge(), null, META_CTX);
  assert.doesNotMatch(meta.text, /Google|keyword/i);
  const google = focusFor("Which ad has the most impressions?", googleKnowledge(), null, GOOGLE_CTX);
  assert.doesNotMatch(google.text, /Meta/);
});

test("rankRows: ties break by name, nulls are counted and not ranked", () => {
  const r = rankRows([{ n: "b", v: 1 }, { n: "a", v: 1 }, { n: "c", v: null }], (x) => x.v, (x) => x.n, "top");
  assert.deepEqual(r.ranked.map((x) => x.n), ["a", "b"]);
  assert.equal(r.unranked, 1);
});

test("FOLLOW-UPS are contextual to the plan and platform, and never repeat a question already asked", () => {
  const google = followUpsFor(planRetrieval("Which keywords get the most clicks?", GOOGLE_CTX), GOOGLE_CTX, ["Which keywords need attention?"]);
  assert.ok(google.length >= 1 && google.length <= 3);
  assert.ok(!google.includes("Which keywords need attention?"));
  const meta = followUpsFor(planRetrieval("Which ad has the most impressions?", META_CTX), META_CTX, []);
  assert.ok(meta.every((q) => !/keyword|ad group/i.test(q)), "no Google vocabulary on a Meta campaign");
});

test("ANSWER FORMAT differs by question — never one generic shape", () => {
  const withFocus = { text: "x", included: [], suppress: { googleTopKeywords: false, googleDaily: false, metaTrend: false, metaObjects: false }, live: true };
  const shapes = ["How many keywords are there?", "Which keywords get the most clicks?", "Which keywords need attention?", "How is this campaign performing?", "How has it trended over time?", "What do you recommend?", "Why is it not serving?"].map((q) =>
    answerFormatFor(planRetrieval(q, GOOGLE_CTX), withFocus),
  );
  assert.equal(new Set(shapes).size, shapes.length);
  assert.match(shapes[0], /No table/);
  assert.match(shapes[1], /markdown table copied from the FOCUS table/);
  assert.match(shapes[2], /evidence figures, and the suggested action/);
  assert.match(shapes[3], /"Label: value" lines/);
  assert.match(shapes[5], /\*\*Recommended\*\*/);
});
