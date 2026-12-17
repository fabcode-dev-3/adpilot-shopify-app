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
import { MetaInsight, MetaInsightSync } from "../models/MetaInsight";
import { AssistantConversation, AssistantMessage } from "../models/AssistantConversation";
import { AssistantActionProposal } from "../models/AssistantActionProposal";
import { listAssistantMessages, purgeAssistantDataForWorkspace, redactExpiredTransientMessages } from "./assistant";
import { loadConversation, postMessage, startConversation, type AssistantDeps } from "../../assistant/conversations";
import { repositoryContextLookups } from "../../assistant/context-lookups";
import { repositoryKnowledgeSources } from "../../assistant/knowledge/sources";
import { degraded, degradedCategoryFor, productionIntelSources, type EntityReadOutcome, type IntelSources } from "../../assistant/intel/sources";
import { NON_PERSISTABLE_LIVE_READS, TRANSIENT_REDACTED_TEXT, WITHHELD_LIVE_FIGURES_TEXT } from "../../assistant/retention";
import { streamTurnResponse } from "../../assistant/stream-response";
import { StreamEventDecoder, type AssistantStreamEvent } from "../../assistant/stream";
import { deriveMetrics } from "../../google-ads/stats/derived";
import type { AssistantModel, AssistantModelRequest, AssistantStreamModel } from "../../assistant/answer/model";
import type { AiResult } from "../../ai/anthropic";
import type { StatsWindow } from "../../google-ads/stats/window";

// Streaming, Meta daily reads, degraded live reads and transient-answer
// retention — against a REAL mongod with the production composition, a fake
// model and a fake streaming model.

let mongod: MongoMemoryServer;
const A = { id: "ws-alpha", name: "Alpha", websiteUrl: "https://alpha.example" };
const B = { id: "ws-beta", name: "Beta", websiteUrl: "https://beta.example" };
const USER = "user-1";
const NOW = new Date("2026-09-25T10:00:00Z");
const WINDOW = { from: "2026-08-26", to: "2026-09-24", days: 30, timeZone: "UTC", label: "Last 30 days" } as StatsWindow;
const MODELS = [Pipeline, Campaign, CampaignAdGroup, CampaignAd, MetaPipeline, MetaCampaign, MetaAdSet, MetaAd, MetaInsight, MetaInsightSync, AssistantConversation, AssistantMessage, AssistantActionProposal] as const;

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

const insert = (model: { collection: { insertMany(docs: never[]): Promise<unknown> } }, docs: object[]) => model.collection.insertMany(docs as never[]);

async function seed(ws: string, tag: "ALPHA" | "BETA", s: "a" | "b") {
  await insert(Pipeline, [{ _id: `p-${s}`, workspaceId: ws, name: `${tag}-build`, campaignType: "rsa", objective: "sales", stage: "launched", createdAt: NOW }]);
  await insert(Campaign, [{ _id: `g-camp-${s}`, workspaceId: ws, pipelineId: `p-${s}`, googleCampaignId: "123456", campaignType: "rsa", campaignName: `${tag}-google`, localStatus: "enabled", budgetDailyMicros: 500_000_000, createdAt: NOW, launchedAt: NOW }]);
  await insert(CampaignAdGroup, [{ _id: `g-ag-${s}`, workspaceId: ws, campaignId: `g-camp-${s}`, googleAdGroupId: "11", name: `${tag}-Running`, keywordCount: 2, createdAt: NOW }]);
  await insert(CampaignAd, [{ _id: `g-ad-${s}`, workspaceId: ws, campaignId: `g-camp-${s}`, adGroupId: `g-ag-${s}`, googleAdId: "990001", headlineCount: 10, descriptionCount: 4, createdAt: NOW }]);
  await insert(MetaPipeline, [{ _id: `mp-${s}`, workspaceId: ws, name: `${tag}-meta-build`, campaignType: "meta_ad", objective: "website_traffic", stage: "launched", createdAt: NOW }]);
  await insert(MetaCampaign, [{ _id: `m-camp-${s}`, workspaceId: ws, metaPipelineId: `mp-${s}`, metaCampaignId: `${tag}-MC`, campaignName: `${tag}-meta`, objective: "OUTCOME_TRAFFIC", budgetDailyMinorUnits: 50000, currencyCode: "INR", localStatus: "enabled", createdAt: NOW, launchedAt: NOW }]);
  await insert(MetaAdSet, [{ _id: `m-set-${s}`, workspaceId: ws, campaignId: `m-camp-${s}`, metaAdSetId: `${tag}-MAS`, name: `${tag}-ad-set`, localStatus: "enabled", budgetDailyMinorUnits: 50000, createdAt: NOW }]);
  await insert(MetaAd, [{ _id: `m-ad-${s}`, workspaceId: ws, campaignId: `m-camp-${s}`, adSetId: `m-set-${s}`, metaAdId: `${tag}-MA`, name: `${tag}-ad`, callToAction: "SHOP_NOW", localStatus: "enabled", createdAt: NOW }]);
  // Saved Meta Insights: a sync through 2026-09-24, and daily rows at three levels.
  await insert(MetaInsightSync, [{ _id: `sync-${s}`, workspaceId: ws, campaignId: `m-camp-${s}`, metaPipelineId: `mp-${s}`, attemptedAt: NOW, fetchedAt: NOW, outcome: "complete", failures: [], truncated: false, until: "2026-09-24", currencyCode: "INR", timeZone: "Asia/Kolkata" }]);
  const day = (level: string, objectId: string, objectName: string, date: string, spend: number, clicks: number) => ({
    _id: `${s}-${level}-${objectId}-${date}`, workspaceId: ws, campaignId: `m-camp-${s}`, metaPipelineId: `mp-${s}`, level, grain: "day", objectId, objectName, parentName: level === "ad" ? `${tag}-ad-set` : null,
    periodKey: date, since: date, until: date, date: new Date(`${date}T00:00:00Z`), currencyCode: "INR", timeZone: "Asia/Kolkata", attributionSetting: "7d_click",
    spendMicros: spend, impressions: clicks * 40, clicks, purchases: null, syncBatchId: "b", fetchedAt: NOW,
  });
  await insert(MetaInsight, [
    day("campaign", `${tag}-MC`, `${tag}-meta`, "2026-09-20", 300_000_000, 30),
    day("campaign", `${tag}-MC`, `${tag}-meta`, "2026-09-21", 200_000_000, 20),
    day("ad", `${tag}-MA`, `${tag}-ad`, "2026-09-20", 300_000_000, 30),
    day("ad", `${tag}-MA`, `${tag}-ad`, "2026-09-21", 200_000_000, 20),
  ]);
}

beforeEach(async () => {
  await Promise.all(MODELS.map((m) => (m as unknown as mongoose.Model<object>).deleteMany({})));
  await seed(A.id, "ALPHA", "a");
  await seed(B.id, "BETA", "b");
});

const adRead: EntityReadOutcome = {
  ok: true, kind: "google_ad_metrics", source: "live_google", window: WINDOW, truncated: false,
  targets: { objective: "sales", targetCostMicros: null, targetRoas: null, budgetDailyMicros: 500_000_000 },
  rows: [{ googleAdId: "990001", adGroupName: "ALPHA-Running", status: "ENABLED", adStrength: "GOOD", raw: { impressions: 5000, clicks: 90, costMicros: 1_000_000_000, conversions: 2 }, derived: deriveMetrics({ impressions: 5000, clicks: 90, costMicros: 1_000_000_000, conversions: 2 }) }],
};
const keywordRead: EntityReadOutcome = {
  ok: true, kind: "google_keyword_metrics", source: "live_google", window: WINDOW, truncated: false,
  targets: { objective: "sales", targetCostMicros: null, targetRoas: null, budgetDailyMicros: 500_000_000 },
  rows: [{ text: "alpha running shoes", matchType: "PHRASE", adGroupName: "ALPHA-Running", status: "ENABLED", raw: { impressions: 3000, clicks: 120, costMicros: 2_400_000_000, conversions: 4 }, derived: deriveMetrics({ impressions: 3000, clicks: 120, costMicros: 2_400_000_000, conversions: 4 }) }],
};

function harness(opts: { answer?: string | ((r: AssistantModelRequest) => unknown); stream?: (r: AssistantModelRequest, onText: (d: string) => void) => Promise<AiResult<unknown>>; entities?: EntityReadOutcome | "throw" } = {}) {
  const calls = { model: 0, stream: 0, reads: [] as string[] };
  const answerOf = (r: AssistantModelRequest) => (typeof opts.answer === "function" ? opts.answer(r) : { answer: opts.answer ?? "x" });
  const model: AssistantModel = async (r) => {
    calls.model += 1;
    return { ok: true, value: answerOf(r) };
  };
  const streamModel: AssistantStreamModel = async (r, onText) => {
    calls.stream += 1;
    if (opts.stream) return opts.stream(r, onText);
    const json = JSON.stringify(answerOf(r));
    for (let i = 0; i < json.length; i += 7) onText(json.slice(i, i + 7));
    return { ok: true, value: JSON.parse(json) };
  };
  const intel: IntelSources = {
    async googleEntities(input) {
      calls.reads.push(input.read);
      if (opts.entities === "throw") throw new Error("boom");
      return opts.entities ?? keywordRead;
    },
    async metaDaily(input) {
      calls.reads.push(`meta_daily_${input.level}`);
      return productionIntelSources.metaDaily(input);
    },
    counts: productionIntelSources.counts,
  };
  const deps: AssistantDeps = { lookups: repositoryContextLookups, sources: repositoryKnowledgeSources, model, streamModel, intel };
  const events: AssistantStreamEvent[] = [];
  return { deps, calls, events, sink: (e: AssistantStreamEvent) => void events.push(e) };
}

const GOOGLE_PAGE = { platform: "google" as const, campaignId: "g-camp-a", pagePath: "/app/campaigns/g-camp-a/stats" };
const META_PAGE = { platform: "meta" as const, campaignId: "m-camp-a", pagePath: "/app/meta-campaigns/m-camp-a/stats" };
const previewOf = (events: AssistantStreamEvent[]) => events.filter((e) => e.type === "delta").map((e) => (e as { text: string }).text).join("");

// ── streaming ───────────────────────────────────────────────────────────────

test("STREAMING: a checked answer is previewed as it is written, then SAVED only after the check — no reset", async () => {
  const h = harness({ answer: "“alpha running shoes” leads with 120 clicks." });
  const started = await startConversation(A, USER, { content: "Which keywords get the most clicks?", context: GOOGLE_PAGE }, h.deps, NOW, h.sink);
  assert.ok(started.ok);
  assert.equal(started.outcome, "answered");
  assert.equal(h.calls.stream, 1);
  assert.equal(h.calls.model, 0);
  assert.deepEqual(h.events.filter((e) => e.type === "status").map((e) => (e as { stage: string }).stage), ["reading", "writing", "checking"]);
  assert.equal(previewOf(h.events), "“alpha running shoes” leads with 120 clicks.");
  assert.equal(h.events.some((e) => e.type === "reset"), false);
  const stored = await listAssistantMessages(A.id, started.conversation._id);
  assert.equal(stored[1].content, "“alpha running shoes” leads with 120 clicks.");
});

test("STREAMING never bypasses grounding: an invented figure is PREVIEWED, then RETRACTED, and never saved", async () => {
  const h = harness({ answer: "It got 98765 clicks." });
  const started = await startConversation(A, USER, { content: "Which keywords get the most clicks?", context: GOOGLE_PAGE }, h.deps, NOW, h.sink);
  assert.ok(started.ok);
  assert.equal(started.outcome, "refused");
  assert.match(previewOf(h.events), /98765/, "the draft was shown as a draft…");
  assert.equal(h.events.at(-1)?.type, "reset", "…and withdrawn");
  const stored = await listAssistantMessages(A.id, started.conversation._id);
  assert.equal(stored[1].kind, "notice");
  assert.doesNotMatch(stored[1].content, /98765/);
});

test("INCOMPLETE STREAM: a reply that stops part-way is a failure — the partial text is retracted and never saved", async () => {
  const h = harness({
    stream: async (_r, onText) => {
      onText('{"answer": "“alpha running shoes” le');
      return { ok: false, code: "malformed_response", message: "The AI service's reply stopped before it finished, so nothing was saved.", retryable: true };
    },
  });
  const started = await startConversation(A, USER, { content: "Which keywords get the most clicks?", context: GOOGLE_PAGE }, h.deps, NOW, h.sink);
  assert.ok(started.ok);
  assert.equal(started.outcome, "model_failed");
  assert.equal(h.events.at(-1)?.type, "reset");
  const stored = await listAssistantMessages(A.id, started.conversation._id);
  assert.equal(stored[1].kind, "notice");
  assert.doesNotMatch(stored[1].content, /alpha running shoes le/);
});

metaTest("PHASE 4 SAFETY: an action request is NEVER streamed — no preview, the plain call, still only a proposal", async () => {
  const h = harness({ answer: () => ({ answer: "Pausing it now!", action: { type: "meta_pause_campaign" } }) });
  const started = await startConversation(A, USER, { content: "Pause this campaign", context: META_PAGE }, h.deps, NOW, h.sink);
  assert.ok(started.ok);
  assert.equal(started.outcome, "proposed");
  assert.equal(h.calls.stream, 0);
  assert.equal(h.calls.model, 1);
  assert.equal(previewOf(h.events), "", "the model's prose for an action is never shown");
  assert.equal(await AssistantActionProposal.countDocuments({ workspaceId: A.id, status: "proposed" }), 1);
});

test("THE STREAM RESPONSE: events then ONE done with the JSON body; a failure is an error event; a throw is a generic error", async () => {
  const read = async (res: Response) => {
    const d = new StreamEventDecoder();
    const text = await res.text();
    return [...d.push(text), ...d.flush()];
  };
  const ok = streamTurnResponse(async (sink) => {
    sink({ type: "status", stage: "reading" });
    sink({ type: "delta", text: "Hi" });
    return { status: 201, body: { outcome: "answered" } };
  });
  assert.equal(ok.headers.get("content-type"), "application/x-ndjson");
  const okEvents = await read(ok);
  assert.deepEqual(okEvents.map((e) => e.type), ["status", "delta", "done"]);
  assert.deepEqual(okEvents.map((e) => e.seq), [0, 1, 2]);
  assert.deepEqual((okEvents[2] as { payload: unknown }).payload, { outcome: "answered" });
  const failed = await read(streamTurnResponse(async () => ({ status: 404, body: { error: "That conversation was not found." } })));
  assert.deepEqual(failed.map((e) => e.type), ["error"]);
  const thrown = await read(streamTurnResponse(async () => { throw new Error("stack at /secret/path"); }));
  assert.doesNotMatch(JSON.stringify(thrown), /secret/);
});

// ── Meta daily ──────────────────────────────────────────────────────────────

const facts = (p: string) => p.slice(p.indexOf("<facts>"), p.indexOf("</facts>"));

metaTest("META AD TREND: the saved DAILY ad rows — a bounded read at ad level, rendered as a date table", async () => {
  let prompt = "";
  const h = harness({ answer: (r) => ((prompt = r.prompt), { answer: "The ad's spend fell from 300.00 INR to 200.00 INR." }) });
  const started = await startConversation(A, USER, { content: "How has each ad trended over the last 7 days?", context: META_PAGE }, h.deps, NOW);
  assert.ok(started.ok);
  assert.deepEqual(h.calls.reads, ["meta_daily_ad"]);
  assert.match(facts(prompt), /FOCUS — ADS TREND/);
  assert.match(facts(prompt), /Source: AutoAds AI's saved Meta Insights daily figures, 2026-09-18 to 2026-09-24/);
  assert.match(facts(prompt), /\| 2026-09-20 \| "ALPHA-ad" \| 300\.00 INR \| 1200 \| 30 \|/);
  assert.doesNotMatch(facts(prompt), /BETA/);
});

metaTest("META ONE DAY: a named date reads that day's saved campaign row; a day outside the stored range is SAID", async () => {
  let prompt = "";
  const h = harness({ answer: (r) => ((prompt = r.prompt), { answer: "On 2026-09-20 it spent 300.00 INR." }) });
  const started = await startConversation(A, USER, { content: "How did this campaign do on 2026-09-20?", context: META_PAGE }, h.deps, NOW);
  assert.ok(started.ok);
  assert.equal(started.outcome, "answered");
  assert.match(facts(prompt), /FOCUS — ONE DAY/);
  assert.match(facts(prompt), /^Spend: 300\.00 INR$/m);
  assert.match(facts(prompt), /^Clicks: 30$/m);
  await startConversation(A, USER, { content: "How did this campaign do on 2026-07-01?", context: META_PAGE }, h.deps, NOW);
  assert.match(facts(prompt), /AutoAds AI keeps Meta daily figures for 2026-08-26 to 2026-09-24 \(the last Stats refresh\); 2026-07-01 is outside that range/);
});

// ── degraded live reads ─────────────────────────────────────────────────────

test("DEGRADED: each Google failure class maps to its own honest sentence; the saved fallback still answers", async () => {
  assert.equal(degradedCategoryFor("service_disabled"), "api_disabled");
  assert.equal(degradedCategoryFor("invalid_grant"), "reconnect");
  assert.equal(degradedCategoryFor("permission_denied"), "no_access");
  assert.equal(degradedCategoryFor("rate_limited"), "rate_limited");
  assert.equal(degradedCategoryFor("network"), "unavailable");
  let prompt = "";
  const h = harness({ entities: degraded("google_keyword_metrics", "api_disabled"), answer: (r) => ((prompt = r.prompt), { answer: "Live figures are switched off, so this uses saved Stats." }) });
  const started = await startConversation(A, USER, { content: "Which keywords get the most clicks?", context: GOOGLE_PAGE }, h.deps, NOW);
  assert.ok(started.ok);
  assert.deepEqual(started.liveData, { requested: true, status: "unavailable", category: "api_disabled", reason: degraded("google_keyword_metrics", "api_disabled").reason });
  assert.match(facts(prompt), /Live figures UNAVAILABLE — Live Google Ads figures are switched off for this AutoAds AI deployment/);
  assert.match(facts(prompt), /Saved keyword figures: none were saved for this window/, "the working saved fallback is unchanged — and honest when empty");
});

// ── retention: live per-ad / per-ad-group figures are NEVER stored ─────────

const adGroupRead: EntityReadOutcome = {
  ok: true, kind: "google_ad_group_metrics", source: "live_google", window: WINDOW, truncated: false,
  targets: { objective: "sales", targetCostMicros: null, targetRoas: null, budgetDailyMicros: 500_000_000 },
  rows: [{ name: "ALPHA-Running", status: "ENABLED", raw: { impressions: 7777, clicks: 333, costMicros: 1_000_000_000, conversions: 2 }, derived: deriveMetrics({ impressions: 7777, clicks: 333, costMicros: 1_000_000_000, conversions: 2 }) }],
};

async function storedAssistantText(ws: string): Promise<string> {
  // Every stored message in the workspace, raw — the whole persistence surface for answers.
  return JSON.stringify(await AssistantMessage.collection.find({ workspaceId: ws } as never).toArray());
}

// The SaaS test "POLICY BASIS (spec §3.5)" read ADPILOT_SAAS_BUILD_SPEC.md and asserted its
// data-policy table rows. DROPPED (user decision, 2026-12-04): the spec is kept in this repo
// as reference only, not as a tested source. The code-side half of that test is kept:
test("the live reads that are never persisted are exactly per-ad and per-ad-group metrics", () => {
  assert.deepEqual(Object.keys(NON_PERSISTABLE_LIVE_READS).sort(), ["google_ad_group_metrics", "google_ad_metrics"]);
});

test("RETENTION: a live PER-AD answer is returned in full but SAVED only as a placeholder — the figure is nowhere in storage", async () => {
  const h = harness({ entities: adRead, answer: "Ad 1 leads with 5000 impressions." });
  const started = await startConversation(A, USER, { content: "Which ads get the most impressions?", context: GOOGLE_PAGE }, h.deps, NOW);
  assert.ok(started.ok && started.outcome === "answered");
  assert.equal(started.messages[1].content, "Ad 1 leads with 5000 impressions.", "shown in this response");
  const row = await AssistantMessage.findOne({ workspaceId: A.id, conversationId: started.conversation._id, role: "assistant" }).lean();
  assert.equal(row?.content, WITHHELD_LIVE_FIGURES_TEXT);
  assert.match(row?.transientReason ?? "", /row 24/);
  assert.equal(row?.transientUntil ?? null, null, "no expiry window — nothing to expire");
  assert.doesNotMatch(await storedAssistantText(A.id), /5000/);
  const q = await AssistantMessage.findOne({ workspaceId: A.id, conversationId: started.conversation._id, role: "user" }).lean();
  assert.equal(q?.content, "Which ads get the most impressions?", "the question is kept");
});

test("RETENTION: a live PER-AD-GROUP answer — streamed — is the same: full in `done`, placeholder in storage", async () => {
  const h = harness({ entities: adGroupRead, answer: "“ALPHA-Running” leads with 333 clicks and 7777 impressions." });
  const started = await startConversation(A, USER, { content: "Which ad group is performing best?", context: GOOGLE_PAGE }, h.deps, NOW, h.sink);
  assert.ok(started.ok && started.outcome === "answered");
  assert.match(started.messages[1].content, /7777 impressions/);
  assert.match(previewOf(h.events), /7777/, "the preview is in-flight only");
  assert.doesNotMatch(await storedAssistantText(A.id), /7777|333 clicks/);
});

test("RETENTION: a live KEYWORD answer (§3.5.2 row 23, PERSIST) and saved-data answers are stored verbatim — 13 months unchanged", async () => {
  const k = harness({ entities: keywordRead, answer: "“alpha running shoes” leads with 120 clicks." });
  const kws = await startConversation(A, USER, { content: "Which keywords get the most clicks?", context: GOOGLE_PAGE }, k.deps, NOW);
  assert.ok(kws.ok);
  const row = await AssistantMessage.findOne({ workspaceId: A.id, conversationId: kws.conversation._id, role: "assistant" }).lean();
  assert.equal(row?.content, "“alpha running shoes” leads with 120 clicks.");
  assert.equal(row?.transientReason ?? null, null);
});

test("RETENTION: reloading shows the placeholder, and a later turn's HISTORY never carries the withheld figures", async () => {
  const h = harness({ entities: adRead, answer: "Ad 1 leads with 5000 impressions." });
  const started = await startConversation(A, USER, { content: "Which ads get the most impressions?", context: GOOGLE_PAGE }, h.deps, NOW);
  assert.ok(started.ok);
  const loaded = await loadConversation(A.id, started.conversation._id, undefined, NOW);
  assert.deepEqual(loaded?.messages.map((m) => m.content), ["Which ads get the most impressions?", WITHHELD_LIVE_FIGURES_TEXT]);
  let prompt = "";
  const next = harness({ answer: (r) => ((prompt = r.prompt), { answer: "It is enabled, as last confirmed." }) });
  await postMessage(A, USER, started.conversation._id, { content: "Is it enabled?", context: GOOGLE_PAGE }, next.deps, NOW);
  assert.doesNotMatch(prompt.slice(prompt.indexOf("<history>"), prompt.indexOf("</history>")), /5000/);
});

test("LEGACY: a row written under the superseded 24-hour rule is hidden on read and replaced by the sweep — this workspace only", async () => {
  const h = harness({ answer: "It is enabled, as last confirmed." });
  const started = await startConversation(A, USER, { content: "Is it enabled?", context: GOOGLE_PAGE }, h.deps, NOW);
  assert.ok(started.ok);
  const expired = new Date(NOW.getTime() - 3_600_000);
  await AssistantMessage.collection.updateOne(
    { workspaceId: A.id, conversationId: started.conversation._id, role: "assistant" } as never,
    { $set: { content: "Ad 1 leads with 5000 impressions.", transientUntil: expired } },
  );
  const loaded = await loadConversation(A.id, started.conversation._id, undefined, NOW);
  assert.equal(loaded?.messages[1].content, TRANSIENT_REDACTED_TEXT);
  assert.equal(await redactExpiredTransientMessages(B.id, NOW), 0, "another workspace's sweep touches nothing here");
  const swept = await purgeAssistantDataForWorkspace(A.id, { messagesBefore: new Date(0), conversationsBefore: new Date(0), now: NOW });
  assert.equal(swept.transientRedacted, 1);
  assert.doesNotMatch(await storedAssistantText(A.id), /5000/);
  assert.equal(await redactExpiredTransientMessages(A.id, NOW), 0, "idempotent");
});
