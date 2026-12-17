import { test, before, after, beforeEach } from "node:test";
import { metaTest } from "../../testing/meta-test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { connectMongo } from "../mongo";
import { AssistantConversation, AssistantMessage } from "../models/AssistantConversation";
import { Campaign, CampaignAd, CampaignAdGroup } from "../models/Campaign";
import { MetaAd, MetaAdSet, MetaCampaign } from "../models/MetaCampaign";
import {
  appendAssistantMessages,
  createAssistantConversation,
  deleteAssistantConversation,
  deleteAssistantDataForWorkspace,
  findAssistantConversation,
  listAssistantConversations,
  listAssistantMessages,
  MAX_MESSAGES_PER_CONVERSATION,
  purgeAssistantDataForWorkspace,
} from "./assistant";
import { ASSISTANT_TTL_SECONDS } from "../models/AssistantConversation";
import { monthsAgo } from "../../queue/retention";
import { loadConversation, postMessage, startConversation } from "../../assistant/conversations";
import { repositoryContextLookups } from "../../assistant/context-lookups";
import { resolveAssistantContext } from "../../assistant/resolve-context";
import { repositoryKnowledgeSources } from "../../assistant/knowledge/sources";
import type { AssistantDeps } from "../../assistant/conversations";
import type { AssistantModelRequest } from "../../assistant/answer/model";

// The assistant against a REAL mongod, with TWO WORKSPACES of the same owner
// shape: every read, write and delete is confined to its workspace, and the
// PRODUCTION context lookups refuse another workspace's campaign, ad group, ad
// set and ad — through the same finders the routes use.

let mongod: MongoMemoryServer;
const A = "ws-alpha";
const B = "ws-beta";
const USER = "user-1";
const NOW = new Date("2026-09-24T10:00:00Z");
const WS_A = { id: A, name: "Alpha", websiteUrl: "https://alpha.example" };
const WS_B = { id: B, name: "Beta", websiteUrl: "https://beta.example" };

// The model is a FAKE here — these tests pin the conversation flow and tenancy,
// not the answer (lib/assistant/answer/*.test.ts pins that). It records what it
// was asked and answers with a sentence containing no figure.
const modelCalls: AssistantModelRequest[] = [];
const deps: AssistantDeps = {
  lookups: repositoryContextLookups,
  sources: repositoryKnowledgeSources,
  model: async (request) => {
    modelCalls.push(request);
    return { ok: true, value: { answer: "Here is what AutoAds AI has saved about that." } };
  },
};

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
  await Promise.all([
    AssistantConversation.deleteMany({}),
    AssistantMessage.deleteMany({}),
    Campaign.deleteMany({}),
    CampaignAdGroup.deleteMany({}),
    CampaignAd.deleteMany({}),
    MetaCampaign.deleteMany({}),
    MetaAdSet.deleteMany({}),
    MetaAd.deleteMany({}),
  ]);
  // Launched-campaign fixtures in BOTH workspaces. Written through the native
  // driver: only the fields the finders read matter here.
  await Campaign.collection.insertMany([
    { _id: "g-camp-a", workspaceId: A, campaignName: "Search — shoes", localStatus: "active" },
    { _id: "g-camp-b", workspaceId: B, campaignName: "Plumbing leads", localStatus: "active" },
  ] as never[]);
  await CampaignAdGroup.collection.insertMany([
    { _id: "g-ag-a", workspaceId: A, campaignId: "g-camp-a", name: "Running shoes" },
    { _id: "g-ag-b", workspaceId: B, campaignId: "g-camp-b", name: "Emergency" },
  ] as never[]);
  await CampaignAd.collection.insertMany([
    { _id: "g-ad-a", workspaceId: A, campaignId: "g-camp-a", adGroupId: "g-ag-a", googleAdId: "111" },
    { _id: "g-ad-b", workspaceId: B, campaignId: "g-camp-b", adGroupId: "g-ag-b", googleAdId: "999" },
  ] as never[]);
  await MetaCampaign.collection.insertMany([
    { _id: "m-camp-a", workspaceId: A, campaignName: "Autumn sale", localStatus: "paused" },
    { _id: "m-camp-b", workspaceId: B, campaignName: "Other business", localStatus: "active" },
  ] as never[]);
  await MetaAdSet.collection.insertMany([
    { _id: "m-set-a", workspaceId: A, campaignId: "m-camp-a", name: "India 25-44" },
    { _id: "m-set-b", workspaceId: B, campaignId: "m-camp-b", name: "B's audience" },
  ] as never[]);
  await MetaAd.collection.insertMany([
    { _id: "m-ad-a", workspaceId: A, campaignId: "m-camp-a", adSetId: "m-set-a", name: "Carousel 1" },
    { _id: "m-ad-b", workspaceId: B, campaignId: "m-camp-b", adSetId: "m-set-b", name: "B's ad" },
  ] as never[]);
});

async function conversationIn(workspaceId: string, title = "Hello") {
  return createAssistantConversation(workspaceId, { userId: USER, title, context: null, now: NOW });
}

const userTurn = (content: string) => ({ role: "user" as const, kind: "text" as const, content, context: null, userId: USER });

// ── repository isolation ────────────────────────────────────────────────────

test("conversations are listed ONLY for their own workspace", async () => {
  await conversationIn(A, "A1");
  await conversationIn(A, "A2");
  await conversationIn(B, "B1");
  assert.deepEqual((await listAssistantConversations(A)).map((c) => c.title).sort(), ["A1", "A2"]);
  assert.deepEqual((await listAssistantConversations(B)).map((c) => c.title), ["B1"]);
});

test("another workspace's conversation id is NOT FOUND — find, messages, load", async () => {
  const b = await conversationIn(B);
  await appendAssistantMessages(B, b._id, [userTurn("secret of B")], NOW);

  assert.equal(await findAssistantConversation(A, b._id), null);
  assert.deepEqual(await listAssistantMessages(A, b._id), []);
  assert.equal(await loadConversation(A, b._id), null);
});

test("appending to another workspace's conversation writes NOTHING", async () => {
  const b = await conversationIn(B);
  assert.equal(await appendAssistantMessages(A, b._id, [userTurn("from A")], NOW), null);
  assert.equal(await AssistantMessage.countDocuments({}), 0);
  assert.equal((await findAssistantConversation(B, b._id))?.messageCount, 0);
});

test("deleting another workspace's conversation deletes NOTHING", async () => {
  const b = await conversationIn(B);
  await appendAssistantMessages(B, b._id, [userTurn("keep me")], NOW);
  assert.equal(await deleteAssistantConversation(A, b._id), false);
  assert.ok(await findAssistantConversation(B, b._id));
  assert.equal(await AssistantMessage.countDocuments({ workspaceId: B }), 1);

  assert.equal(await deleteAssistantConversation(B, b._id), true);
  assert.equal(await AssistantMessage.countDocuments({ workspaceId: B }), 0);
});

test("the workspace cascade removes only its own workspace's assistant data", async () => {
  const a = await conversationIn(A);
  const b = await conversationIn(B);
  await appendAssistantMessages(A, a._id, [userTurn("a")], NOW);
  await appendAssistantMessages(B, b._id, [userTurn("b")], NOW);

  assert.deepEqual(await deleteAssistantDataForWorkspace(A), { messages: 1, conversations: 1, proposals: 0 });
  assert.equal(await AssistantConversation.countDocuments({ workspaceId: B }), 1);
  assert.equal(await AssistantMessage.countDocuments({ workspaceId: B }), 1);
});

test("concurrent appends take distinct sequence numbers and stop at the cap", async () => {
  const a = await conversationIn(A);
  await Promise.all(Array.from({ length: 10 }, (_, i) => appendAssistantMessages(A, a._id, [userTurn(`m${i}`)], NOW)));
  const seqs = (await listAssistantMessages(A, a._id)).map((m) => m.seq);
  assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  await AssistantConversation.updateOne({ _id: a._id }, { $set: { messageCount: MAX_MESSAGES_PER_CONVERSATION - 1 } });
  assert.equal(await appendAssistantMessages(A, a._id, [userTurn("x"), userTurn("y")], NOW), "full");
});

// ── the production lookups: CROSS-WORKSPACE REFUSAL through the real finders ──

metaTest("resolution with the REAL finders refuses every one of another workspace's ids", async () => {
  const foreign = [
    { platform: "google" as const, campaignId: "g-camp-b" },
    { platform: "google" as const, campaignId: "g-camp-a", adGroupId: "g-ag-b" },
    { platform: "google" as const, campaignId: "g-camp-a", adId: "g-ad-b" },
    { platform: "meta" as const, campaignId: "m-camp-b" },
    { platform: "meta" as const, campaignId: "m-camp-a", adSetId: "m-set-b" },
    { platform: "meta" as const, campaignId: "m-camp-a", adId: "m-ad-b" },
  ];
  for (const hint of foreign) {
    const r = await resolveAssistantContext(A, hint, repositoryContextLookups);
    assert.ok(!r.ok && r.status === 404, `resolved another workspace's ${JSON.stringify(hint)}`);
  }
});

metaTest("resolution with the REAL finders gives this workspace's names — Google and Meta", async () => {
  const google = await resolveAssistantContext(
    A,
    { platform: "google", campaignId: "g-camp-a", adGroupId: "g-ag-a", adId: "g-ad-a" },
    repositoryContextLookups,
  );
  assert.ok(google.ok);
  assert.deepEqual(google.context.campaign, { id: "g-camp-a", name: "Search — shoes", status: "active" });
  assert.deepEqual(google.context.adGroup, { id: "g-ag-a", name: "Running shoes" });
  assert.deepEqual(google.context.ad, { id: "g-ad-a", name: "Ad 111" });

  const meta = await resolveAssistantContext(
    A,
    { platform: "meta", campaignId: "m-camp-a", adSetId: "m-set-a", adId: "m-ad-a" },
    repositoryContextLookups,
  );
  assert.ok(meta.ok);
  assert.deepEqual(meta.context.adSet, { id: "m-set-a", name: "India 25-44" });
  assert.deepEqual(meta.context.ad, { id: "m-ad-a", name: "Carousel 1" });
});

// ── the service, end to end ─────────────────────────────────────────────────

metaTest("starting a conversation from a Meta campaign page records that context on the turn", async () => {
  const started = await startConversation(
    WS_A,
    USER,
    {
      content: "How is this doing?",
      context: { platform: "meta", campaignId: "m-camp-a", adSetId: "m-set-a", pagePath: `/app/meta-campaigns/m-camp-a/stats` },
    },
    deps,
    NOW,
  );
  assert.ok(started.ok);
  assert.equal(started.conversation.workspaceId, A);
  assert.equal(started.conversation.messageCount, 2);
  assert.deepEqual(started.messages.map((m) => [m.role, m.kind]), [["user", "text"], ["assistant", "text"]]);
  assert.equal(started.outcome, "answered");

  const stored = await listAssistantMessages(A, started.conversation._id);
  assert.equal(stored[0].context?.campaign?.name, "Autumn sale");
  assert.equal(stored[0].context?.adSet?.name, "India 25-44");
  assert.equal(stored[0].context?.page?.kind, "meta_campaign_stats");
  assert.equal(stored[0].userId, USER);
  assert.equal(stored[1].content, "Here is what AutoAds AI has saved about that.");
  assert.equal(stored[1].userId, null);
});

test("starting a conversation with ANOTHER workspace's campaign creates nothing", async () => {
  const refused = await startConversation(WS_A, USER, { content: "peek", context: { platform: "google", campaignId: "g-camp-b" } }, deps, NOW);
  assert.ok(!refused.ok && refused.status === 404);
  assert.equal(await AssistantConversation.countDocuments({}), 0);
  assert.equal(await AssistantMessage.countDocuments({}), 0);
});

test("posting to another workspace's conversation is refused before its context is resolved", async () => {
  const b = await startConversation(WS_B, USER, { content: "B's question" }, deps, NOW);
  assert.ok(b.ok);
  const refused = await postMessage(WS_A, USER, b.conversation._id, { content: "from A" }, deps, NOW);
  assert.ok(!refused.ok && refused.status === 404);
  assert.equal(await AssistantMessage.countDocuments({ conversationId: b.conversation._id }), 2);
});

metaTest("posting with another workspace's ad set under our own campaign is refused and writes nothing", async () => {
  const a = await startConversation(WS_A, USER, {}, deps, NOW);
  assert.ok(a.ok);
  const refused = await postMessage(
    WS_A,
    USER,
    a.conversation._id,
    { content: "hm", context: { platform: "meta", campaignId: "m-camp-a", adSetId: "m-set-b" } },
    deps,
    NOW,
  );
  assert.ok(!refused.ok && refused.status === 404);
  assert.equal(await AssistantMessage.countDocuments({ conversationId: a.conversation._id }), 0);
});

test("one conversation can span pages; each turn keeps its own context", async () => {
  const a = await startConversation(WS_A, USER, { content: "overall?" }, deps, NOW);
  assert.ok(a.ok);
  const posted = await postMessage(
    WS_A,
    USER,
    a.conversation._id,
    { content: "and this one?", context: { platform: "google", campaignId: "g-camp-a" } },
    deps,
    NOW,
  );
  assert.ok(posted.ok);
  const stored = await listAssistantMessages(A, a.conversation._id);
  assert.deepEqual(stored.map((m) => m.seq), [1, 2, 3, 4]);
  assert.equal(stored[0].context?.campaign ?? null, null);
  assert.equal(stored[2].context?.campaign?.name, "Search — shoes");
  assert.equal(stored[2].context?.platform, "google");
});

// ── 13-month retention ──────────────────────────────────────────────────────

const OLD = new Date("2025-06-01T00:00:00Z"); // > 13 months before NOW
const RECENT = new Date("2026-09-01T00:00:00Z");
const CUTOFF = monthsAgo(NOW, 13);
const cutoffs = { messagesBefore: CUTOFF, conversationsBefore: CUTOFF };

async function seededConversation(workspaceId: string, at: Date) {
  const c = await createAssistantConversation(workspaceId, { userId: USER, title: "t", context: null, now: at });
  await appendAssistantMessages(workspaceId, c._id, [userTurn("hello")], at);
  return c;
}

test("RETENTION: a conversation idle for 13+ months goes, with all its messages", async () => {
  const stale = await seededConversation(A, OLD);
  const fresh = await seededConversation(A, RECENT);

  assert.deepEqual(await purgeAssistantDataForWorkspace(A, cutoffs), { messages: 1, conversations: 1, proposals: 0, transientRedacted: 0 });
  assert.equal(await findAssistantConversation(A, stale._id), null);
  assert.equal(await AssistantMessage.countDocuments({ conversationId: stale._id }), 0);
  assert.ok(await findAssistantConversation(A, fresh._id));
  assert.equal(await AssistantMessage.countDocuments({ conversationId: fresh._id }), 1);
});

test("RETENTION: an ACTIVE conversation survives while its turns older than 13 months age out", async () => {
  const c = await seededConversation(A, OLD); // first turn long ago…
  await appendAssistantMessages(A, c._id, [userTurn("still here")], RECENT); // …but used recently

  assert.deepEqual(await purgeAssistantDataForWorkspace(A, cutoffs), { messages: 1, conversations: 0, proposals: 0, transientRedacted: 0 });
  const left = await listAssistantMessages(A, c._id);
  assert.deepEqual(left.map((m) => m.content), ["still here"]);

  // The sequence counter is not rewound, so the next turn takes a NEW number.
  const next = await appendAssistantMessages(A, c._id, [userTurn("next")], NOW);
  assert.ok(Array.isArray(next));
  assert.equal(next[0].seq, 3);
});

test("RETENTION: the sweep never touches another workspace's rows", async () => {
  const b = await seededConversation(B, OLD);
  assert.deepEqual(await purgeAssistantDataForWorkspace(A, cutoffs), { messages: 0, conversations: 0, proposals: 0, transientRedacted: 0 });
  assert.ok(await findAssistantConversation(B, b._id));
  assert.equal(await AssistantMessage.countDocuments({ workspaceId: B }), 1);
});

test("RETENTION: nothing inside the window is removed — the boundary is exact", async () => {
  const justInside = new Date(CUTOFF.getTime() + 1000);
  const c = await seededConversation(A, justInside);
  assert.deepEqual(await purgeAssistantDataForWorkspace(A, cutoffs), { messages: 0, conversations: 0, proposals: 0, transientRedacted: 0 });
  assert.ok(await findAssistantConversation(A, c._id));
});

test("RETENTION: deletion stays IMMEDIATE — a user's delete and the workspace cascade ignore age", async () => {
  const mine = await seededConversation(A, RECENT);
  assert.equal(await deleteAssistantConversation(A, mine._id), true);
  await seededConversation(A, RECENT);
  assert.deepEqual(await deleteAssistantDataForWorkspace(A), { messages: 1, conversations: 1, proposals: 0 });
});

test("RETENTION: both collections carry the 13-month TTL floor (396 days)", async () => {
  assert.equal(ASSISTANT_TTL_SECONDS, 396 * 24 * 60 * 60);
  const conversationTtl = (await AssistantConversation.collection.indexes()).find((i) => i.expireAfterSeconds !== undefined);
  const messageTtl = (await AssistantMessage.collection.indexes()).find((i) => i.expireAfterSeconds !== undefined);
  assert.deepEqual(conversationTtl?.key, { updatedAt: 1 });
  assert.equal(conversationTtl?.expireAfterSeconds, ASSISTANT_TTL_SECONDS);
  assert.deepEqual(messageTtl?.key, { createdAt: 1 });
  assert.equal(messageTtl?.expireAfterSeconds, ASSISTANT_TTL_SECONDS);
  // The floor sits just past the sweep's window, never inside it.
  assert.ok(ASSISTANT_TTL_SECONDS * 1000 > NOW.getTime() - CUTOFF.getTime());
});

