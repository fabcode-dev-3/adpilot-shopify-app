import { test, before, after, beforeEach, mock } from "node:test";
import { metaTest } from "../../testing/meta-test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { connectMongo } from "../mongo";
import { Pipeline } from "../models/Pipeline";
import { Campaign } from "../models/Campaign";
import { MetaPipeline } from "../models/MetaPipeline";
import { MetaAd, MetaAdSet, MetaCampaign } from "../models/MetaCampaign";
import { AssistantConversation, AssistantMessage } from "../models/AssistantConversation";
import { listAssistantMessages } from "./assistant";
import { postMessage, startConversation, type AssistantDeps } from "../../assistant/conversations";
import { repositoryContextLookups } from "../../assistant/context-lookups";
import { repositoryKnowledgeSources } from "../../assistant/knowledge/sources";
import { productionIntelSources } from "../../assistant/intel/sources";
import { parseAssistantReply } from "../../assistant/answer/reply";
import { modelFailureFallback } from "../../assistant/answer/grounding";
import type { AssistantModel, AssistantModelRequest, AssistantStreamModel } from "../../assistant/answer/model";
import type { AiResult } from "../../ai/anthropic";
import type { AssistantStreamEvent } from "../../assistant/stream";

// ─────────────────────────────────────────────────────────────────────────────
// REGRESSION: "The AI service returned a reply AutoAds AI could not read" on
// ordinary questions (2026-09-25).
//
// Root cause, reproduced against the live model: answers quote campaign names,
// and the model wrote those quotes UNESCAPED inside `{"answer": "..."}`, so the
// strict JSON parse threw and a correct answer became `malformed_response`.
// Second cause on "which campaign is live": the fact sheet carried stored names
// with the internal `[pipeline <id>]` / `[meta <id>]` markers, the model
// repeated them, and the checker rightly refused the answer for exposing an id.
//
// Against a REAL mongod with the production retrieval, fact sheet, checker and
// persistence. The fake model replies with RAW TEXT shaped like the live model's,
// and that text goes through the production reply parser exactly as the metered
// door does — so the parsing boundary is what is under test. Every question runs
// on the plain AND the streaming path.
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;
const A = { id: "ws-alpha", name: "Alpha", websiteUrl: "https://alpha.example" };
const USER = "user-1";
const NOW = new Date("2026-09-25T10:00:00Z");
const CONFIRMED = new Date("2026-09-24T08:00:00Z");
const GOOGLE_PIPELINE_ID = "c0faf539-e6bb-4b62-bb19-1a791fad077b";
const META_PIPELINE_ID = "8ce9e546-b3c0-42a1-844b-a77f6a7b7251";
const META_PAGE = { platform: "meta" as const, campaignId: "m-camp-a", pagePath: "/app/meta-campaigns/m-camp-a/stats" };
const MODELS = [Pipeline, Campaign, MetaPipeline, MetaCampaign, MetaAdSet, MetaAd, AssistantConversation, AssistantMessage] as const;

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

const insert = (model: { collection: { insertMany(docs: never[]): Promise<unknown> } }, docs: object[]) =>
  model.collection.insertMany(docs as never[]);

beforeEach(async () => {
  await Promise.all(MODELS.map((m) => (m as unknown as mongoose.Model<object>).deleteMany({})));
  // The screenshot's workspace: one paused campaign per platform, stored under
  // the names AutoAds AI really gave them — reconcile markers included.
  await insert(Pipeline, [{ _id: GOOGLE_PIPELINE_ID, workspaceId: A.id, name: "Testing-SAAS", campaignType: "rsa", objective: "leads", stage: "launched", createdAt: NOW }]);
  await insert(Campaign, [
    { _id: "g-camp-a", workspaceId: A.id, pipelineId: GOOGLE_PIPELINE_ID, googleCampaignId: "123456", campaignType: "rsa", campaignName: `Testing-SAAS [pipeline ${GOOGLE_PIPELINE_ID}]`, localStatus: "paused", statusConfirmedAt: CONFIRMED, budgetDailyMicros: 2_000_000_000, createdAt: NOW, launchedAt: CONFIRMED },
  ]);
  await insert(MetaPipeline, [{ _id: META_PIPELINE_ID, workspaceId: A.id, name: "Test-meta", campaignType: "meta_ad", objective: "website_traffic", stage: "launched", createdAt: NOW }]);
  await insert(MetaCampaign, [
    { _id: "m-camp-a", workspaceId: A.id, metaPipelineId: META_PIPELINE_ID, metaCampaignId: "120258028263540779", campaignName: `Test-meta [meta ${META_PIPELINE_ID}]`, objective: "OUTCOME_TRAFFIC", budgetDailyMinorUnits: 20000, currencyCode: "INR", localStatus: "paused", statusConfirmedAt: CONFIRMED, createdAt: NOW, launchedAt: CONFIRMED },
  ]);
  await insert(MetaAdSet, [{ _id: "m-set-a", workspaceId: A.id, campaignId: "m-camp-a", metaAdSetId: "MAS-1", name: "Test-meta ad set", localStatus: "paused", budgetDailyMinorUnits: 20000, createdAt: NOW }]);
  await insert(MetaAd, [{ _id: "m-ad-a", workspaceId: A.id, campaignId: "m-camp-a", adSetId: "m-set-a", metaAdId: "MA-1", name: "Test-meta ad", callToAction: "LEARN_MORE", localStatus: "paused", createdAt: NOW }]);
});

/** Exactly what the metered door does with a reply: the parser, or a classified failure. */
function viaDoor(raw: string): AiResult<unknown> {
  try {
    return { ok: true, value: parseAssistantReply(raw) };
  } catch (err) {
    return { ok: false, code: "malformed_response", message: "", retryable: true, reason: (err as { reasonCode?: string }).reasonCode ?? "parse_failed" };
  }
}

/** The names the fact sheet actually gave the model, as it would quote them. */
function quotedNames(prompt: string): string[] {
  const facts = prompt.slice(prompt.indexOf("<facts>"), prompt.indexOf("</facts>"));
  return [...facts.matchAll(/^- "([^"]+)" — /gm)].map((m) => m[1]);
}

type Mode = "plain" | "streaming";

function harness(mode: Mode, rawReply: (request: AssistantModelRequest) => string) {
  const requests: AssistantModelRequest[] = [];
  const model: AssistantModel = async (r) => {
    requests.push(r);
    return viaDoor(rawReply(r));
  };
  const streamModel: AssistantStreamModel = async (r, onText) => {
    requests.push(r);
    const raw = rawReply(r);
    for (let i = 0; i < raw.length; i += 9) onText(raw.slice(i, i + 9));
    return viaDoor(raw);
  };
  const deps: AssistantDeps = { lookups: repositoryContextLookups, sources: repositoryKnowledgeSources, model, streamModel, intel: productionIntelSources };
  const events: AssistantStreamEvent[] = [];
  return { deps, requests, events, sink: mode === "streaming" ? (e: AssistantStreamEvent) => void events.push(e) : undefined };
}

function assertAnswered(result: { ok: boolean; outcome?: string } & Record<string, unknown>, h: ReturnType<typeof harness>, mode: Mode) {
  assert.ok(result.ok);
  assert.equal(result.outcome, "answered", `expected an answer, got ${String(result.outcome)}`);
  if (mode === "streaming") {
    assert.ok(!h.events.some((e) => e.type === "reset"), "a checked answer is not retracted");
  }
}

async function lastAssistantText(conversationId: string): Promise<string> {
  const messages = await listAssistantMessages(A.id, conversationId);
  const last = messages.filter((m) => m.role === "assistant").at(-1)!;
  assert.equal(last.kind, "text");
  return last.content;
}

for (const mode of ["plain", "streaming"] as const) {
  metaTest(`[${mode}] 1. Meta campaign count — a reply quoting the name unescaped is answered`, async () => {
    const h = harness(mode, (r) => {
      const meta = quotedNames(r.prompt).find((n) => n.startsWith("Test-meta"))!;
      return `\`\`\`json\n{\n  "answer": "You have 1 Meta campaign: "${meta}", which is paused as last confirmed."\n}\n\`\`\``;
    });
    const res = await startConversation(A, USER, { content: "how many compaign we have in meta" }, h.deps, NOW, h.sink);
    assertAnswered(res as never, h, mode);
    assert.match(h.requests[0].prompt, /Meta campaigns \(1\):/);
    const saved = await lastAssistantText((res as { conversation: { _id: string } }).conversation._id);
    assert.equal(saved, 'You have 1 Meta campaign: "Test-meta", which is paused as last confirmed.');
  });

  metaTest(`[${mode}] 2. Meta ad-set count for the selected campaign`, async () => {
    const h = harness(mode, (r) => {
      assert.match(r.prompt, /Ad sets: 1/, "the count comes from the saved structure");
      return `{"answer": "The campaign "Test-meta" has 1 ad set."}`;
    });
    const res = await startConversation(A, USER, { content: "how many adset inside this?", context: META_PAGE }, h.deps, NOW, h.sink);
    assertAnswered(res as never, h, mode);
    assert.doesNotMatch(h.requests[0].prompt, /Google Ads campaigns/, "a Meta question is answered from Meta facts only");
  });

  metaTest(`[${mode}] 3. Which campaign is live — names reach the model without internal markers`, async () => {
    const h = harness(mode, (r) => {
      const names = quotedNames(r.prompt);
      // Campaigns AND builds are listed; every one must be the clean name.
      assert.deepEqual([...new Set(names)].sort(), ["Test-meta", "Testing-SAAS"], "clean names, no [pipeline …] / [meta …] marker");
      return `{"answer": "Neither campaign is live right now. Google Ads: "Testing-SAAS" is paused, and Meta: "Test-meta" is paused, as last confirmed — not a live read."}`;
    });
    const res = await startConversation(A, USER, { content: "which compaign is live right now ?" }, h.deps, NOW, h.sink);
    assertAnswered(res as never, h, mode);
    const prompt = h.requests[0].prompt;
    assert.doesNotMatch(prompt, /\[pipeline|\[meta|c0faf539|8ce9e546/);
  });

  test(`[${mode}] 4. Google/Meta comparison — a table with unescaped quotes is answered and kept as a table`, async () => {
    const h = harness(mode, () =>
      [
        "```json",
        '{"answer": "You have 1 Google Ads campaign and 1 Meta campaign, both paused.\\n\\n| Platform | Campaign | Status |\\n| --- | --- | --- |\\n| Google Ads | Testing-SAAS | Paused |\\n| Meta | Test-meta | Paused |\\n\\nThe Meta campaign "Test-meta" and the Google campaign "Testing-SAAS" are both paused as last confirmed."}',
        "```",
      ].join("\n"),
    );
    const res = await startConversation(A, USER, { content: "Compare my Google Ads and Meta campaigns." }, h.deps, NOW, h.sink);
    assertAnswered(res as never, h, mode);
    const saved = await lastAssistantText((res as { conversation: { _id: string } }).conversation._id);
    assert.ok(saved.includes("| --- | --- | --- |\n| Google Ads | Testing-SAAS | Paused |"));
    assert.match(h.requests[0].prompt, /Google Ads campaigns/);
    assert.match(h.requests[0].prompt, /Meta campaigns/);
  });

  test(`[${mode}] 5. A follow-up after a successful answer is answered too`, async () => {
    let turn = 0;
    const h = harness(mode, () => {
      turn += 1;
      return turn === 1
        ? `{"answer": "You have 1 Meta campaign: "Test-meta", which is paused."}`
        : `{"answer": "AutoAds AI does not have the ad sets of "Test-meta" in the data for this question. Open the campaign and ask again to see them."}`;
    });
    const first = await startConversation(A, USER, { content: "how many compaign we have in meta" }, h.deps, NOW, h.sink);
    assertAnswered(first as never, h, mode);
    const conversationId = (first as { conversation: { _id: string } }).conversation._id;

    const second = await postMessage(A, USER, conversationId, { content: "how many adset inside this ?" }, h.deps, NOW, h.sink);
    assertAnswered(second as never, h, mode);
    // The earlier answer is what the follow-up's "this" refers to, and it was given as history.
    assert.match(h.requests[1].prompt, /<history>[\s\S]*Assistant: You have 1 Meta campaign: "Test-meta"[\s\S]*<\/history>/);
    const kinds = (await listAssistantMessages(A.id, conversationId)).map((m) => `${m.role}/${m.kind}`);
    assert.deepEqual(kinds, ["user/text", "assistant/text", "user/text", "assistant/text"]);
  });
}

// ── the safety checks still apply to everything the lenient read accepts ───

test("an invented figure is still refused, even in a reply the lenient read accepted", async () => {
  const h = harness("plain", () => `{"answer": "You have 7 Meta campaigns, starting with "Test-meta"."}`);
  const res = await startConversation(A, USER, { content: "how many compaign we have in meta" }, h.deps, NOW);
  assert.ok(res.ok);
  assert.equal(res.outcome, "refused");
});

test("an internal id the model repeats is still refused (the checker remains the backstop)", async () => {
  const h = harness("plain", () => `{"answer": "Your campaign "Testing-SAAS [pipeline ${GOOGLE_PIPELINE_ID}]" is paused."}`);
  const res = await startConversation(A, USER, { content: "which compaign is live right now ?" }, h.deps, NOW);
  assert.ok(res.ok);
  assert.equal(res.outcome, "refused");
});

test("a genuinely malformed reply still shows 'could not read', and the server log says why without the reply", async () => {
  const warn = mock.method(console, "warn", () => undefined);
  try {
    const h = harness("streaming", () => `{"answer": "You have 1 Meta campaign: "Test-meta", and then the reply stops`);
    const res = await startConversation(A, USER, { content: "how many compaign we have in meta" }, h.deps, NOW, h.sink);
    assert.ok(res.ok);
    assert.equal(res.outcome, "model_failed");
    const saved = (await listAssistantMessages(A.id, (res as { conversation: { _id: string } }).conversation._id)).at(-1)!;
    assert.equal(saved.kind, "notice");
    assert.equal(saved.content, modelFailureFallback({ code: "malformed_response", message: "" }));
    assert.ok(h.events.some((e) => e.type === "reset"), "the unchecked preview is retracted");

    const logged = warn.mock.calls.map((c) => c.arguments.join(" ")).join("\n");
    assert.match(logged, /\[assistant\] model reply not usable: malformed_response \(json_syntax\)/);
    assert.doesNotMatch(logged, /Test-meta|reply stops|Meta campaign/);
  } finally {
    warn.mock.restore();
  }
});
