import { test } from "node:test";
import { metaTest } from "../../testing/meta-test";
import assert from "node:assert/strict";

import { buildFactSheet } from "./fact-sheet";
import { analyseQuestion } from "./question";
import { EMPTY_CONTEXT, type AssistantContext } from "../context";
import type {
  AssistantKnowledge,
  GoogleCampaignKnowledge,
  GoogleOverview,
  MetaCampaignKnowledge,
  MetaOverview,
  Section,
} from "../knowledge/types";

// The fact sheet is the ONLY business data the model sees. These tests pin that
// it carries no internal id, states absence in words, keeps the platforms apart,
// and includes heavy detail only when the question asks for it.

const NOW = new Date("2026-09-24T10:00:00Z");
const IDS = ["ws-alpha-0000", "g-camp-a-uuid", "g-ag-1-uuid", "g-ad-1-uuid", "META_SET_12345", "META_AD_67890", "mp-a-uuid", "m-camp-a-uuid", "prod-a-1-uuid", "asset-1-uuid"];

const ok = <T>(data: T): Section<T> => ({ status: "ok", data });

const base = {
  retrievedAt: NOW.toISOString(),
  workspace: ok({ id: "ws-alpha-0000", name: "Alpha Shoes", websiteUrl: "https://alpha.example", connections: { google: "connected", meta: "connected", shopify: "absent" } }),
  store: ok({
    storeName: "Alpha", storeUrl: "https://alpha.example", niche: "running shoes", brandTone: "friendly", brandVoice: null,
    targetAudience: "runners", crawledAt: "2026-09-01T00:00:00Z",
    activeCrawl: { crawledAt: "2026-09-01T00:00:00Z", pageCount: 12, productCount: 30, seeds: ["trail shoes"] }, pendingCrawl: null,
  }),
  shopify: ok({ counts: { total: 2, available: 1 }, products: [{ id: "prod-a-1-uuid", title: "Trail Runner", status: "active", priceMinMicros: 4_999_000_000, priceMaxMicros: null, currencyCode: "INR", totalInventory: 5, availableForAds: true, productUrl: null }], productsTruncated: false }),
};

const googleOverview: GoogleOverview = {
  campaigns: [{ id: "g-camp-a-uuid", name: "Search — shoes", campaignType: "rsa", status: "enabled", statusConfirmedAt: "2026-09-20T00:00:00Z", budgetDailyMicros: 500_000_000, launchedAt: "2026-09-01T00:00:00Z" }],
  builds: [],
};
const metaOverview: MetaOverview = {
  campaigns: [{ id: "m-camp-a-uuid", name: "Autumn sale", objective: "OUTCOME_TRAFFIC", status: "paused", statusConfirmedAt: null, budgetDailyMinorUnits: 50000, currencyCode: "INR", launchedAt: null }],
  builds: [],
};

function googleCampaign(): GoogleCampaignKnowledge {
  const keywords = Array.from({ length: 40 }, (_, i) => ({
    text: `shoe keyword ${i}`, matchType: "phrase", adGroupName: "Running", enabled: true, verdict: null, avgMonthlySearches: 100 + i, priorityLabel: null,
  }));
  return {
    detail: {
      campaign: { id: "g-camp-a-uuid", name: "Search — shoes", campaignType: "rsa", status: "enabled", statusConfirmedAt: null, budgetDailyMicros: 500_000_000, launchedAt: null, biddingStrategy: "maximize_clicks", locationCode: 2356 },
      build: { id: "p-a-uuid", objective: "sales", stage: "launched", landingPageUrl: null, targetMarketName: "India", languageCodes: [1000] },
      adGroups: [{ id: "g-ag-1-uuid", name: "Running", keywordCount: 40, finalUrl: null }],
      keywords,
      keywordsTruncated: false,
      ads: [{ id: "g-ad-1-uuid", adGroupId: "g-ag-1-uuid", googleAdId: "99887766554", headlineCount: 10, descriptionCount: 4 }],
      adCopy: { headlines: ["Fast shoes"], descriptions: ["Buy now"] },
    },
    stats: ok({
      window: { from: "2026-08-25", to: "2026-09-23", days: 30, timeZone: "Asia/Kolkata", timeZoneFallback: false, label: "Last 30 days (to yesterday)" },
      totals: { impressions: 12000, clicks: 340, costMicros: 12_345_670_000, conversions: 7, conversionValueMicros: null },
      derived: {
        ctr: { value: 340 / 12000 }, averageCpcMicros: { value: 36_310_794 }, conversionRate: { value: 7 / 340 },
        costPerConversionMicros: { value: 1_763_667_142 }, roas: { value: null, reason: "no conversion value is recorded" }, cpmMicros: { value: 1 },
      },
      coverage: { days: 30, daysWithData: 30, missingDays: [], complete: true },
      coverageNote: null,
      comparison: null,
      series: [{ dateKey: "2026-09-23", clicks: 11, costMicros: 400_000_000 }],
      headline: { key: "conversions", label: "Conversions", value: { value: 7 }, because: "sales" },
      keywords: [],
      currencyCode: "INR",
      refreshed: false,
    } as unknown as GoogleCampaignKnowledge["stats"] extends Section<infer S> ? S : never),
    recommendations: ok({ findings: [], skipped: [], optimizerRuns: [] }),
    review: ok({ adCopyPolicy: null, buildPolicyStatus: "passed", lastErrorCode: "policy_violation_pending", lastErrorAt: null, failedChanges: [] }),
  };
}

function metaCampaign(): MetaCampaignKnowledge {
  return {
    detail: {
      campaign: { id: "m-camp-a-uuid", name: "Autumn sale", objective: "OUTCOME_TRAFFIC", status: "paused", statusConfirmedAt: null, budgetDailyMinorUnits: 50000, currencyCode: "INR", launchedAt: null, metaPipelineId: "mp-a-uuid" },
      build: null,
      adSet: { id: "m-set-uuid", metaAdSetId: "META_SET_12345", name: "India 25-44", status: "paused", budgetDailyMinorUnits: 50000 },
      targeting: null,
      ad: { id: "m-ad-uuid", metaAdId: "META_AD_67890", name: "Carousel 1", status: "paused", callToAction: "SHOP_NOW" },
      creative: null,
      images: [{ id: "asset-1-uuid", status: "ready", source: "generated", placement: "feed", aspectRatio: "1:1", width: null, height: null, selected: true, uploadedToMeta: true, lastErrorCode: null }],
    },
    stats: ok({
      state: "never_refreshed", days: 30, since: null, until: null, currencyCode: null, timeZone: null, fetchedAt: null, attemptedAt: null,
      stale: false, partial: [], lastRefreshFailed: false, noDelivery: false, reachAvailable: false, effectiveStatus: null, tiles: [], trend: [], adSets: [], ads: [],
    }),
    recommendations: ok({ items: [], analysis: null }),
    review: { status: "unavailable", reason: "This could not be read just now." },
  };
}

function knowledge(scope: AssistantKnowledge["scope"], google: AssistantKnowledge["google"], meta: AssistantKnowledge["meta"]): AssistantKnowledge {
  return { ...base, scope, google, meta } as AssistantKnowledge;
}

const googleCtx: AssistantContext = { ...EMPTY_CONTEXT, platform: "google", campaign: { id: "g-camp-a-uuid", name: "Search — shoes", status: "enabled" } };
const metaCtx: AssistantContext = { ...EMPTY_CONTEXT, platform: "meta", campaign: { id: "m-camp-a-uuid", name: "Autumn sale", status: "paused" } };

function sheet(k: AssistantKnowledge, ctx: AssistantContext, question: string, overview: AssistantKnowledge | null = null) {
  return buildFactSheet({ primary: k, overview, context: ctx, analysis: analyseQuestion(question, ctx), now: NOW });
}

const NOT_META = { status: "not_in_scope" as const, reason: "This question is about a Google Ads campaign, so Meta data was not read." };
const NOT_GOOGLE = { status: "not_in_scope" as const, reason: "This question is about a Meta campaign, so Google Ads data was not read." };

// ── no internal identifiers ─────────────────────────────────────────────────

test("NO INTERNAL ID reaches the fact sheet — in any scope", () => {
  const sheets = [
    sheet(knowledge("workspace", ok(googleOverview), ok(metaOverview)), EMPTY_CONTEXT, "how is everything?"),
    sheet(knowledge("google_campaign", ok(googleCampaign()), NOT_META), googleCtx, "tell me everything about ads keywords and trend"),
    sheet(knowledge("meta_campaign", NOT_GOOGLE, ok(metaCampaign())), metaCtx, "tell me about the ad and images"),
  ];
  for (const s of sheets) {
    for (const id of [...IDS, "99887766554", "m-set-uuid", "m-ad-uuid", "p-a-uuid"]) {
      assert.ok(!s.text.includes(id), `the fact sheet contains the internal id ${id}`);
    }
    assert.doesNotMatch(s.text, /adpilot-shopify\/|storageKey|workspaceId/);
  }
});

test("error codes are words, not codes", () => {
  const s = sheet(knowledge("google_campaign", ok(googleCampaign()), NOT_META), googleCtx, "any errors?");
  assert.match(s.text, /last error: policy violation pending/);
  assert.doesNotMatch(s.text, /policy_violation_pending/);
});

// ── absence is stated ───────────────────────────────────────────────────────

test("an unavailable section says UNAVAILABLE with its reason; a never-refreshed campaign says so", () => {
  const s = sheet(knowledge("meta_campaign", NOT_GOOGLE, ok(metaCampaign())), metaCtx, "is the ad approved?");
  assert.match(s.text, /Review, launch and errors:\nUNAVAILABLE — This could not be read just now\./);
  assert.match(s.text, /No figures have been read from Meta for this campaign yet\./);
});

test("a missing value renders as not recorded / not available — never zero", () => {
  const s = sheet(knowledge("google_campaign", ok(googleCampaign()), NOT_META), googleCtx, "roas?");
  assert.match(s.text, /ROAS not available \(no conversion value is recorded\)/);
  assert.match(s.text, /conversion value not recorded/);
});

// ── platform separation ─────────────────────────────────────────────────────

metaTest("a GOOGLE campaign sheet carries no Meta facts — Meta is NOT INCLUDED with its reason", () => {
  const s = sheet(knowledge("google_campaign", ok(googleCampaign()), NOT_META), googleCtx, "how is it doing?");
  assert.match(s.text, /## META\nNOT INCLUDED — This question is about a Google Ads campaign/);
  assert.doesNotMatch(s.text, /Autumn sale|India 25-44/);
});

metaTest("a workspace question naming ONE platform includes only that platform", () => {
  const k = knowledge("workspace", ok(googleOverview), ok(metaOverview));
  const g = sheet(k, EMPTY_CONTEXT, "how are my Google Ads doing?");
  assert.match(g.text, /Search — shoes/);
  assert.doesNotMatch(g.text, /Autumn sale/);
  assert.match(g.text, /## META\nNOT INCLUDED — the question is about Google Ads only\./);

  const m = sheet(k, EMPTY_CONTEXT, "anything wrong on Facebook?");
  assert.match(m.text, /Autumn sale/);
  assert.doesNotMatch(m.text, /Search — shoes/);
});

metaTest("an EXPLICIT cross-platform ask on a campaign page adds both platforms' lists", () => {
  const overview = knowledge("workspace", ok(googleOverview), ok(metaOverview));
  const s = sheet(knowledge("meta_campaign", NOT_GOOGLE, ok(metaCampaign())), metaCtx, "how does this compare with my Google campaigns?", overview);
  assert.match(s.text, /## ACROSS THE BUSINESS — GOOGLE ADS\nGoogle Ads campaigns \(1\):\n- "Search — shoes"/);
  assert.match(s.text, /## ACROSS THE BUSINESS — META/);
  assert.doesNotMatch(s.text, /## GOOGLE ADS\nNOT INCLUDED/, "not both 'not included' and included");
});

// ── relevance ───────────────────────────────────────────────────────────────

test("the full keyword list only for a keyword question; a stats question lists none", () => {
  const k = knowledge("google_campaign", ok(googleCampaign()), NOT_META);
  const kw = sheet(k, googleCtx, "which keywords do I have?");
  assert.match(kw.text, /shoe keyword 39/);
  const vague = sheet(k, googleCtx, "tell me about it");
  assert.match(vague.text, /first 25 shown/);
  assert.doesNotMatch(vague.text, /shoe keyword 39/);
  const stats = sheet(k, googleCtx, "what was my spend?");
  assert.match(stats.text, /Keywords saved for this campaign: 40 \(not listed — not asked about\)/);
  assert.doesNotMatch(stats.text, /shoe keyword 0/);
});

test("the daily series only for a trend question", () => {
  const k = knowledge("google_campaign", ok(googleCampaign()), NOT_META);
  assert.match(sheet(k, googleCtx, "how did it change over the last week?").text, /- 2026-09-23: 11 clicks/);
  assert.doesNotMatch(sheet(k, googleCtx, "what did it cost?").text, /Daily \(date/);
});

test("Shopify rows only when products are asked about at workspace level", () => {
  const k = knowledge("workspace", ok(googleOverview), ok(metaOverview));
  assert.match(sheet(k, EMPTY_CONTEXT, "which products do I sell?").text, /"Trail Runner" — 4999\.00 INR/);
  assert.doesNotMatch(sheet(k, EMPTY_CONTEXT, "how are campaigns?").text, /Trail Runner/);
});

// ── money ───────────────────────────────────────────────────────────────────

test("money is rendered in major units with its currency; Meta minor units use the currency's exponent", () => {
  const g = sheet(knowledge("google_campaign", ok(googleCampaign()), NOT_META), googleCtx, "cost?");
  assert.match(g.text, /cost 12345\.67 INR/);
  const m = sheet(knowledge("meta_campaign", NOT_GOOGLE, ok(metaCampaign())), metaCtx, "budget?");
  assert.match(m.text, /Daily budget: 500\.00 INR/);
  const jpy = metaCampaign();
  jpy.detail.campaign.currencyCode = "JPY";
  jpy.detail.campaign.budgetDailyMinorUnits = 3000;
  assert.match(sheet(knowledge("meta_campaign", NOT_GOOGLE, ok(jpy)), metaCtx, "budget?").text, /Daily budget: 3000 JPY/);
});

test("a row missing a field renders, it does not throw", () => {
  const broken = googleCampaign();
  (broken.detail.campaign as { campaignType?: string }).campaignType = undefined;
  assert.doesNotThrow(() => sheet(knowledge("google_campaign", ok(broken), NOT_META), googleCtx, "status?"));
});
