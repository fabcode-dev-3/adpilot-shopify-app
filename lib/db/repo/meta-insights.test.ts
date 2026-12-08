import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { connectMongo } from "../mongo";
import { MetaInsight, MetaInsightSync } from "../models/MetaInsight";
import { MetaCampaign } from "../models/MetaCampaign";
import {
  deleteMetaInsightsForPipeline,
  deleteMetaInsightsForWorkspace,
  deleteStaleMetaInsights,
  findMetaInsightSync,
  listMetaInsights,
  purgeMetaInsightsForWorkspace,
  saveMetaInsightSync,
  upsertMetaInsights,
  type MetaInsightWrite,
} from "./meta-insights";
import { markMetaCampaignStatusUnconfirmed, recordMetaCampaign, setMetaCampaignLocalStatus } from "./meta-campaigns";
import { loadMetaStatsView } from "../../meta-ads/stats-view-load";

// Saved Meta insights against a REAL mongod — the unique key, the idempotent
// upsert, the scoped prune and tenant isolation cannot be shown by a pure test.

let mongod: MongoMemoryServer;
const WS_A = "ws-alpha";
const WS_B = "ws-beta";

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await Promise.all([MetaInsight.syncIndexes(), MetaInsightSync.syncIndexes(), MetaCampaign.syncIndexes()]);
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([MetaInsight.deleteMany({}), MetaInsightSync.deleteMany({}), MetaCampaign.deleteMany({})]);
});

function row(over: Partial<MetaInsightWrite> = {}): MetaInsightWrite {
  return {
    campaignId: "camp-1",
    metaPipelineId: "mp-1",
    level: "campaign",
    grain: "day",
    objectId: "100",
    objectName: "Camp",
    parentId: null,
    parentName: null,
    periodKey: "2026-09-24",
    since: "2026-09-24",
    until: "2026-09-24",
    date: new Date("2026-09-24T00:00:00Z"),
    currencyCode: "INR",
    timeZone: "Asia/Kolkata",
    attributionSetting: "account_default",
    spendMicros: 10_000_000,
    impressions: 1000,
    reach: 500,
    clicks: 20,
    linkClicks: 15,
    purchases: 1,
    purchaseValueMicros: 30_000_000,
    purchaseActionType: "purchase",
    syncBatchId: "b1",
    fetchedAt: new Date("2026-09-24T10:00:00Z"),
    ...over,
  };
}

test("the unique key is BUILT and leads with the tenant", async () => {
  const indexes = await MetaInsight.collection.indexes();
  const unique = indexes.find((i) => i.unique);
  assert.ok(unique);
  assert.equal(Object.keys(unique.key)[0], "workspaceId");
  assert.ok(indexes.some((i) => i.expireAfterSeconds === 396 * 24 * 60 * 60), "the 13-month TTL floor");
});

test("A REPEATED REFRESH IS IDEMPOTENT — the same day is updated in place, never duplicated", async () => {
  await upsertMetaInsights(WS_A, [row()]);
  await upsertMetaInsights(WS_A, [row({ spendMicros: 12_000_000, syncBatchId: "b2" })]);
  const rows = await listMetaInsights(WS_A, "camp-1", { grain: "day" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].spendMicros, 12_000_000);
});

test("the prune removes only this level/grain's rows the COMPLETE read did not return", async () => {
  await upsertMetaInsights(WS_A, [
    row({ objectId: "100", syncBatchId: "old" }),
    row({ level: "ad", objectId: "300", syncBatchId: "old" }),
    row({ periodKey: "2026-09-23", since: "2026-09-23", until: "2026-09-23", syncBatchId: "new" }),
  ]);
  const removed = await deleteStaleMetaInsights(WS_A, {
    campaignId: "camp-1",
    level: "campaign",
    grain: "day",
    since: "2026-08-26",
    until: "2026-09-24",
    keepBatchId: "new",
  });
  assert.equal(removed, 1);
  const left = await listMetaInsights(WS_A, "camp-1", { grain: "day" });
  assert.deepEqual(left.map((r) => `${r.level}:${r.periodKey}`).sort(), ["ad:2026-09-24", "campaign:2026-09-23"]);
});

test("TENANCY: another workspace's rows under the SAME campaign id are never read, pruned or deleted", async () => {
  await upsertMetaInsights(WS_A, [row()]);
  await upsertMetaInsights(WS_B, [row({ spendMicros: 999 })]);
  // Both tenants' rows are PHYSICALLY present; each reads exactly its own one.
  const a = await listMetaInsights(WS_A, "camp-1", { grain: "day" });
  const b = await listMetaInsights(WS_B, "camp-1", { grain: "day" });
  assert.deepEqual(a.map((r) => [r.workspaceId, r.spendMicros]), [[WS_A, 10_000_000]]);
  assert.deepEqual(b.map((r) => [r.workspaceId, r.spendMicros]), [[WS_B, 999]]);

  await deleteStaleMetaInsights(WS_B, {
    campaignId: "camp-1", level: "campaign", grain: "day", since: "2026-01-01", until: "2026-12-31", keepBatchId: "none",
  });
  assert.equal((await listMetaInsights(WS_A, "camp-1", { grain: "day" })).length, 1);

  await saveMetaInsightSync(WS_B, "camp-1", { metaPipelineId: "mp-1", attemptedAt: new Date(), outcome: "failed" } as never);
  assert.equal(await findMetaInsightSync(WS_A, "camp-1"), null);

  await deleteMetaInsightsForWorkspace(WS_B);
  assert.equal((await listMetaInsights(WS_A, "camp-1", { grain: "day" })).length, 1);
});

test("RETENTION: the 13-month sweep removes old rows only, and the cascades remove the build's rows", async () => {
  await upsertMetaInsights(WS_A, [
    row({ periodKey: "2025-01-01", since: "2025-01-01", until: "2025-01-01", date: new Date("2025-01-01T00:00:00Z") }),
    row(),
  ]);
  assert.equal(await purgeMetaInsightsForWorkspace(WS_A, new Date("2025-09-01T00:00:00Z")), 1);
  await saveMetaInsightSync(WS_A, "camp-1", { metaPipelineId: "mp-1", attemptedAt: new Date(), outcome: "complete" } as never);
  assert.deepEqual(await deleteMetaInsightsForPipeline(WS_A, "mp-1"), { insights: 1, syncs: 1 });
});

test("a failed sync keeps the LAST GOOD fetchedAt and range — only what it is given is written", async () => {
  const good = new Date("2026-09-23T10:00:00Z");
  await saveMetaInsightSync(WS_A, "camp-1", {
    metaPipelineId: "mp-1", attemptedAt: good, fetchedAt: good, outcome: "complete", until: "2026-09-23",
  } as never);
  await saveMetaInsightSync(WS_A, "camp-1", {
    metaPipelineId: "mp-1", attemptedAt: new Date("2026-09-24T10:00:00Z"), outcome: "failed", failures: [{ part: "account", code: "network" }],
  } as never);
  const saved = await findMetaInsightSync(WS_A, "camp-1");
  assert.equal(saved?.outcome, "failed");
  assert.equal(saved?.fetchedAt?.toISOString(), good.toISOString());
  assert.equal(saved?.until, "2026-09-23");
});

test("STATUS: a confirmed read records the instant; a FAILED read → unknown, confirmation cleared", async () => {
  const campaign = await recordMetaCampaign(WS_A, {
    metaPipelineId: "mp-1", metaCampaignId: "100", campaignName: "Camp", objective: "OUTCOME_TRAFFIC",
    budgetDailyMinorUnits: 20000, currencyCode: "INR", locationCode: null,
  });
  const at = new Date("2026-09-24T10:00:00Z");
  const confirmed = await setMetaCampaignLocalStatus(WS_A, campaign._id, "paused", at);
  assert.equal(confirmed?.statusConfirmedAt?.toISOString(), at.toISOString());
  const failed = await markMetaCampaignStatusUnconfirmed(WS_A, campaign._id);
  assert.equal(failed?.localStatus, "unknown");
  assert.equal(failed?.statusConfirmedAt, null);
  assert.equal(await markMetaCampaignStatusUnconfirmed(WS_B, campaign._id), null, "another workspace cannot touch it");
});

test("THE LOADER reads saved rows only, and another workspace's campaign id is simply not found", async () => {
  const campaign = await recordMetaCampaign(WS_A, {
    metaPipelineId: "mp-1", metaCampaignId: "100", campaignName: "Camp", objective: "OUTCOME_TRAFFIC",
    budgetDailyMinorUnits: 20000, currencyCode: "INR", locationCode: null,
  });
  assert.equal((await loadMetaStatsView(WS_A, campaign._id, 7))?.view.state, "never_refreshed");

  await upsertMetaInsights(WS_A, [row({ campaignId: campaign._id })]);
  await saveMetaInsightSync(WS_A, campaign._id, {
    metaPipelineId: "mp-1", attemptedAt: new Date(), fetchedAt: new Date(), outcome: "complete", failures: [],
    until: "2026-09-24", since: "2026-08-26", currencyCode: "INR", timeZone: "Asia/Kolkata",
  } as never);
  const loaded = await loadMetaStatsView(WS_A, campaign._id, 7, new Date("2026-09-24T12:00:00Z"));
  assert.equal(loaded?.view.state, "ready");
  assert.equal(loaded?.view.tiles[0].value, 10_000_000);
  assert.equal(loaded?.view.currencyCode, "INR");

  assert.equal(await loadMetaStatsView(WS_B, campaign._id, 7), null);
});
