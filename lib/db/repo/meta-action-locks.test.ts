import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { connectMongo } from "../mongo";
import { MetaActionLock } from "../models/MetaActionLock";
import { MetaAd, MetaAdSet } from "../models/MetaCampaign";
import { acquireMetaActionLock, META_ACTION_LOCK_MS, releaseMetaActionLock } from "./meta-action-locks";
import { recordConfirmedMetaBudget, setMetaAdLocalStatus, setMetaAdSetLocalStatus } from "./meta-campaigns";
import { MetaCampaign } from "../models/MetaCampaign";

// The one-action-at-a-time lock and the child status writers, on a REAL mongod.

let mongod: MongoMemoryServer;
const NOW = new Date("2026-09-24T10:00:00Z");

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await Promise.all([MetaActionLock.syncIndexes(), MetaAdSet.syncIndexes(), MetaAd.syncIndexes()]);
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([MetaActionLock.deleteMany({}), MetaAdSet.deleteMany({}), MetaAd.deleteMany({}), MetaCampaign.deleteMany({})]);
});

test("TWO CONCURRENT ACTIONS on one campaign → exactly one holds the lock", async () => {
  const results = await Promise.all([
    acquireMetaActionLock("ws-a", "camp-1", "pause", NOW),
    acquireMetaActionLock("ws-a", "camp-1", "resume", NOW),
    acquireMetaActionLock("ws-a", "camp-1", "pause", NOW),
  ]);
  assert.equal(results.filter(Boolean).length, 1);
});

test("released by the holder only; an EXPIRED lock is reclaimable", async () => {
  const token = await acquireMetaActionLock("ws-a", "camp-1", "pause", NOW);
  assert.ok(token);
  await releaseMetaActionLock("ws-a", "camp-1", "not-the-token");
  assert.equal(await acquireMetaActionLock("ws-a", "camp-1", "pause", NOW), null, "a wrong token frees nothing");
  const later = new Date(NOW.getTime() + META_ACTION_LOCK_MS + 1);
  assert.ok(await acquireMetaActionLock("ws-a", "camp-1", "resume", later), "a crashed holder does not block forever");
  await releaseMetaActionLock("ws-a", "camp-1", token);
  assert.equal(await acquireMetaActionLock("ws-a", "camp-1", "pause", later), null, "the stale holder cannot free the new lock");
});

test("the lock is per WORKSPACE and per campaign", async () => {
  assert.ok(await acquireMetaActionLock("ws-a", "camp-1", "pause", NOW));
  assert.ok(await acquireMetaActionLock("ws-b", "camp-1", "pause", NOW));
  assert.ok(await acquireMetaActionLock("ws-a", "camp-2", "pause", NOW));
});

test("ad set / ad status is written with its confirmation instant, and only in its own workspace", async () => {
  await MetaAdSet.create({ _id: "as-1", workspaceId: "ws-a", campaignId: "camp-1", metaAdSetId: "200", name: "s", optimizationGoal: "LINK_CLICKS", billingEvent: "IMPRESSIONS", budgetDailyMinorUnits: 100 });
  await MetaAd.create({ _id: "ad-1", workspaceId: "ws-a", campaignId: "camp-1", adSetId: "as-1", metaAdId: "300", metaAdCreativeId: "301", name: "a", pageId: "p", callToAction: "LEARN_MORE", primaryTextChars: 1, headlineChars: 1 });
  await setMetaAdSetLocalStatus("ws-b", "as-1", "enabled", NOW);
  assert.equal((await MetaAdSet.findById("as-1").lean())?.localStatus, "paused", "another workspace cannot write it");
  await setMetaAdSetLocalStatus("ws-a", "as-1", "enabled", NOW);
  await setMetaAdLocalStatus("ws-a", "ad-1", "enabled", NOW);
  const adSet = await MetaAdSet.findById("as-1").lean();
  const ad = await MetaAd.findById("ad-1").lean();
  assert.equal(adSet?.localStatus, "enabled");
  assert.equal(adSet?.statusConfirmedAt?.toISOString(), NOW.toISOString());
  assert.equal(ad?.localStatus, "enabled");
});

test("THE CONFIRMED BUDGET is written to the ad set and campaign rows, with its instant — in its own workspace only", async () => {
  await MetaCampaign.create({ _id: "camp-1", workspaceId: "ws-a", metaPipelineId: "mp-1", metaCampaignId: "100", campaignName: "c", objective: "OUTCOME_TRAFFIC", budgetDailyMinorUnits: 20000, currencyCode: "INR" });
  await MetaAdSet.create({ _id: "as-1", workspaceId: "ws-a", campaignId: "camp-1", metaAdSetId: "200", name: "s", optimizationGoal: "LINK_CLICKS", billingEvent: "IMPRESSIONS", budgetDailyMinorUnits: 20000 });
  await recordConfirmedMetaBudget("ws-b", { campaignId: "camp-1", adSetId: "as-1", minorUnits: 1, confirmedAt: NOW });
  assert.equal((await MetaAdSet.findById("as-1").lean())?.budgetDailyMinorUnits, 20000, "another workspace cannot write it");
  await recordConfirmedMetaBudget("ws-a", { campaignId: "camp-1", adSetId: "as-1", minorUnits: 25000, confirmedAt: NOW });
  const adSet = await MetaAdSet.findById("as-1").lean();
  const campaign = await MetaCampaign.findById("camp-1").lean();
  assert.equal(adSet?.budgetDailyMinorUnits, 25000);
  assert.equal(campaign?.budgetDailyMinorUnits, 25000);
  assert.equal(adSet?.budgetConfirmedAt?.toISOString(), NOW.toISOString());
  assert.equal(campaign?.budgetConfirmedAt?.toISOString(), NOW.toISOString());
});
