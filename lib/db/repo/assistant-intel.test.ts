import { test, before, after, beforeEach } from "node:test";
import { metaTest } from "../../testing/meta-test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { connectMongo } from "../mongo";
import { Pipeline } from "../models/Pipeline";
import { Campaign, CampaignAd, CampaignAdGroup } from "../models/Campaign";
import { MetaPipeline } from "../models/MetaPipeline";
import { MetaAd, MetaAdSet, MetaCampaign } from "../models/MetaCampaign";
import { AssistantConversation, AssistantMessage } from "../models/AssistantConversation";
import { AssistantActionProposal } from "../models/AssistantActionProposal";
import { listAssistantMessages } from "./assistant";
import { postMessage, startConversation, type AssistantDeps } from "../../assistant/conversations";
import { repositoryContextLookups } from "../../assistant/context-lookups";
import { repositoryKnowledgeSources } from "../../assistant/knowledge/sources";
import { ANSWER_SYSTEM_PROMPT } from "../../assistant/answer/prompt";
import { ACTION_SYSTEM_PROMPT } from "../../assistant/actions/intent";
import { deriveMetrics } from "../../google-ads/stats/derived";
import { productionIntelSources, type IntelSources, type EntityReadOutcome } from "../../assistant/intel/sources";
import type { AssistantModel, AssistantModelRequest } from "../../assistant/answer/model";
import type { StatsWindow } from "../../google-ads/stats/window";

// PHASE B against a REAL mongod: production context resolution and knowledge
// sources, a FAKE model, and a RECORDING fake for the intel reads (the live
// Google read and the counts), so "which reads did this question cause" is
// asserted, not assumed.

let mongod: MongoMemoryServer;
const A = { id: "ws-alpha", name: "Alpha", websiteUrl: "https://alpha.example" };
const B = { id: "ws-beta", name: "Beta", websiteUrl: "https://beta.example" };
const USER = "user-1";
const NOW = new Date("2026-09-25T10:00:00Z");
const MODELS = [Pipeline, Campaign, CampaignAdGroup, CampaignAd, MetaPipeline, MetaCampaign, MetaAdSet, MetaAd, AssistantConversation, AssistantMessage, AssistantActionProposal] as const;
const WINDOW = { from: "2026-08-26", to: "2026-09-24", days: 30, timeZone: "UTC", label: "Last 30 days" } as StatsWindow;

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await Promise.all([AssistantConversation.syncIndexes(), AssistantMessage.syncIndexes()]);
});
after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

async function seed(ws: string, tag: "ALPHA" | "BETA", s: "a" | "b") {
  const insert = (model: { collection: { insertMany(docs: never[]): Promise<unknown> } }, docs: object[]) => model.collection.insertMany(docs as never[]);
  await insert(Pipeline, [{ _id: `p-${s}`, workspaceId: ws, name: `${tag}-build`, campaignType: "rsa", objective: "sales", stage: "launched", createdAt: NOW }]);
  await insert(Campaign, [{ _id: `g-camp-${s}`, workspaceId: ws, pipelineId: `p-${s}`, googleCampaignId: "123456", campaignType: "rsa", campaignName: `${tag}-google`, localStatus: "enabled", budgetDailyMicros: 500_000_000, createdAt: NOW, launchedAt: NOW }]);
  await insert(CampaignAdGroup, [
    { _id: `g-ag-${s}1`, workspaceId: ws, campaignId: `g-camp-${s}`, googleAdGroupId: "11", name: `${tag}-Running`, keywordCount: 2, createdAt: NOW },
    { _id: `g-ag-${s}2`, workspaceId: ws, campaignId: `g-camp-${s}`, googleAdGroupId: "12", name: `${tag}-Trail`, keywordCount: 1, createdAt: NOW },
  ]);
  await insert(CampaignAd, [{ _id: `g-ad-${s}`, workspaceId: ws, campaignId: `g-camp-${s}`, adGroupId: `g-ag-${s}1`, googleAdId: "990001", headlineCount: 10, descriptionCount: 4, createdAt: NOW }]);
  await insert(MetaPipeline, [{ _id: `mp-${s}`, workspaceId: ws, name: `${tag}-meta-build`, campaignType: "meta_ad", objective: "website_traffic", stage: "launched", createdAt: NOW }]);
  await insert(MetaCampaign, [{ _id: `m-camp-${s}`, workspaceId: ws, metaPipelineId: `mp-${s}`, metaCampaignId: `${tag}-MC`, campaignName: `${tag}-meta`, objective: "OUTCOME_TRAFFIC", budgetDailyMinorUnits: 50000, currencyCode: "INR", localStatus: "enabled", createdAt: NOW, launchedAt: NOW }]);
  await insert(MetaAdSet, [{ _id: `m-set-${s}`, workspaceId: ws, campaignId: `m-camp-${s}`, metaAdSetId: `${tag}-MAS`, name: `${tag}-ad-set`, localStatus: "enabled", budgetDailyMinorUnits: 50000, createdAt: NOW }]);
  await insert(MetaAd, [{ _id: `m-ad-${s}`, workspaceId: ws, campaignId: `m-camp-${s}`, adSetId: `m-set-${s}`, metaAdId: `${tag}-MA`, name: `${tag}-ad`, callToAction: "SHOP_NOW", localStatus: "enabled", createdAt: NOW }]);
}

beforeEach(async () => {
  await Promise.all(MODELS.map((m) => (m as unknown as mongoose.Model<object>).deleteMany({})));
  await seed(A.id, "ALPHA", "a");
  await seed(B.id, "BETA", "b");
});

const liveKeywords: EntityReadOutcome = {
  ok: true, kind: "google_keyword_metrics", source: "live_google", window: WINDOW, truncated: false,
  targets: { objective: "sales", targetCostMicros: null, targetRoas: null, budgetDailyMicros: 500_000_000 },
  rows: [
    { text: "alpha running shoes", matchType: "PHRASE", adGroupName: "ALPHA-Running", status: "ENABLED", raw: { impressions: 3000, clicks: 120, costMicros: 2_400_000_000, conversions: 4 }, derived: deriveMetrics({ impressions: 3000, clicks: 120, costMicros: 2_400_000_000, conversions: 4 }) },
    { text: "alpha trail shoes", matchType: "EXACT", adGroupName: "ALPHA-Trail", status: "ENABLED", raw: { impressions: 1000, clicks: 50, costMicros: 900_000_000, conversions: 0 }, derived: deriveMetrics({ impressions: 1000, clicks: 50, costMicros: 900_000_000, conversions: 0 }) },
  ],
};

function harness(reply: (r: AssistantModelRequest) => unknown, entities: EntityReadOutcome | "throw" = liveKeywords) {
  const modelCalls: AssistantModelRequest[] = [];
  const reads: { kind: string; workspaceId: string; campaignId: string; windowDays?: number }[] = [];
  const model: AssistantModel = async (request) => {
    modelCalls.push(request);
    return { ok: true, value: reply(request) };
  };
  const intel: IntelSources = {
    async googleEntities(input) {
      reads.push({ kind: input.read, workspaceId: input.workspaceId, campaignId: input.campaignId, windowDays: input.windowDays });
      if (entities === "throw") throw new Error("socket hang up — token abc");
      return entities;
    },
    async metaDaily(input) {
      reads.push({ kind: `meta_daily_${input.level}`, workspaceId: input.workspaceId, campaignId: input.campaignId });
      // The production read — a bounded query of the stored daily rows in this real mongod.
      return productionIntelSources.metaDaily(input);
    },
    async counts(input) {
      reads.push({ kind: "counts", workspaceId: input.workspaceId, campaignId: input.campaignId });
      return input.platform === "google" ? { google: { keywordsResearched: 40, keywordsLaunchable: 3 }, meta: null } : { google: null, meta: { adSets: 1, ads: 1 } };
    },
  };
  const deps: AssistantDeps = { lookups: repositoryContextLookups, sources: repositoryKnowledgeSources, model, intel };
  return { deps, modelCalls, reads };
}

const GOOGLE_PAGE = { platform: "google" as const, campaignId: "g-camp-a", pagePath: "/app/campaigns/g-camp-a/stats" };
const META_PAGE = { platform: "meta" as const, campaignId: "m-camp-a", pagePath: "/app/meta-campaigns/m-camp-a/stats" };
const facts = (p: string) => p.slice(p.indexOf("<facts>"), p.indexOf("</facts>"));

// ── targeted retrieval ──────────────────────────────────────────────────────

test("A COUNT makes no live read — one saved count, and the facts carry the counts", async () => {
  const h = harness(() => ({ answer: "This campaign has 3 keywords sent to Google, in 2 ad groups." }));
  const started = await startConversation(A, USER, { content: "How many keywords are in this campaign?", context: GOOGLE_PAGE }, h.deps, NOW);
  assert.ok(started.ok);
  assert.equal(started.outcome, "answered");
  assert.deepEqual(h.reads.map((r) => r.kind), ["counts"]);
  assert.match(facts(h.modelCalls[0].prompt), /Keywords sent to Google at launch: 3/);
  assert.match(facts(h.modelCalls[0].prompt), /Ad groups: 2/);
});

test("A KEYWORD METRICS question makes EXACTLY ONE live read, for THIS workspace's campaign — and a grounded table answer is saved", async () => {
  const table = [
    "“alpha running shoes” gets the most clicks: 120.",
    "",
    "| # | Keyword | Clicks | Impressions | CTR | Cost |",
    "| --- | --- | --- | --- | --- | --- |",
    "| 1 | alpha running shoes | 120 | 3000 | 4.00% | 2400.00 INR |",
    "| 2 | alpha trail shoes | 50 | 1000 | 5.00% | 900.00 INR |",
    "",
    "Source: live Google Ads read, 2026-08-26 to 2026-09-24 (30 days).",
  ].join("\n");
  const h = harness(() => ({ answer: table }));
  const started = await startConversation(A, USER, { content: "Which keywords get the most clicks?", context: GOOGLE_PAGE }, h.deps, NOW);
  assert.ok(started.ok);
  assert.equal(started.outcome, "answered", "every number in the table is in the facts");
  assert.deepEqual(h.reads, [{ kind: "google_keyword_metrics", workspaceId: A.id, campaignId: "g-camp-a", windowDays: 30 }]);
  assert.match(facts(h.modelCalls[0].prompt), /FOCUS — KEYWORDS BY PERFORMANCE/);
  assert.match(h.modelCalls[0].prompt, /<answer_format>[\s\S]*markdown table copied from the FOCUS table[\s\S]*<\/answer_format>/);
  const stored = await listAssistantMessages(A.id, started.conversation._id);
  assert.match(stored[1].content, /\| 1 \| alpha running shoes \| 120 \|/);
  assert.ok(started.followUps.length > 0 && started.followUps.length <= 3);
});

test("GROUNDING still holds over tables: an invented figure in a row is refused and never shown", async () => {
  const h = harness(() => ({ answer: "| # | Keyword | Clicks |\n| --- | --- | --- |\n| 1 | alpha running shoes | 777 |" }));
  const started = await startConversation(A, USER, { content: "Which keywords get the most clicks?", context: GOOGLE_PAGE }, h.deps, NOW);
  assert.ok(started.ok);
  assert.equal(started.outcome, "refused");
  const stored = await listAssistantMessages(A.id, started.conversation._id);
  assert.doesNotMatch(stored[1].content, /777/);
  assert.deepEqual(started.followUps, []);
});

test("A named WINDOW reaches the live read ('last 7 days' → 7)", async () => {
  const h = harness(() => ({ answer: "“alpha running shoes” leads with 120 clicks." }));
  await startConversation(A, USER, { content: "Which keywords got the most clicks in the last 7 days?", context: GOOGLE_PAGE }, h.deps, NOW);
  assert.equal(h.reads[0].windowDays, 7);
});

metaTest("PLATFORM SEPARATION: a Meta question makes NO Google read and carries no Google facts", async () => {
  const h = harness(() => ({ answer: "AutoAds AI has not saved any Meta figures for this campaign yet." }));
  const started = await startConversation(A, USER, { content: "Which ad has the most impressions?", context: META_PAGE }, h.deps, NOW);
  assert.ok(started.ok);
  assert.deepEqual(h.reads, []);
  assert.doesNotMatch(facts(h.modelCalls[0].prompt), /ALPHA-google|keyword/i);
  assert.match(facts(h.modelCalls[0].prompt), /FOCUS — ADS BY PERFORMANCE/);
});

test("WORKSPACE ISOLATION: A's page naming B's campaign is refused before ANY read or model call", async () => {
  const h = harness(() => ({ answer: "x" }));
  const r = await startConversation(A, USER, { content: "Which keywords get the most clicks?", context: { platform: "google", campaignId: "g-camp-b" } }, h.deps, NOW);
  assert.equal(r.ok, false);
  assert.equal(h.reads.length + h.modelCalls.length, 0);
});

test("LIVE FAILURE: a thrown read becomes 'unavailable' in the facts (the error text never), and an honest answer is saved", async () => {
  const h = harness(() => ({ answer: "Live keyword figures could not be read just now, so I can't rank them." }), "throw");
  const started = await startConversation(A, USER, { content: "Which keywords get the most clicks?", context: GOOGLE_PAGE }, h.deps, NOW);
  assert.ok(started.ok);
  assert.equal(started.outcome, "answered");
  const f = facts(h.modelCalls[0].prompt);
  assert.match(f, /Live figures UNAVAILABLE — Google Ads could not be read just now\./);
  assert.doesNotMatch(f, /socket hang up|token abc/);
});

test("READ-ONLY REGRESSION: a plain question keeps Phase 3's exact system prompt", async () => {
  const h = harness(() => ({ answer: "“ALPHA-google” is enabled, as last confirmed." }));
  await startConversation(A, USER, { content: "Is this campaign enabled?", context: GOOGLE_PAGE }, h.deps, NOW);
  assert.equal(h.modelCalls[0].system, ANSWER_SYSTEM_PROMPT);
});

metaTest("PHASE 4 UNCHANGED: 'Pause this campaign' on Meta is still only a proposal — no Google read, no follow-ups", async () => {
  const h = harness(() => ({ answer: "", action: { type: "meta_pause_campaign" } }));
  const started = await startConversation(A, USER, { content: "Pause this campaign", context: META_PAGE }, h.deps, NOW);
  assert.ok(started.ok);
  assert.equal(started.outcome, "proposed");
  assert.equal(h.modelCalls[0].system, ACTION_SYSTEM_PROMPT);
  assert.deepEqual(h.reads, []);
  assert.deepEqual(started.followUps, []);
  assert.equal(await AssistantActionProposal.countDocuments({ workspaceId: A.id, status: "proposed" }), 1);
});

metaTest("CONVERSATION CONTEXT: a later turn on another platform re-plans for THAT platform", async () => {
  const h = harness(() => ({ answer: "“alpha running shoes” leads with 120 clicks." }));
  const started = await startConversation(A, USER, { content: "Which keywords get the most clicks?", context: GOOGLE_PAGE }, h.deps, NOW);
  assert.ok(started.ok);
  await postMessage(A, USER, started.conversation._id, { content: "Which ad has the most impressions?", context: META_PAGE }, h.deps, NOW);
  assert.deepEqual(h.reads.map((r) => r.kind), ["google_keyword_metrics"], "the Meta turn made no Google read");
  assert.doesNotMatch(facts(h.modelCalls[1].prompt), /alpha running shoes/, "Google rows are not carried into the Meta turn's facts");
});
