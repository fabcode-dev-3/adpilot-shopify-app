import { test, before, after, beforeEach } from "node:test";
import { metaTest } from "../../testing/meta-test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { connectMongo } from "../mongo";
import { AssistantConversation, AssistantMessage } from "../models/AssistantConversation";
import { listAssistantMessages } from "./assistant";
import { postMessage, startConversation, type AssistantDeps } from "../../assistant/conversations";
import { repositoryContextLookups } from "../../assistant/context-lookups";
import { repositoryKnowledgeSources } from "../../assistant/knowledge/sources";
import { ANSWER_SYSTEM_PROMPT, EXTERNAL_ANSWER_SYSTEM_PROMPT } from "../../assistant/answer/prompt";
import { WITHHELD_EXTERNAL_TEXT } from "../../assistant/retention";
import type { AssistantModel, AssistantModelRequest } from "../../assistant/answer/model";
import type { ExternalSources } from "../../assistant/external/sources";
import type { AssistantContextLookups } from "../../assistant/resolve-context";
import type { AiResult } from "../../ai/anthropic";

// THE ASSISTANT ABOUT A CAMPAIGN THAT ALREADY EXISTS ON THE AD ACCOUNT, against a
// REAL mongod, with the production persistence, a FAKE model that records what it
// was sent, and FAKE live reads. Two workspaces.
//
// What is pinned: the answer is grounded in the LIVE facts only; the figures and the
// platform's campaign name are NEVER stored; a change request never reaches the
// model; a campaign on another workspace's account is a 404; and the AutoAds AI-
// campaign path is untouched.

let mongod: MongoMemoryServer;
const A = { id: "ws-alpha", name: "Alpha", websiteUrl: "https://alpha.example" };
const B = { id: "ws-beta", name: "Beta", websiteUrl: "https://beta.example" };
const USER = "user-1";
const NOW = new Date("2026-10-08T10:00:00Z");
const CAMPAIGN_ID = "9876543210";
const LIVE_NAME = "Brand search";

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

beforeEach(async () => {
  await Promise.all([AssistantConversation.deleteMany({}), AssistantMessage.deleteMany({})]);
});

// Each workspace's OWN connected account holds a different campaign.
const lookups: AssistantContextLookups = {
  ...repositoryContextLookups,
  async externalCampaign(workspaceId, platform, id) {
    return workspaceId === A.id && platform === "google" && id === CAMPAIGN_ID
      ? { id, name: LIVE_NAME, status: "ENABLED" }
      : null;
  },
};

interface ReadLog {
  reads: { workspaceId: string; platform: string; campaignId: string; days: number }[];
}

function liveSources(over: { facts?: "ok" | "fail" } = {}): { sources: ExternalSources; log: ReadLog } {
  const log: ReadLog = { reads: [] };
  const sources: ExternalSources = {
    async list() {
      return { google: null, meta: null };
    },
    async read(args) {
      log.reads.push({ ...args });
      return {
        header: {
          ok: true,
          header: { name: LIVE_NAME, status: "ENABLED", typeLabel: "SEARCH", dailyBudgetMicros: 50_000_000, budgetShared: false, currencyCode: "USD" },
        },
        facts:
          over.facts === "fail"
            ? { ok: false, message: "Google Ads did not answer." }
            : {
                ok: true,
                facts: {
                  windowLabel: "The last 7 days, in the ad account's timezone, excluding today.",
                  totals: {
                    spendMicros: 140_000_000, impressions: 3500, clicks: 175, ctr: 0.05, cpcMicros: 800_000,
                    conversions: 12, costPerConversionMicros: 11_666_667, roas: null,
                  },
                  series: [
                    { dateKey: "2026-10-06", impressions: 500, clicks: 25, costMicros: 20_000_000, conversions: 2, conversionValueMicros: null },
                  ],
                  breakdownLabel: "Ad groups",
                  breakdown: [
                    {
                      id: "1", name: "Running shoes", status: "ENABLED",
                      metrics: { spendMicros: 90_000_000, impressions: 2000, clicks: 100, ctr: 0.05, cpcMicros: 900_000, conversions: 7, costPerConversionMicros: 12_857_143, roas: null },
                    },
                  ],
                  errors: [],
                  report: null,
                },
              },
      };
    },
  };
  return { sources, log };
}

function fakeModel(reply: (r: AssistantModelRequest) => AiResult<unknown>, sources: ExternalSources) {
  const calls: AssistantModelRequest[] = [];
  const model: AssistantModel = async (request) => {
    calls.push(request);
    return reply(request);
  };
  const deps: AssistantDeps = { lookups, sources: repositoryKnowledgeSources, model, external: sources };
  return { calls, deps };
}

const answer = (text: string) => (): AiResult<unknown> => ({ ok: true, value: { answer: text } });
const HINT = { externalPlatform: "google" as const, externalCampaignId: CAMPAIGN_ID, pagePath: "/app/campaigns" };
const factsOf = (prompt: string) => prompt.slice(prompt.indexOf("<facts>"), prompt.indexOf("</facts>"));

// ── the answer ──────────────────────────────────────────────────────────────

test("a question about an existing campaign is answered from the LIVE facts, with the live system prompt", async () => {
  const { sources, log } = liveSources();
  const { calls, deps } = fakeModel(
    answer("“Brand search” spent 140.00 USD over the last 7 days and Google reported 12 conversions. This is a live read; AutoAds AI does not save it."),
    sources,
  );
  const started = await startConversation(A, USER, { content: "How is this campaign performing?", context: HINT }, deps, NOW);
  assert.ok(started.ok);
  assert.equal(started.outcome, "answered");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.system, EXTERNAL_ANSWER_SYSTEM_PROMPT);
  assert.notEqual(calls[0]!.system, ANSWER_SYSTEM_PROMPT);
  assert.doesNotMatch(calls[0]!.system, /as last confirmed, not live/);

  const facts = factsOf(calls[0]!.prompt);
  assert.match(facts, /read LIVE from Google Ads just now/);
  assert.match(facts, /Name: Brand search/);
  assert.match(facts, /Spend: 140\.00 USD/);
  assert.match(facts, /Running shoes \| 90\.00 USD/);
  // The platform's own campaign id is never given to the model.
  assert.ok(!facts.includes(CAMPAIGN_ID));
  // Read for THIS workspace's account only.
  assert.deepEqual(log.reads.map((r) => [r.workspaceId, r.platform, r.campaignId]), [[A.id, "google", CAMPAIGN_ID]]);
});

test("none of AutoAds AI's saved-campaign retrieval is used for an existing campaign", async () => {
  const { sources } = liveSources();
  const { calls, deps } = fakeModel(answer("Brand search is enabled."), sources);
  const started = await startConversation(A, USER, { content: "What is its status?", context: HINT }, deps, NOW);
  assert.ok(started.ok);
  const facts = factsOf(calls[0]!.prompt);
  assert.doesNotMatch(facts, /not found|Stats|saved in AutoAds AI earlier/i);
});

test("an INVENTED figure is refused, and so is the platform's campaign id", async () => {
  const { sources } = liveSources();
  const invented = await startConversation(A, USER, { content: "What did it spend?", context: HINT }, fakeModel(answer("It spent 98765.43 USD."), sources).deps, NOW);
  assert.ok(invented.ok);
  assert.equal(invented.outcome, "refused");

  const echoed = await startConversation(A, USER, { content: "which one?", context: HINT }, fakeModel(answer(`Campaign ${CAMPAIGN_ID} is enabled.`), sources).deps, NOW);
  assert.ok(echoed.ok);
  assert.equal(echoed.outcome, "refused");
});

test("a failed live read is stated as UNAVAILABLE — never presented as 'no data'", async () => {
  const { sources } = liveSources({ facts: "fail" });
  const { calls, deps } = fakeModel(answer("AutoAds AI could not read this campaign's figures just now, so I can't say how it is performing."), sources);
  const started = await startConversation(A, USER, { content: "How is it doing?", context: HINT }, deps, NOW);
  assert.ok(started.ok);
  assert.match(factsOf(calls[0]!.prompt), /UNAVAILABLE — Google Ads did not answer\./);
  assert.deepEqual(started.liveData, { requested: true, status: "unavailable", category: "unavailable", reason: "Google Ads did not answer." });
});

// ── what is stored ──────────────────────────────────────────────────────────

test("the answer's figures and the platform's campaign name are NEVER stored", async () => {
  const { sources } = liveSources();
  const { deps } = fakeModel(answer("“Brand search” spent 140.00 USD over the last 7 days."), sources);
  const started = await startConversation(A, USER, { content: "How is this campaign performing?", context: HINT }, deps, NOW);
  assert.ok(started.ok);

  // The RESPONSE carries the real answer and the live name…
  const shown = started.messages.find((m) => m.role === "assistant");
  assert.match(shown!.content, /140\.00 USD/);
  assert.equal(started.context.campaign?.name, LIVE_NAME);
  assert.equal(started.context.external, true);

  // …the DATABASE carries neither.
  const raw = JSON.stringify([
    await AssistantMessage.collection.find({}).toArray(),
    await AssistantConversation.collection.find({}).toArray(),
  ]);
  assert.doesNotMatch(raw, /140\.00|Brand search|Running shoes/);

  const stored = await listAssistantMessages(A.id, started.conversation._id);
  assert.equal(stored[1]!.content, WITHHELD_EXTERNAL_TEXT);
  assert.equal(stored[1]!.transientReason?.includes("not listed in spec §3.5.2"), true);
  // The question and the (neutral) context ARE kept.
  assert.equal(stored[0]!.content, "How is this campaign performing?");
  assert.equal(stored[0]!.context?.external, true);
  assert.equal(stored[0]!.context?.campaign?.id, CAMPAIGN_ID);
  assert.equal(stored[0]!.context?.campaign?.name, "Existing campaign");
});

test("a conversation started with no question is titled neutrally, not with the platform's name", async () => {
  const { sources } = liveSources();
  const { deps } = fakeModel(answer("x"), sources);
  const started = await startConversation(A, USER, { context: HINT }, deps, NOW);
  assert.ok(started.ok);
  assert.doesNotMatch(started.conversation.title, /Brand search/);
  assert.equal(started.conversation.context?.campaign?.name, "Existing campaign");
});

test("a LATER turn's history carries the placeholder, so no earlier figure is re-sent to the model", async () => {
  const { sources } = liveSources();
  const first = fakeModel(answer("“Brand search” spent 140.00 USD."), sources);
  const started = await startConversation(A, USER, { content: "How is it doing?", context: HINT }, first.deps, NOW);
  assert.ok(started.ok);

  const second = fakeModel(answer("It is enabled."), sources);
  const next = await postMessage(A, USER, started.conversation._id, { content: "And its status?", context: HINT }, second.deps, NOW);
  assert.ok(next.ok);
  const history = second.calls[0]!.prompt.slice(second.calls[0]!.prompt.indexOf("<history>"), second.calls[0]!.prompt.indexOf("</history>"));
  assert.doesNotMatch(history, /140\.00/);
});

// ── changes are not the assistant's to make ─────────────────────────────────

metaTest("a request to change the campaign NEVER reaches the model and creates no proposal", async () => {
  const { sources, log } = liveSources();
  const { calls, deps } = fakeModel(answer("should never be asked"), sources);
  const started = await startConversation(A, USER, { content: "Pause this campaign", context: HINT }, deps, NOW);
  assert.ok(started.ok);
  assert.equal(started.outcome, "action_refused");
  assert.equal(calls.length, 0);
  assert.equal(log.reads.length, 0, "no live read is spent on a refused request");
  assert.equal(started.proposal, null);
  const stored = await listAssistantMessages(A.id, started.conversation._id);
  assert.equal(stored[1]!.kind, "action");
  assert.match(stored[1]!.content, /use the controls on its row/);
  assert.match(stored[1]!.content, /Nothing was changed/);
});

// ── isolation ───────────────────────────────────────────────────────────────

test("a campaign on ANOTHER workspace's account is the same 404 as a nonexistent one, before any read or model call", async () => {
  const { sources, log } = liveSources();
  const { calls, deps } = fakeModel(answer("x"), sources);
  // B asks about A's campaign id, from B's own page: a different workspace's account does not hold it.
  const foreign = await startConversation(B, USER, { content: "How is it?", context: { ...HINT, pagePath: "/app/campaigns" } }, deps, NOW);
  const missing = await startConversation(A, USER, { content: "How is it?", context: { ...HINT, externalCampaignId: "111" } }, deps, NOW);
  assert.equal(foreign.ok, false);
  assert.deepEqual(foreign, missing);
  assert.equal(calls.length, 0);
  assert.equal(log.reads.length, 0);
});

test("an AutoAds AI campaign's turn is unchanged: no live external read is made", async () => {
  const { sources, log } = liveSources();
  const { calls, deps } = fakeModel(answer("Noted."), sources);
  const started = await startConversation(A, USER, { content: "What needs attention?", context: { pagePath: "/app/reports" } }, deps, NOW);
  assert.ok(started.ok);
  assert.equal(calls[0]!.system, ANSWER_SYSTEM_PROMPT);
  assert.equal(log.reads.length, 0);
});

// ── structure ───────────────────────────────────────────────────────────────

test("the Assistant imports no platform transport: live reads arrive only through lib/campaigns", () => {
  for (const f of ["lib/assistant/external/sources.ts", "lib/assistant/external/facts.ts", "lib/assistant/context-lookups.ts"]) {
    const src = readFileSync(f, "utf8");
    const specs = [...src.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]!);
    assert.ok(!specs.some((s) => /(google-ads\/api|meta-ads\/api|credentials)/.test(s)), `${f} imports a transport`);
  }
  const sources = readFileSync("lib/assistant/external/sources.ts", "utf8");
  assert.match(sources, /campaigns\/existing-reads/);
});

test("the facts module is pure: it loads no platform code, reads no clock and no environment", () => {
  const src = readFileSync("lib/assistant/external/facts.ts", "utf8").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(src, /process\.env|new Date\(|Date\.now|fetch\(|console\./);
  // Type-only imports of the reads module: nothing is loaded at runtime.
  assert.match(src, /import type \{[^}]*\} from "\.\.\/\.\.\/campaigns\/existing-reads"/);
});

test("the platform campaign id is never rendered into the facts", () => {
  const src = readFileSync("lib/assistant/external/facts.ts", "utf8").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(src, /campaignId|\.id\b/);
});
