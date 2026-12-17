import { test } from "node:test";
import { metaTest } from "../../testing/meta-test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { knowledgeScope, retrieveKnowledge, type KnowledgeSources } from "./retrieve";
import { describeKnowledge } from "./describe";
import { EMPTY_CONTEXT, type AssistantContext } from "../context";
import type { StatsView } from "../../google-ads/stats/view";
import type { MetaStatsView } from "../../meta-ads/stats-view";
import type {
  GoogleCampaignDetail,
  GoogleCampaignKnowledge,
  GoogleOverview,
  MetaCampaignDetailSource,
  MetaCampaignKnowledge,
  MetaOverview,
} from "./types";

// Retrieval RULES over fake sources. The fakes serve a TWO-WORKSPACE world and
// log every call, so these tests pin: which sources a scope reads, that the
// other platform is never read, that every call carries the authorized
// workspace id, that ad group / ad set / ad context narrows, and that a failed
// read is `unavailable` rather than empty. The real queries are pinned by
// lib/db/repo/assistant-knowledge.test.ts.

const A = { id: "ws-alpha", name: "Alpha Shoes", websiteUrl: "https://alpha.example" };
const B_ID = "ws-beta";

function googleDetail(): GoogleCampaignDetail {
  return {
    campaign: {
      id: "g-camp-a", name: "Search — shoes", campaignType: "rsa", status: "enabled", statusConfirmedAt: null,
      budgetDailyMicros: 5_000_000, launchedAt: null, biddingStrategy: "maximize_clicks", locationCode: 2356,
    },
    build: { id: "p-a", objective: "sales", stage: "launched", landingPageUrl: null, targetMarketName: "India", languageCodes: [1000] },
    adGroups: [
      { id: "g-ag-1", name: "Running", keywordCount: 2, finalUrl: null },
      { id: "g-ag-2", name: "Trail", keywordCount: 1, finalUrl: null },
    ],
    keywords: [
      { text: "running shoes", matchType: "phrase", adGroupName: "Running", enabled: true, verdict: null, avgMonthlySearches: 100, priorityLabel: null },
      { text: "jogging shoes", matchType: "exact", adGroupName: "Running", enabled: true, verdict: null, avgMonthlySearches: 50, priorityLabel: null },
      { text: "trail shoes", matchType: "phrase", adGroupName: "Trail", enabled: true, verdict: null, avgMonthlySearches: 80, priorityLabel: null },
    ],
    keywordsTruncated: false,
    ads: [
      { id: "g-ad-1", adGroupId: "g-ag-1", googleAdId: "111", headlineCount: 10, descriptionCount: 4 },
      { id: "g-ad-2", adGroupId: "g-ag-2", googleAdId: "222", headlineCount: 8, descriptionCount: 3 },
    ],
    adCopy: { headlines: ["Fast shoes"], descriptions: ["Buy now"] },
  };
}

function metaDetail(select: { adSetId: string | null; adId: string | null }): MetaCampaignDetailSource {
  return {
    campaign: {
      id: "m-camp-a", name: "Autumn sale", objective: "OUTCOME_TRAFFIC", status: "paused", statusConfirmedAt: null,
      budgetDailyMinorUnits: 50000, currencyCode: "INR", launchedAt: null, metaPipelineId: "mp-a",
    },
    build: { id: "mp-a", objective: "website_traffic", stage: "launched", landingPageUrl: null },
    adSet: { id: select.adSetId ?? "m-set-1", metaAdSetId: "META_SET_1", name: "India 25-44", status: "paused", budgetDailyMinorUnits: 50000 },
    targeting: { locationCodes: [2356], ageMin: 25, ageMax: 44, genders: "all", placementMode: "automatic", publisherPlatforms: [] },
    ad: { id: select.adId ?? "m-ad-1", metaAdId: "META_AD_1", name: "Carousel 1", status: "paused", callToAction: "SHOP_NOW" },
    creative: null,
    images: [],
    productRefs: ["prod-a-1"],
  };
}

const perf = (objectId: string) => ({
  objectId, name: objectId, parentName: null, spendMicros: 1, impressions: 1, clicks: 1, ctr: 1, cpcMicros: 1, purchases: null, cpaMicros: null, roas: null,
});

const metaStats = {
  state: "ready",
  adSets: [perf("META_SET_1"), perf("META_SET_2")],
  ads: [perf("META_AD_1"), perf("META_AD_2")],
} as unknown as MetaStatsView;

const googleStats = { findings: [{ id: "f1" }], skipped: [], totals: {}, keywords: [] } as unknown as StatsView;

interface Harness {
  sources: KnowledgeSources;
  calls: { name: string; workspaceId: string; args: unknown[] }[];
}

function harness(overrides: Partial<KnowledgeSources> = {}): Harness {
  const calls: Harness["calls"] = [];
  const log =
    <Args extends unknown[], R>(name: string, fn: (...args: Args) => Promise<R>) =>
    async (workspaceId: string, ...args: Args): Promise<R> => {
      calls.push({ name, workspaceId, args });
      return fn(...args);
    };
  const base: KnowledgeSources = {
    connections: log("connections", async () => ({ google: "connected", meta: "connected", shopify: "connected" })),
    store: log("store", async () => ({
      storeName: "Alpha", storeUrl: A.websiteUrl, niche: "shoes", brandTone: null, brandVoice: null, targetAudience: null,
      crawledAt: null, activeCrawl: null, pendingCrawl: null,
    })),
    googleOverview: log("googleOverview", async (): Promise<GoogleOverview> => ({ campaigns: [], builds: [] })),
    metaOverview: log("metaOverview", async (): Promise<MetaOverview> => ({ campaigns: [], builds: [] })),
    googleCampaign: log("googleCampaign", async () => googleDetail()),
    googleStats: log("googleStats", async () => googleStats),
    googleOptimizerRuns: log("googleOptimizerRuns", async () => []),
    googleReview: log("googleReview", async () => ({
      adCopyPolicy: null, buildPolicyStatus: null, lastErrorCode: null, lastErrorAt: null, failedChanges: [],
    })),
    metaCampaign: log("metaCampaign", async (_campaignId: string, select: { adSetId: string | null; adId: string | null }) =>
      metaDetail(select),
    ),
    metaStats: log("metaStats", async () => metaStats),
    metaRecommendations: log("metaRecommendations", async () => ({ items: [], analysis: null })),
    metaReview: log("metaReview", async () => ({ adPolicy: null, launch: null, readiness: null })),
    shopify: log("shopify", async () => ({ counts: { total: 3, available: 2 }, products: [], productsTruncated: false })),
  };
  const sources = { ...base };
  for (const [key, fn] of Object.entries(overrides)) {
    (sources as Record<string, unknown>)[key] = log(key, fn as (...a: unknown[]) => Promise<unknown>);
  }
  return { sources, calls };
}

const GOOGLE_SOURCES = ["googleOverview", "googleCampaign", "googleStats", "googleOptimizerRuns", "googleReview"];
const META_SOURCES = ["metaOverview", "metaCampaign", "metaStats", "metaRecommendations", "metaReview"];

function googleCtx(extra: Partial<AssistantContext> = {}): AssistantContext {
  return { ...EMPTY_CONTEXT, platform: "google", campaign: { id: "g-camp-a", name: "Search — shoes", status: "enabled" }, ...extra };
}
function metaCtx(extra: Partial<AssistantContext> = {}): AssistantContext {
  return { ...EMPTY_CONTEXT, platform: "meta", campaign: { id: "m-camp-a", name: "Autumn sale", status: "paused" }, ...extra };
}

// ── scope ───────────────────────────────────────────────────────────────────

metaTest("scope follows context: none → workspace; Google / Meta campaign → that platform", () => {
  assert.equal(knowledgeScope(EMPTY_CONTEXT), "workspace");
  assert.equal(knowledgeScope({ ...EMPTY_CONTEXT, page: { path: "/app/reports", kind: "reports" } }), "workspace");
  assert.equal(knowledgeScope(googleCtx()), "google_campaign");
  assert.equal(knowledgeScope(metaCtx()), "meta_campaign");
});

metaTest("WORKSPACE scope reads both overviews, store and the Shopify sample — and no campaign detail", async () => {
  const h = harness();
  const k = await retrieveKnowledge(A, EMPTY_CONTEXT, h.sources);
  assert.equal(k.scope, "workspace");
  for (const key of ["workspace", "store", "google", "meta", "shopify"] as const) assert.equal(k[key].status, "ok", key);
  const names = h.calls.map((c) => c.name).sort();
  assert.deepEqual(names, ["connections", "googleOverview", "metaOverview", "shopify", "store"]);
  assert.deepEqual(h.calls.find((c) => c.name === "shopify")?.args, [{ productRefs: null }]);
});

// ── platform separation ─────────────────────────────────────────────────────

test("a GOOGLE campaign NEVER reads Meta — Meta and Shopify are not_in_scope", async () => {
  const h = harness();
  const k = await retrieveKnowledge(A, googleCtx(), h.sources);
  assert.equal(k.scope, "google_campaign");
  assert.equal(k.meta.status, "not_in_scope");
  assert.equal(k.shopify.status, "not_in_scope");
  assert.equal(k.google.status, "ok");
  const called = h.calls.map((c) => c.name);
  for (const name of META_SOURCES) assert.ok(!called.includes(name), `${name} was called for a Google question`);
  assert.ok(!called.includes("shopify"));
  assert.ok(!called.includes("googleOverview"), "a campaign question does not list every campaign");
});

metaTest("a META campaign NEVER reads Google — Google is not_in_scope", async () => {
  const h = harness();
  const k = await retrieveKnowledge(A, metaCtx(), h.sources);
  assert.equal(k.scope, "meta_campaign");
  assert.equal(k.google.status, "not_in_scope");
  assert.equal(k.meta.status, "ok");
  const called = h.calls.map((c) => c.name);
  for (const name of GOOGLE_SOURCES) assert.ok(!called.includes(name), `${name} was called for a Meta question`);
  assert.ok(!called.includes("metaOverview"));
});

metaTest("a Meta campaign reads ONLY the Shopify products its ad names — and never returns the raw refs", async () => {
  const h = harness();
  const k = await retrieveKnowledge(A, metaCtx(), h.sources);
  assert.deepEqual(h.calls.find((c) => c.name === "shopify")?.args, [{ productRefs: ["prod-a-1"] }]);
  const detail = (k.meta as { data: MetaCampaignKnowledge }).data.detail;
  assert.equal("productRefs" in detail, false, "a ref is a value on a row, not a resolved product");
});

// ── workspace isolation at the call boundary ────────────────────────────────

test("EVERY source call carries the authorized workspace id — in every scope", async () => {
  for (const ctx of [EMPTY_CONTEXT, googleCtx({ adGroup: { id: "g-ag-1", name: "Running" } }), metaCtx({ adSet: { id: "m-set-1", name: "x" } })]) {
    const h = harness();
    await retrieveKnowledge(A, ctx, h.sources);
    assert.ok(h.calls.length > 0);
    for (const call of h.calls) {
      assert.equal(call.workspaceId, A.id, `${call.name} was called with ${call.workspaceId}`);
      assert.ok(!JSON.stringify(call.args).includes(B_ID));
    }
  }
});

metaTest("campaign detail is read by the CONTEXT's campaign id, and Meta receives the context's ad set / ad", async () => {
  const h = harness();
  await retrieveKnowledge(A, metaCtx({ adSet: { id: "m-set-9", name: "S" }, ad: { id: "m-ad-9", name: "Ad" } }), h.sources);
  assert.deepEqual(h.calls.find((c) => c.name === "metaCampaign")?.args, ["m-camp-a", { adSetId: "m-set-9", adId: "m-ad-9" }]);
  for (const name of ["metaStats", "metaRecommendations"]) {
    assert.deepEqual(h.calls.find((c) => c.name === name)?.args, ["m-camp-a"]);
  }
});

// ── campaign-context narrowing ──────────────────────────────────────────────

test("a Google AD GROUP narrows ad groups, keywords and ads to it", async () => {
  const k = await retrieveKnowledge(A, googleCtx({ adGroup: { id: "g-ag-1", name: "Running" } }), harness().sources);
  assert.equal(k.google.status, "ok");
  const d = (k.google as { data: GoogleCampaignKnowledge }).data.detail;
  assert.deepEqual(d.adGroups.map((g) => g.id), ["g-ag-1"]);
  assert.deepEqual(d.keywords.map((kw) => kw.text), ["running shoes", "jogging shoes"]);
  assert.deepEqual(d.ads.map((a) => a.id), ["g-ad-1"]);
});

test("a Google AD narrows the ads to that one", async () => {
  const k = await retrieveKnowledge(A, googleCtx({ ad: { id: "g-ad-2", name: "Ad 222" } }), harness().sources);
  const d = (k.google as { data: GoogleCampaignKnowledge }).data.detail;
  assert.deepEqual(d.ads.map((a) => a.id), ["g-ad-2"]);
  assert.equal(d.keywords.length, 3, "an ad alone does not narrow keywords");
});

test("no narrowing without a child in context — the whole campaign is returned", async () => {
  const k = await retrieveKnowledge(A, googleCtx(), harness().sources);
  const d = (k.google as { data: GoogleCampaignKnowledge }).data.detail;
  assert.equal(d.adGroups.length, 2);
  assert.equal(d.keywords.length, 3);
});

metaTest("a Meta AD SET / AD narrows per-object figures to its Meta id", async () => {
  const k = await retrieveKnowledge(A, metaCtx({ adSet: { id: "m-set-1", name: "S" }, ad: { id: "m-ad-1", name: "A" } }), harness().sources);
  const m = (k.meta as { data: MetaCampaignKnowledge }).data;
  assert.equal(m.stats.status, "ok");
  const stats = (m.stats as { data: MetaStatsView }).data;
  assert.deepEqual(stats.adSets.map((r) => r.objectId), ["META_SET_1"]);
  assert.deepEqual(stats.ads.map((r) => r.objectId), ["META_AD_1"]);

  const whole = await retrieveKnowledge(A, metaCtx(), harness().sources);
  const all = ((whole.meta as { data: MetaCampaignKnowledge }).data.stats as { data: MetaStatsView }).data;
  assert.equal(all.adSets.length, 2);
  assert.equal(all.ads.length, 2);
});

test("Google findings move to recommendations and are not duplicated in stats", async () => {
  const k = await retrieveKnowledge(A, googleCtx(), harness().sources);
  const g = (k.google as { data: GoogleCampaignKnowledge }).data;
  assert.equal(g.recommendations.status, "ok");
  assert.equal((g.recommendations as { data: { findings: unknown[] } }).data.findings.length, 1);
  assert.equal("findings" in (g.stats as { data: object }).data, false);
});

// ── a failed read is never a finding ────────────────────────────────────────

metaTest("a failing source makes ITS section unavailable, with a reason and no data; the rest still load", async () => {
  const h = harness({ metaStats: async () => { throw new Error("mongo down"); } });
  const k = await retrieveKnowledge(A, metaCtx(), h.sources);
  const m = (k.meta as { data: MetaCampaignKnowledge }).data;
  assert.equal(m.stats.status, "unavailable");
  assert.ok("reason" in m.stats && m.stats.reason.length > 10);
  assert.ok(!("data" in m.stats), "an unavailable section carries no data — not an empty list");
  assert.equal(m.recommendations.status, "ok");
  assert.equal(k.store.status, "ok");
});

test("Google recommendations are unavailable when the stats they come from are", async () => {
  const k = await retrieveKnowledge(A, googleCtx(), harness({ googleStats: async () => null }).sources);
  const g = (k.google as { data: GoogleCampaignKnowledge }).data;
  assert.equal(g.stats.status, "unavailable");
  assert.equal(g.recommendations.status, "unavailable");
});

test("a campaign no longer recorded → its section is unavailable and nothing below it is read", async () => {
  const h = harness({ googleCampaign: async () => null });
  const k = await retrieveKnowledge(A, googleCtx(), h.sources);
  assert.equal(k.google.status, "unavailable");
  const called = h.calls.map((c) => c.name);
  for (const name of ["googleStats", "googleReview", "googleOptimizerRuns"]) assert.ok(!called.includes(name));
});

metaTest("a failing overview never fails the store or the other platform", async () => {
  const k = await retrieveKnowledge(A, EMPTY_CONTEXT, harness({ googleOverview: async () => { throw new Error("x"); } }).sources);
  assert.equal(k.google.status, "unavailable");
  assert.equal(k.meta.status, "ok");
  assert.equal(k.store.status, "ok");
});

// ── the drawer's summary ────────────────────────────────────────────────────

metaTest("the summary gives one line per section and says not-in-scope in words", async () => {
  const k = await retrieveKnowledge(A, metaCtx(), harness().sources);
  const lines = describeKnowledge(k);
  assert.deepEqual(lines.map((l) => l.key), ["workspace", "store", "google", "meta", "shopify"]);
  const google = lines.find((l) => l.key === "google");
  assert.equal(google?.status, "not_in_scope");
  assert.match(google?.detail ?? "", /Meta campaign, so Google Ads data was not read/);
  assert.match(lines.find((l) => l.key === "meta")?.detail ?? "", /campaign “Autumn sale” · ad set “India 25-44”/);
  assert.doesNotMatch(JSON.stringify(lines), /₹|\$|\d+(\.\d+)?%/, "the summary carries counts and states, never a figure");
});

// ── the read-only boundary, statically ──────────────────────────────────────

test("the knowledge layer imports nothing that calls a platform, fetches live, writes, or runs a model", () => {
  const dir = join(import.meta.dirname);
  const forbidden = [
    /google-ads\/api/, /google-ads\/stats\/sync/, /google-ads\/launch"/, /meta-ads\/api/, /meta-ads\/insights-refresh/,
    /meta-ads\/campaign-controls/, /meta-ads\/budget-controls/, /meta-ads\/recommendation-apply/, /meta-ads\/analysis-run/,
    /shopify\/api/, /shopify\/sync"/, /storage\//, /credentials/, /lib\/queue/, /\/ai\//, /anthropic/,
  ];
  for (const file of ["retrieve.ts", "sources.ts", "describe.ts", "types.ts"]) {
    const imports = [...readFileSync(join(dir, file), "utf8").matchAll(/from\s+["']([^"']+)["']/g)].map((m) => `${m[1]}"`);
    for (const spec of imports) {
      for (const pattern of forbidden) assert.doesNotMatch(spec, pattern, `${file} imports ${spec}`);
    }
  }
  // Every write-shaped repository verb is absent from the sources.
  const sources = readFileSync(join(dir, "sources.ts"), "utf8");
  assert.doesNotMatch(sources, /\b(create|upsert|update|delete|record|set|save|mark|decide|claim|append|replace|advance)[A-Z]\w*\(/);
});
