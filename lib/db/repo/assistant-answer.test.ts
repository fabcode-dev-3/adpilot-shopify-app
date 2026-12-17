import { test, before, after, beforeEach } from "node:test";
import { metaTest } from "../../testing/meta-test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { connectMongo } from "../mongo";
import { Pipeline } from "../models/Pipeline";
import { Keyword } from "../models/Keyword";
import { Campaign, CampaignAd, CampaignAdGroup } from "../models/Campaign";
import { MetaPipeline } from "../models/MetaPipeline";
import { MetaAd, MetaAdSet, MetaCampaign } from "../models/MetaCampaign";
import { MetaRecommendation } from "../models/MetaRecommendation";
import { AssistantConversation, AssistantMessage } from "../models/AssistantConversation";
import { listAssistantMessages } from "./assistant";
import { postMessage, startConversation, type AssistantDeps } from "../../assistant/conversations";
import { repositoryContextLookups } from "../../assistant/context-lookups";
import { repositoryKnowledgeSources } from "../../assistant/knowledge/sources";
import { ANSWER_SYSTEM_PROMPT } from "../../assistant/answer/prompt";
import type { AssistantModel, AssistantModelRequest } from "../../assistant/answer/model";
import type { AiResult } from "../../ai/anthropic";

// THE GROUNDED-ANSWER FLOW against a REAL mongod, with the production context
// lookups and knowledge sources and a FAKE model that records exactly what it
// was sent. Two workspaces, every row marked `ALPHA-…` / `BETA-…`.
//
// What is pinned: the prompt carries only this workspace's facts for this
// context, never an internal id; the reply is checked before it is saved; every
// failure path saves the question and an honest notice.

let mongod: MongoMemoryServer;
const A = { id: "ws-alpha", name: "Alpha", websiteUrl: "https://alpha.example" };
const B = { id: "ws-beta", name: "Beta", websiteUrl: "https://beta.example" };
const USER = "user-1";
const NOW = new Date("2026-09-24T10:00:00Z");
const MODELS = [Pipeline, Keyword, Campaign, CampaignAdGroup, CampaignAd, MetaPipeline, MetaCampaign, MetaAdSet, MetaAd, MetaRecommendation, AssistantConversation, AssistantMessage] as const;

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
  await insert(Campaign, [{ _id: `g-camp-${s}`, workspaceId: ws, pipelineId: `p-${s}`, campaignType: "rsa", campaignName: `${tag}-google-campaign`, localStatus: "enabled", budgetDailyMicros: 250_000_000, biddingStrategy: "maximize_clicks", createdAt: NOW, launchedAt: NOW }]);
  await insert(CampaignAdGroup, [{ _id: `g-ag-${s}`, workspaceId: ws, campaignId: `g-camp-${s}`, googleAdGroupId: "1", name: `${tag}-group`, keywordCount: 1, createdAt: NOW }]);
  await insert(Keyword, [{ _id: `kw-${s}`, workspaceId: ws, pipelineId: `p-${s}`, text: `${tag}-running shoes`, matchType: "phrase", adGroupName: `${tag}-group`, enabled: true, createdAt: NOW }]);
  await insert(MetaPipeline, [{ _id: `mp-${s}`, workspaceId: ws, name: `${tag}-meta-build`, campaignType: "meta_ad", objective: "website_traffic", stage: "launched", createdAt: NOW }]);
  await insert(MetaCampaign, [{ _id: `m-camp-${s}`, workspaceId: ws, metaPipelineId: `mp-${s}`, metaCampaignId: `${tag}-MC`, campaignName: `${tag}-meta-campaign`, objective: "OUTCOME_TRAFFIC", budgetDailyMinorUnits: 50000, currencyCode: "INR", localStatus: "paused", createdAt: NOW, launchedAt: NOW }]);
  await insert(MetaAdSet, [{ _id: `m-set-${s}`, workspaceId: ws, campaignId: `m-camp-${s}`, metaAdSetId: `${tag}-MAS`, name: `${tag}-ad-set`, localStatus: "paused", budgetDailyMinorUnits: 50000, createdAt: NOW }]);
  await insert(MetaAd, [{ _id: `m-ad-${s}`, workspaceId: ws, campaignId: `m-camp-${s}`, adSetId: `m-set-${s}`, metaAdId: `${tag}-MA`, name: `${tag}-ad`, callToAction: "SHOP_NOW", localStatus: "paused", createdAt: NOW }]);
  await insert(MetaRecommendation, [{ _id: `rec-${s}`, workspaceId: ws, campaignId: `m-camp-${s}`, metaPipelineId: `mp-${s}`, rule: "low_ctr", type: "copy_update", title: `${tag}-recommendation`, rationale: "CTR is low.", confidence: "low", confidenceReason: "few clicks", fingerprint: `fp-${s}`, status: "pending", createdAt: NOW, updatedAt: NOW }]);
}

beforeEach(async () => {
  await Promise.all(MODELS.map((m) => (m as unknown as mongoose.Model<object>).deleteMany({})));
  await seed(A.id, "ALPHA", "a");
  await seed(B.id, "BETA", "b");
});

/** A fake model: records every request and answers with `reply(request)`. */
function fakeModel(reply: (request: AssistantModelRequest) => AiResult<unknown> | Promise<AiResult<unknown>>) {
  const calls: AssistantModelRequest[] = [];
  const model: AssistantModel = async (request) => {
    calls.push(request);
    return reply(request);
  };
  const deps: AssistantDeps = { lookups: repositoryContextLookups, sources: repositoryKnowledgeSources, model };
  return { calls, deps };
}

const answer = (text: string) => (): AiResult<unknown> => ({ ok: true, value: { answer: text } });

const META_PAGE = { platform: "meta" as const, campaignId: "m-camp-a", pagePath: "/app/meta-campaigns/m-camp-a/stats" };
const GOOGLE_PAGE = { platform: "google" as const, campaignId: "g-camp-a", pagePath: "/app/campaigns/g-camp-a/stats" };

const INTERNAL_IDS = /ws-alpha|ws-beta|m-camp-a|g-camp-a|mp-a\b|p-a\b|m-set-a|m-ad-a|g-ag-a|kw-a|rec-a|ALPHA-MAS?\b|ALPHA-MC\b|user-1/;

function factsOf(prompt: string): string {
  return prompt.slice(prompt.indexOf("<facts>"), prompt.indexOf("</facts>"));
}

// ── grounded answers ────────────────────────────────────────────────────────

metaTest("a GROUNDED answer is saved as the assistant's reply, and the question keeps its context", async () => {
  const { calls, deps } = fakeModel(answer("“ALPHA-meta-campaign” is paused, as last confirmed, with a daily budget of 500.00 INR."));
  const started = await startConversation(A, USER, { content: "How is this campaign set up?", context: META_PAGE }, deps, NOW);
  assert.ok(started.ok);
  assert.equal(started.outcome, "answered");

  const stored = await listAssistantMessages(A.id, started.conversation._id);
  assert.deepEqual(stored.map((m) => [m.role, m.kind]), [["user", "text"], ["assistant", "text"]]);
  assert.match(stored[1].content, /500\.00 INR/);
  assert.equal(stored[0].context?.campaign?.name, "ALPHA-meta-campaign");

  assert.equal(calls.length, 1);
  assert.equal(calls[0].workspaceId, A.id, "the model is metered against THIS workspace");
  assert.equal(calls[0].system, ANSWER_SYSTEM_PROMPT);
});

metaTest("an INVENTED figure is refused: the user sees an honest notice, never the unchecked text", async () => {
  const { deps } = fakeModel(answer("This campaign spent 98765.43 INR and made 41 sales."));
  const started = await startConversation(A, USER, { content: "What did it spend?", context: META_PAGE }, deps, NOW);
  assert.ok(started.ok);
  assert.equal(started.outcome, "refused");
  const stored = await listAssistantMessages(A.id, started.conversation._id);
  assert.equal(stored[1].kind, "notice");
  assert.doesNotMatch(stored[1].content, /98765|41 sales/);
  assert.match(stored[1].content, /couldn't produce an answer I could check/);
  assert.equal(stored[0].content, "What did it spend?", "the question is kept");
});

metaTest("an answer that echoes an INTERNAL ID is refused", async () => {
  const { deps } = fakeModel(answer("Campaign m-camp-a is paused."));
  const started = await startConversation(A, USER, { content: "status?", context: META_PAGE }, deps, NOW);
  assert.ok(started.ok);
  assert.equal(started.outcome, "refused");
});

// ── missing data ────────────────────────────────────────────────────────────

metaTest("MISSING DATA is stated in the facts, and an answer saying so passes", async () => {
  const { calls, deps } = fakeModel(answer("AutoAds AI has not read any figures from Meta for this campaign yet, so I can't say how it is performing."));
  const started = await startConversation(A, USER, { content: "How many clicks did it get?", context: META_PAGE }, deps, NOW);
  assert.ok(started.ok);
  assert.equal(started.outcome, "answered");
  assert.match(factsOf(calls[0].prompt), /No figures have been read from Meta for this campaign yet\./);
});

// ── the prompt's boundaries: workspace, platform, campaign ─────────────────

metaTest("META page: the facts carry THIS campaign, no Google facts, nothing of B's, and no internal id", async () => {
  const { calls, deps } = fakeModel(answer("Noted."));
  await startConversation(A, USER, { content: "What's going on with this campaign?", context: META_PAGE }, deps, NOW);
  const facts = factsOf(calls[0].prompt);
  assert.match(facts, /ALPHA-meta-campaign/);
  assert.match(facts, /ALPHA-ad-set/);
  assert.match(facts, /ALPHA-recommendation/);
  assert.doesNotMatch(facts, /ALPHA-google-campaign|ALPHA-running shoes/, "Google facts reached a Meta question");
  assert.match(facts, /## GOOGLE ADS\nNOT INCLUDED — This question is about a Meta campaign/);
  assert.doesNotMatch(calls[0].prompt, /BETA/);
  assert.doesNotMatch(calls[0].prompt, INTERNAL_IDS);
});

test("GOOGLE page: the facts carry this campaign and its keywords, no Meta facts", async () => {
  const { calls, deps } = fakeModel(answer("Noted."));
  await startConversation(A, USER, { content: "Which keywords does this use?", context: GOOGLE_PAGE }, deps, NOW);
  const facts = factsOf(calls[0].prompt);
  assert.match(facts, /ALPHA-google-campaign/);
  assert.match(facts, /ALPHA-running shoes/);
  assert.doesNotMatch(facts, /ALPHA-meta-campaign|ALPHA-ad-set|ALPHA-recommendation/);
  assert.doesNotMatch(calls[0].prompt, /BETA/);
  assert.doesNotMatch(calls[0].prompt, INTERNAL_IDS);
});

metaTest("CROSS-PLATFORM: an explicit ask on a Meta page adds the Google list — still nothing of B's", async () => {
  const { calls, deps } = fakeModel(answer("Your Google campaign “ALPHA-google-campaign” is enabled, as last confirmed."));
  const started = await startConversation(A, USER, { content: "How does this compare with my Google campaigns?", context: META_PAGE }, deps, NOW);
  assert.ok(started.ok);
  assert.equal(started.outcome, "answered");
  const facts = factsOf(calls[0].prompt);
  assert.match(facts, /## ACROSS THE BUSINESS — GOOGLE ADS\nGoogle Ads campaigns \(1\):\n- "ALPHA-google-campaign"/);
  assert.match(facts, /ALPHA-meta-campaign/);
  assert.doesNotMatch(calls[0].prompt, /BETA/);
  assert.doesNotMatch(calls[0].prompt, INTERNAL_IDS);
});

metaTest("WORKSPACE question naming Google only: no Meta facts at all", async () => {
  const { calls, deps } = fakeModel(answer("Noted."));
  await startConversation(A, USER, { content: "How are my Google Ads campaigns?", context: { pagePath: "/app" } }, deps, NOW);
  const facts = factsOf(calls[0].prompt);
  assert.match(facts, /ALPHA-google-campaign/);
  assert.doesNotMatch(facts, /ALPHA-meta-campaign/);
  assert.match(facts, /## META\nNOT INCLUDED — the question is about Google Ads only\./);
});

metaTest("WORKSPACE question across the business: both platforms' lists", async () => {
  const { calls, deps } = fakeModel(answer("Noted."));
  await startConversation(A, USER, { content: "How are all my campaigns doing?" }, deps, NOW);
  const facts = factsOf(calls[0].prompt);
  assert.match(facts, /ALPHA-google-campaign/);
  assert.match(facts, /ALPHA-meta-campaign/);
  assert.doesNotMatch(calls[0].prompt, /BETA/);
});

metaTest("AD SET context reaches the question's facts and the saved turn", async () => {
  const { calls, deps } = fakeModel(answer("Noted."));
  const started = await startConversation(A, USER, { content: "Tell me about this ad set", context: { ...META_PAGE, adSetId: "m-set-a" } }, deps, NOW);
  assert.ok(started.ok);
  assert.match(factsOf(calls[0].prompt), /The user is looking at: Meta campaign “ALPHA-meta-campaign” · ad set “ALPHA-ad-set”/);
  const stored = await listAssistantMessages(A.id, started.conversation._id);
  assert.equal(stored[0].context?.adSet?.name, "ALPHA-ad-set");
});

// ── workspace isolation ─────────────────────────────────────────────────────

metaTest("B's campaign as context, or B's conversation, is refused BEFORE the model is called", async () => {
  const { calls, deps } = fakeModel(answer("should never be asked"));
  const foreign = await startConversation(A, USER, { content: "peek", context: { platform: "meta", campaignId: "m-camp-b" } }, deps, NOW);
  assert.ok(!foreign.ok && foreign.status === 404);

  const b = await startConversation(B, USER, {}, deps, NOW);
  assert.ok(b.ok);
  const cross = await postMessage(A, USER, b.conversation._id, { content: "from A" }, deps, NOW);
  assert.ok(!cross.ok && cross.status === 404);
  assert.equal(calls.length, 0, "the model was called for a refused request");
  assert.equal(await AssistantMessage.countDocuments({}), 0);
});

// ── model failure ───────────────────────────────────────────────────────────

metaTest("a model TIMEOUT saves the question and a useful notice; nothing is shown as an answer", async () => {
  const { deps } = fakeModel(() => ({ ok: false, code: "timeout", message: "provider text", retryable: true }));
  const started = await startConversation(A, USER, { content: "How is it doing?", context: META_PAGE }, deps, NOW);
  assert.ok(started.ok);
  assert.equal(started.outcome, "model_failed");
  const stored = await listAssistantMessages(A.id, started.conversation._id);
  assert.deepEqual(stored.map((m) => [m.role, m.kind]), [["user", "text"], ["assistant", "notice"]]);
  assert.match(stored[1].content, /took too long/);
  assert.doesNotMatch(stored[1].content, /provider text/, "the provider's own words never reach the user");
});

metaTest("a RATE LIMIT and a model that THROWS are both handled as notices", async () => {
  const limited = fakeModel(() => ({ ok: false, code: "rate_limited_locally", message: "", retryable: true, retryAfterMs: 20_000 }));
  const r1 = await startConversation(A, USER, { content: "status?", context: META_PAGE }, limited.deps, NOW);
  assert.ok(r1.ok && r1.outcome === "model_failed");
  assert.match(r1.messages[1].content, /try again in about 20 seconds/);

  const throwing = fakeModel(() => {
    throw new Error("socket hang up");
  });
  const r2 = await startConversation(A, USER, { content: "status?", context: META_PAGE }, throwing.deps, NOW);
  assert.ok(r2.ok && r2.outcome === "model_failed");
  assert.equal(r2.messages[1].kind, "notice");
});

// ── conversation history ────────────────────────────────────────────────────

metaTest("HISTORY: the second question's prompt carries the first turn; a failed turn's notice is not replayed", async () => {
  let turn = 0;
  const { calls, deps } = fakeModel(() => {
    turn += 1;
    return turn === 2
      ? { ok: false, code: "timeout", message: "", retryable: true }
      : { ok: true, value: { answer: turn === 1 ? "“ALPHA-meta-campaign” is paused, as last confirmed." : "Noted." } };
  });
  const started = await startConversation(A, USER, { content: "Is it running?", context: META_PAGE }, deps, NOW);
  assert.ok(started.ok);
  await postMessage(A, USER, started.conversation._id, { content: "Why?", context: META_PAGE }, deps, NOW);
  await postMessage(A, USER, started.conversation._id, { content: "And the ad set?", context: META_PAGE }, deps, NOW);

  const third = calls[2].prompt;
  const history = third.slice(third.indexOf("<history>"), third.indexOf("</history>"));
  assert.match(history, /User \(asked about: Meta campaign “ALPHA-meta-campaign”\): Is it running\?/);
  assert.match(history, /Assistant: “ALPHA-meta-campaign” is paused/);
  assert.match(history, /User .*: Why\?/);
  assert.doesNotMatch(history, /took too long/);
  assert.equal((await listAssistantMessages(A.id, started.conversation._id)).length, 6);
});

metaTest("the QUESTION IS SAVED BEFORE the model is called — a crash mid-answer cannot lose it", async () => {
  let savedAtCallTime: string[] = [];
  const { deps } = fakeModel(async () => {
    savedAtCallTime = (await AssistantMessage.find({ workspaceId: A.id }).lean()).map((m) => `${m.role}:${m.content}`);
    return { ok: true, value: { answer: "Noted." } };
  });
  await startConversation(A, USER, { content: "Is it running?", context: META_PAGE }, deps, NOW);
  assert.deepEqual(savedAtCallTime, ["user:Is it running?"]);
});
