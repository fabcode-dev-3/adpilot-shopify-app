import { test, before, after, beforeEach } from "node:test";
import { metaTest } from "../../testing/meta-test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { connectMongo } from "../mongo";
import { Pipeline } from "../models/Pipeline";
import { Campaign } from "../models/Campaign";
import { MetaPipeline } from "../models/MetaPipeline";
import { MetaAd, MetaAdSet, MetaCampaign } from "../models/MetaCampaign";
import { MetaRecommendation } from "../models/MetaRecommendation";
import { AssistantConversation, AssistantMessage } from "../models/AssistantConversation";
import { AssistantActionProposal } from "../models/AssistantActionProposal";
import { ASSISTANT_TTL_SECONDS } from "../models/AssistantConversation";
import { claimAssistantActionProposal, INTERRUPTED_CODE, recoverStuckAssistantActionProposals, settleAssistantActionProposal } from "./assistant-actions";
import { INTERRUPTED_CODE as FLOW_INTERRUPTED_CODE, STUCK_EXECUTION_MS } from "../../assistant/actions/flow";
import { deleteAssistantConversation, deleteAssistantDataForWorkspace, listAssistantMessages, purgeAssistantDataForWorkspace } from "./assistant";
import { setMetaCampaignLocalStatus } from "./meta-campaigns";
import { decideAssistantAction, loadConversation, postMessage, startConversation, type AssistantDeps } from "../../assistant/conversations";
import { repositoryContextLookups } from "../../assistant/context-lookups";
import { repositoryKnowledgeSources } from "../../assistant/knowledge/sources";
import { ANSWER_SYSTEM_PROMPT } from "../../assistant/answer/prompt";
import { ACTION_SYSTEM_PROMPT } from "../../assistant/actions/intent";
import { productionActionPorts } from "../../assistant/actions/ports";
import type { ActionPorts } from "../../assistant/actions/flow";
import type { AssistantModel, AssistantModelRequest } from "../../assistant/answer/model";

// PHASE 4 GUIDED ACTIONS against a REAL mongod: the production context
// resolver, knowledge sources, proposal repository and conditional claims, with
// a FAKE model and FAKE execute ports standing in for the Meta services (which
// would call Meta). Everything else is the production composition.
//
// Two workspaces, every row tagged ALPHA / BETA.

let mongod: MongoMemoryServer;
const A = { id: "ws-alpha", name: "Alpha", websiteUrl: "https://alpha.example" };
const B = { id: "ws-beta", name: "Beta", websiteUrl: "https://beta.example" };
const USER = "user-1";
const NOW = new Date("2026-09-25T10:00:00Z");
const MODELS = [Pipeline, Campaign, MetaPipeline, MetaCampaign, MetaAdSet, MetaAd, MetaRecommendation, AssistantConversation, AssistantMessage, AssistantActionProposal] as const;

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await Promise.all([AssistantConversation.syncIndexes(), AssistantMessage.syncIndexes(), AssistantActionProposal.syncIndexes()]);
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

async function seed(ws: string, tag: "ALPHA" | "BETA", s: "a" | "b") {
  const insert = (model: { collection: { insertMany(docs: never[]): Promise<unknown> } }, docs: object[]) => model.collection.insertMany(docs as never[]);
  await insert(Pipeline, [{ _id: `p-${s}`, workspaceId: ws, name: `${tag}-build`, campaignType: "rsa", objective: "sales", stage: "launched", createdAt: NOW }]);
  await insert(Campaign, [{ _id: `g-camp-${s}`, workspaceId: ws, pipelineId: `p-${s}`, campaignType: "rsa", campaignName: `${tag}-google-campaign`, localStatus: "enabled", budgetDailyMicros: 250_000_000, biddingStrategy: "maximize_clicks", createdAt: NOW, launchedAt: NOW }]);
  await insert(MetaPipeline, [{ _id: `mp-${s}`, workspaceId: ws, name: `${tag}-meta-build`, campaignType: "meta_ad", objective: "website_traffic", stage: "launched", createdAt: NOW }]);
  await insert(MetaCampaign, [{ _id: `m-camp-${s}`, workspaceId: ws, metaPipelineId: `mp-${s}`, metaCampaignId: `${tag}-MC`, campaignName: `${tag}-meta-campaign`, objective: "OUTCOME_TRAFFIC", budgetDailyMinorUnits: 50000, currencyCode: "INR", localStatus: "enabled", createdAt: NOW, launchedAt: NOW }]);
  await insert(MetaAdSet, [{ _id: `m-set-${s}`, workspaceId: ws, campaignId: `m-camp-${s}`, metaAdSetId: `${tag}-MAS`, name: `${tag}-ad-set`, localStatus: "enabled", budgetDailyMinorUnits: 50000, createdAt: NOW }]);
  await insert(MetaAd, [{ _id: `m-ad-${s}`, workspaceId: ws, campaignId: `m-camp-${s}`, adSetId: `m-set-${s}`, metaAdId: `${tag}-MA`, name: `${tag}-ad`, callToAction: "SHOP_NOW", localStatus: "enabled", createdAt: NOW }]);
}

beforeEach(async () => {
  await Promise.all(MODELS.map((m) => (m as unknown as mongoose.Model<object>).deleteMany({})));
  await seed(A.id, "ALPHA", "a");
  await seed(B.id, "BETA", "b");
});

/** Production ports with the four Meta services replaced by recording fakes. */
function harness(reply: (request: AssistantModelRequest) => unknown) {
  const modelCalls: AssistantModelRequest[] = [];
  const executed: { port: string; args: unknown[] }[] = [];
  const model: AssistantModel = async (request) => {
    modelCalls.push(request);
    return { ok: true, value: reply(request) };
  };
  const actions: ActionPorts = {
    ...productionActionPorts,
    pause: async (ws, id, user) => {
      executed.push({ port: "pause", args: [ws, id, user] });
      // As the real service does after Meta confirms: the local snapshot, with its instant.
      await setMetaCampaignLocalStatus(ws, id, "paused", new Date());
      return { ok: true, status: "paused", changed: true, message: "Paused on Meta. The campaign has stopped delivering." };
    },
    resume: async (ws, id, user) => {
      executed.push({ port: "resume", args: [ws, id, user] });
      return { ok: false, code: "incomplete_launch", message: "This campaign's ad set or ad was never created, so it cannot be resumed.", httpStatus: 409 };
    },
    changeBudget: async (ws, id, amount, user) => {
      executed.push({ port: "changeBudget", args: [ws, id, amount, user] });
      return { ok: false, code: "budget_drift", message: "The budget on Meta differs from AutoAds AI's record. Nothing was changed.", httpStatus: 409 };
    },
    applyRecommendation: async (ws, id, recId, user) => {
      executed.push({ port: "applyRecommendation", args: [ws, id, recId, user] });
      return { ok: false, status: "failed", code: "x", message: "x", httpStatus: 409 };
    },
    audit: async () => {},
  };
  const deps: AssistantDeps = { lookups: repositoryContextLookups, sources: repositoryKnowledgeSources, model, actions };
  return { deps, actions, modelCalls, executed };
}

const META_PAGE = { platform: "meta" as const, campaignId: "m-camp-a", pagePath: "/app/meta-campaigns/m-camp-a/stats" };
const GOOGLE_PAGE = { platform: "google" as const, campaignId: "g-camp-a", pagePath: "/app/campaigns/g-camp-a/stats" };
const pauseReply = () => ({ answer: "I'll pause it.", action: { type: "meta_pause_campaign" } });

// ── the whole path ──────────────────────────────────────────────────────────

metaTest("PROPOSE → CONFIRM → DELEGATE → VERIFY: persisted, confirmed once, the actual result reported", async () => {
  const h = harness(pauseReply);
  const started = await startConversation(A, USER, { content: "Pause this campaign", context: META_PAGE }, h.deps, NOW);
  assert.ok(started.ok);
  assert.equal(started.outcome, "proposed");
  assert.equal(h.modelCalls[0].system, ACTION_SYSTEM_PROMPT, "a direct request gets the action prompt");
  assert.equal(h.executed.length, 0, "nothing runs on a proposal");

  const conversationId = started.conversation._id;
  const stored = await listAssistantMessages(A.id, conversationId);
  assert.deepEqual(stored.map((m) => [m.role, m.kind]), [["user", "text"], ["assistant", "action"]]);
  assert.doesNotMatch(stored[1].content, /I'll pause it/, "the model's prose is never shown for an action");
  assert.match(stored[1].content, /Pause the Meta campaign “ALPHA-meta-campaign”/);

  const row = await AssistantActionProposal.findOne({ workspaceId: A.id }).lean();
  assert.ok(row);
  assert.equal(row.status, "proposed");
  assert.equal(row.messageId, stored[1]._id, "the proposal points at the message that presented it");
  assert.equal(started.proposal?.id, row._id);

  const decided = await decideAssistantAction(A.id, USER, conversationId, row._id, "confirm", h.actions, NOW);
  assert.ok(decided.ok);
  assert.deepEqual(h.executed, [{ port: "pause", args: [A.id, "m-camp-a", USER] }]);
  assert.equal(decided.proposal.status, "executed");
  const settled = await AssistantActionProposal.findById(row._id).lean();
  assert.equal(settled?.result?.verified, true);
  assert.equal(settled?.confirmedByUserId, USER);
  assert.match(decided.messages[0].content, /^Done\. Paused on Meta\./);

  const loaded = await loadConversation(A.id, conversationId);
  assert.deepEqual(loaded?.messages.map((m) => m.kind), ["text", "action", "action"]);
  assert.equal(loaded?.proposals[0].status, "executed");
  assert.doesNotMatch(JSON.stringify(loaded?.proposals), /m-camp-a|ALPHA-MC|targetFingerprint|user-1/);
});

metaTest("DUPLICATE CONFIRMATION against the real conditional claim: two concurrent presses run the action ONCE", async () => {
  const h = harness(pauseReply);
  const started = await startConversation(A, USER, { content: "Pause this campaign", context: META_PAGE }, h.deps, NOW);
  assert.ok(started.ok && started.proposal);
  const id = started.proposal.id;
  const results = await Promise.all([1, 2, 3].map(() => decideAssistantAction(A.id, USER, started.conversation._id, id, "confirm", h.actions, NOW)));
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.ok(results.filter((r) => !r.ok).every((r) => !r.ok && r.status === 409));
  assert.equal(h.executed.length, 1);
  const replay = await decideAssistantAction(A.id, USER, started.conversation._id, id, "confirm", h.actions, NOW);
  assert.equal(replay.ok, false);
  assert.equal(h.executed.length, 1);
});

metaTest("FAILED DELEGATION is stored and shown as not done, in the service's own words", async () => {
  const h = harness(() => ({ answer: "", action: { type: "meta_resume_campaign" } }));
  const started = await startConversation(A, USER, { content: "Resume this campaign", context: META_PAGE }, h.deps, NOW);
  assert.ok(started.ok && started.proposal);
  const decided = await decideAssistantAction(A.id, USER, started.conversation._id, started.proposal.id, "confirm", h.actions, NOW);
  assert.ok(decided.ok);
  assert.equal(decided.proposal.status, "failed");
  assert.match(decided.messages[0].content, /^Not done\. This campaign's ad set or ad was never created/);
  const row = await AssistantActionProposal.findById(started.proposal.id).lean();
  assert.equal(row?.result?.code, "incomplete_launch");
});

metaTest("STALE against real rows: the ad set budget moved after the proposal → refused, nothing sent", async () => {
  const h = harness(() => ({ answer: "", action: { type: "meta_set_daily_budget", dailyBudget: "600" } }));
  const started = await startConversation(A, USER, { content: "set the daily budget to 600", context: META_PAGE }, h.deps, NOW);
  assert.ok(started.ok && started.proposal);
  assert.match((await listAssistantMessages(A.id, started.conversation._id))[1].content, /from 500\.00 INR to 600\.00 INR/);
  await MetaAdSet.collection.updateOne({ _id: "m-set-a" as never, workspaceId: A.id }, { $set: { budgetDailyMinorUnits: 55000 } });
  const decided = await decideAssistantAction(A.id, USER, started.conversation._id, started.proposal.id, "confirm", h.actions, NOW);
  assert.ok(decided.ok);
  assert.equal(decided.proposal.status, "stale");
  assert.equal(h.executed.length, 0);
});

// ── isolation ───────────────────────────────────────────────────────────────

metaTest("WORKSPACE ISOLATION: B's proposal cannot be confirmed through A — by conversation or by proposal id", async () => {
  const h = harness(pauseReply);
  const inB = await startConversation(B, USER, { content: "Pause this campaign", context: { platform: "meta", campaignId: "m-camp-b", pagePath: "/app/meta-campaigns/m-camp-b/stats" } }, h.deps, NOW);
  assert.ok(inB.ok && inB.proposal);
  const inA = await startConversation(A, USER, { content: "hello" , context: META_PAGE }, harness(() => ({ answer: "Hello." })).deps, NOW);
  assert.ok(inA.ok);

  const viaBConversation = await decideAssistantAction(A.id, USER, inB.conversation._id, inB.proposal.id, "confirm", h.actions, NOW);
  const viaAConversation = await decideAssistantAction(A.id, USER, inA.conversation._id, inB.proposal.id, "confirm", h.actions, NOW);
  for (const r of [viaBConversation, viaAConversation]) {
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.status, 404);
  }
  assert.equal((await AssistantActionProposal.findById(inB.proposal.id).lean())?.status, "proposed", "B's proposal is untouched");
  assert.equal(h.executed.length, 0);

  // A's page naming B's campaign never resolves, so no model call and no proposal.
  const smuggled = await postMessage(A, USER, inA.conversation._id, { content: "Pause this campaign", context: { platform: "meta", campaignId: "m-camp-b" } }, h.deps, NOW);
  assert.equal(smuggled.ok, false);
  assert.equal(await AssistantActionProposal.countDocuments({ workspaceId: A.id }), 0);
});

metaTest("PLATFORM SEPARATION: a Google campaign page refuses every action — no proposal, no Meta call", async () => {
  const h = harness(pauseReply);
  const started = await startConversation(A, USER, { content: "Pause this campaign", context: GOOGLE_PAGE }, h.deps, NOW);
  assert.ok(started.ok);
  assert.equal(started.outcome, "action_refused");
  assert.equal(started.proposal, null);
  const stored = await listAssistantMessages(A.id, started.conversation._id);
  assert.equal(stored[1].kind, "action");
  assert.match(stored[1].content, /can't change Google Ads campaigns/);
  assert.equal(await AssistantActionProposal.countDocuments({}), 0);
  assert.equal(h.executed.length, 0);
});

// ── read-only regression ────────────────────────────────────────────────────

metaTest("READ-ONLY REGRESSION: a question gets Phase 3's exact prompt and answer, and a smuggled `action` is ignored", async () => {
  // The model (or an injected fact) tries to add an action to a plain question.
  const h = harness(() => ({ answer: "“ALPHA-meta-campaign” is active, as last confirmed.", action: { type: "meta_pause_campaign" } }));
  const started = await startConversation(A, USER, { content: "Should I pause this campaign?", context: META_PAGE }, h.deps, NOW);
  assert.ok(started.ok);
  assert.equal(h.modelCalls[0].system, ANSWER_SYSTEM_PROMPT, "the read-only prompt is unchanged");
  assert.equal(started.outcome, "answered");
  assert.equal(started.proposal, null);
  const stored = await listAssistantMessages(A.id, started.conversation._id);
  assert.deepEqual(stored.map((m) => [m.role, m.kind]), [["user", "text"], ["assistant", "text"]]);
  assert.match(stored[1].content, /is active, as last confirmed/);
  assert.equal(await AssistantActionProposal.countDocuments({}), 0);
  assert.equal(h.executed.length, 0);
});

// ── lifecycle of the rows ───────────────────────────────────────────────────

metaTest("proposals go with their conversation, with the workspace cascade (this workspace only), and by age", async () => {
  const h = harness(pauseReply);
  const a1 = await startConversation(A, USER, { content: "Pause this campaign", context: META_PAGE }, h.deps, NOW);
  const b1 = await startConversation(B, USER, { content: "Pause this campaign", context: { platform: "meta", campaignId: "m-camp-b" } }, h.deps, NOW);
  assert.ok(a1.ok && b1.ok);
  assert.equal(await AssistantActionProposal.countDocuments({}), 2);

  assert.ok(await deleteAssistantConversation(A.id, a1.conversation._id));
  assert.equal(await AssistantActionProposal.countDocuments({ workspaceId: A.id }), 0);
  assert.equal(await AssistantActionProposal.countDocuments({ workspaceId: B.id }), 1);

  const a2 = await startConversation(A, USER, { content: "Pause this campaign", context: META_PAGE }, h.deps, NOW);
  assert.ok(a2.ok);
  const removed = await deleteAssistantDataForWorkspace(A.id);
  assert.equal(removed.proposals, 1);
  assert.equal(await AssistantActionProposal.countDocuments({ workspaceId: B.id }), 1, "B untouched by A's cascade");

  const swept = await purgeAssistantDataForWorkspace(B.id, {
    messagesBefore: new Date(NOW.getTime() + 1),
    conversationsBefore: new Date(0),
  });
  assert.equal(swept.proposals, 1);
});

// ── crash recovery against the real conditional updates ─────────────────────

async function crashedProposal() {
  const h = harness(pauseReply);
  const started = await startConversation(A, USER, { content: "Pause this campaign", context: META_PAGE }, h.deps, NOW);
  assert.ok(started.ok && started.proposal);
  // Claimed, then the process died: no settle ever ran.
  assert.ok(await claimAssistantActionProposal(A.id, { conversationId: started.conversation._id, proposalId: started.proposal.id, userId: USER, now: NOW }));
  return { h, conversationId: started.conversation._id, proposalId: started.proposal.id };
}

metaTest("CRASH RECOVERY on open: a stuck `executing` row becomes failed/interrupted, is NEVER re-run, and a confirm is refused", async () => {
  const { h, conversationId, proposalId } = await crashedProposal();

  // Within the threshold: untouched.
  const soon = await loadConversation(A.id, conversationId, h.actions, new Date(NOW.getTime() + 60_000));
  assert.equal(soon?.proposals[0].status, "executing");

  const later = new Date(NOW.getTime() + STUCK_EXECUTION_MS);
  const loaded = await loadConversation(A.id, conversationId, h.actions, later);
  assert.equal(loaded?.proposals[0].status, "failed");
  assert.match(loaded?.messages.at(-1)?.content ?? "", /^Not done\. This change was interrupted/);
  const row = await AssistantActionProposal.findById(proposalId).lean();
  assert.equal(row?.result?.code, "interrupted");

  const confirm = await decideAssistantAction(A.id, USER, conversationId, proposalId, "confirm", h.actions, later);
  assert.equal(confirm.ok, false);
  if (!confirm.ok) assert.match(confirm.message, /can't say whether Meta received it/);
  assert.equal(h.executed.length, 0, "recovery never delegates");

  // Idempotent: a second pass recovers nothing and adds no message.
  const count = (await listAssistantMessages(A.id, conversationId)).length;
  await loadConversation(A.id, conversationId, h.actions, new Date(later.getTime() + 60_000));
  assert.equal((await listAssistantMessages(A.id, conversationId)).length, count);
});

metaTest("CRASH RECOVERY is workspace-scoped and races safely: concurrent passes recover once; a late real settle still wins", async () => {
  const { conversationId, proposalId } = await crashedProposal();
  assert.equal(FLOW_INTERRUPTED_CODE, INTERRUPTED_CODE, "the pure flow and the repository agree on the code");
  const later = new Date(NOW.getTime() + STUCK_EXECUTION_MS + 1);
  const result = { ok: false as const, code: "interrupted" as const, changed: null, verified: null, message: "m" };

  assert.deepEqual(await recoverStuckAssistantActionProposals(B.id, { conversationId, stuckBefore: later, result, now: later }), []);
  const passes = await Promise.all([1, 2, 3].map(() => recoverStuckAssistantActionProposals(A.id, { conversationId, stuckBefore: later, result, now: later })));
  assert.equal(passes.flat().length, 1, "exactly one pass recovers the row");

  const settled = await settleAssistantActionProposal(A.id, {
    conversationId,
    proposalId,
    status: "executed",
    result: { ok: true, code: null, changed: true, verified: true, message: "Paused on Meta." },
    now: later,
  });
  assert.equal(settled?.status, "executed", "the real outcome replaces the 'can't say' stand-in");
  // …but a settled row is never overwritten by another settle or recovery.
  assert.equal(await settleAssistantActionProposal(A.id, { conversationId, proposalId, status: "failed", result, now: later }), null);
  assert.deepEqual(await recoverStuckAssistantActionProposals(A.id, { conversationId, stuckBefore: later, result, now: later }), []);
});

// ── the indexes, as the one index-sync mechanism builds them ────────────────

test("INDEXES: `scripts/sync-indexes.ts` targets the proposal model, and `syncIndexes()` builds the scope and TTL indexes", async () => {
  const script = readFileSync(join(import.meta.dirname, "..", "..", "..", "scripts", "sync-indexes.ts"), "utf8");
  assert.match(script, /^\s*models\.AssistantActionProposal,\s*$/m, "the model is in the sync target list");

  // What `db:sync-indexes` runs for it (called in `before`); autoIndex is off, so only that creates them.
  const indexes = await AssistantActionProposal.collection.indexes();
  const byKey = (key: object) => indexes.find((i) => JSON.stringify(i.key) === JSON.stringify(key));
  assert.ok(byKey({ workspaceId: 1, conversationId: 1, createdAt: 1 }), "the workspace-scoped lookup index");
  assert.equal(byKey({ createdAt: 1 })?.expireAfterSeconds, ASSISTANT_TTL_SECONDS, "the 13-month TTL floor");
  assert.equal(indexes.length, 3, "_id + scope + TTL, nothing unexpected");
});
