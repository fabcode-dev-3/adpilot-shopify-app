import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { MetaPipeline, MetaCampaign, MetaAdSet, MetaAd, CampaignChangeLog } from "../models";
import { connectMongo } from "../mongo";
import { createMetaPipeline, advanceMetaPipelineStage } from "./meta-pipelines";
import { recordMetaCampaign, recordMetaAdSet, recordMetaAd, findMetaCampaign, findMetaCampaignForPipeline } from "./meta-campaigns";
import { prepareMetaRelaunch, defaultRelaunchPorts, type RelaunchPorts } from "../../meta-ads/relaunch";
import { defaultMetaCampaignName } from "../../meta-ads/campaign-plan";

// RELAUNCHING A META CAMPAIGN THAT WAS DELETED ON META. Real `mongod`, because the
// claims are about what is and is NOT written: the checkpoints a launch would
// ADOPT must be gone, and a campaign Meta says still exists must be untouched.

let mongod: MongoMemoryServer;
const WS_A = "ws-alpha";
const WS_B = "ws-beta";
const USER = "user-1";
const NOW = new Date("2026-11-06T10:00:00Z");

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await Promise.all([MetaPipeline.syncIndexes(), MetaCampaign.syncIndexes(), MetaAdSet.syncIndexes(), MetaAd.syncIndexes()]);
});
after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(async () => {
  await Promise.all([
    MetaPipeline.deleteMany({}),
    MetaCampaign.deleteMany({}),
    MetaAdSet.deleteMany({}),
    MetaAd.deleteMany({}),
    CampaignChangeLog.deleteMany({}),
  ]);
});

async function launched(workspaceId: string, metaCampaignId = "120001") {
  const pipeline = await createMetaPipeline(workspaceId, {
    name: "Spring sale",
    objective: "website_traffic",
    budgetDailyMicros: 25_000_000,
  });
  const campaign = await recordMetaCampaign(workspaceId, {
    metaPipelineId: pipeline._id,
    metaCampaignId,
    campaignName: "Spring sale",
    objective: "OUTCOME_TRAFFIC",
    budgetDailyMinorUnits: 2500,
    currencyCode: "USD",
    locationCode: 2840,
  });
  const adSet = await recordMetaAdSet(workspaceId, {
    campaignId: campaign._id,
    metaAdSetId: `${metaCampaignId}1`,
    name: "Ad set",
    optimizationGoal: "LINK_CLICKS",
    billingEvent: "IMPRESSIONS",
    budgetDailyMinorUnits: 2500,
    targetingSummary: { countryCode: "US", ageMin: 18, ageMax: 65 },
  });
  await recordMetaAd(workspaceId, {
    campaignId: campaign._id,
    adSetId: adSet._id,
    metaAdId: `${metaCampaignId}2`,
    metaAdCreativeId: `${metaCampaignId}3`,
    name: "Ad",
    pageId: "999",
    callToAction: "LEARN_MORE",
    primaryTextChars: 10,
    headlineChars: 10,
  });
  await advanceMetaPipelineStage(workspaceId, pipeline._id, "launched");
  return { pipeline, campaign };
}

const calls: string[] = [];

function ports(live: { status?: string; accountId?: string; fail?: boolean }): RelaunchPorts {
  calls.length = 0;
  const real = defaultRelaunchPorts();
  return {
    ...real,
    now: () => NOW,
    findConnection: (async () => ({ accessTokenEnc: { ciphertext: "x" }, adAccountId: "act_555" })) as unknown as RelaunchPorts["findConnection"],
    readStatus: async () => {
      calls.push("read");
      if (live.fail) return { ok: false, message: "Meta is down.", classified: { code: "network" } } as never;
      return {
        ok: true,
        value: { status: live.status ?? "DELETED", effectiveStatus: live.status ?? "DELETED", accountId: live.accountId ?? "555" },
      } as never;
    },
    audit: (async (entry: { action: string; detail?: Record<string, unknown> }) => {
      calls.push(`audit:${entry.action}`);
    }) as unknown as RelaunchPorts["audit"],
  };
}

test("a campaign Meta confirms as DELETED is prepared: checkpoints cleared, old id kept, build reopened", async () => {
  const { pipeline, campaign } = await launched(WS_A);
  const result = await prepareMetaRelaunch(WS_A, campaign._id, USER, ports({ status: "DELETED" }));
  assert.ok(result.ok);
  assert.equal(result.relaunchCount, 1);
  assert.equal(result.replacedMetaCampaignId, "120001");

  // The launch ADOPTS a stored campaign id first, so none may remain.
  assert.equal(await findMetaCampaignForPipeline(WS_A, pipeline._id), null);
  assert.equal(await MetaAdSet.countDocuments({ workspaceId: WS_A }), 0);
  assert.equal(await MetaAd.countDocuments({ workspaceId: WS_A }), 0);

  const after = await MetaPipeline.findOne({ _id: pipeline._id, workspaceId: WS_A }).lean<{ stage: string; previousMetaCampaignIds: string[] }>();
  assert.equal(after?.stage, "creative_ready");
  assert.deepEqual(after?.previousMetaCampaignIds, ["120001"]);
  assert.ok((await CampaignChangeLog.find({ workspaceId: WS_A }).lean()).some((row) => row.kind === "campaign_removed"));
  assert.ok(calls.includes("audit:campaign.reconciled"));
});

test("the next campaign gets a distinct name, so a name lookup can never adopt the deleted one", async () => {
  const { pipeline, campaign } = await launched(WS_A);
  await prepareMetaRelaunch(WS_A, campaign._id, USER, ports({}));
  const row = await MetaPipeline.findOne({ _id: pipeline._id }).lean<{ previousMetaCampaignIds: string[] }>();
  assert.equal(defaultMetaCampaignName(pipeline._id, "Spring sale", 0), "Spring sale");
  assert.equal(defaultMetaCampaignName(pipeline._id, "Spring sale", row?.previousMetaCampaignIds.length), "Spring sale (relaunch 1)");
  // A long label cannot push the distinguishing part off the end.
  const long = defaultMetaCampaignName(pipeline._id, "x".repeat(400), 2);
  assert.equal(long.length, 200);
  assert.ok(long.endsWith(" (relaunch 2)"));
});

test("a campaign that still exists on Meta is refused, nothing is cleared, and its status is corrected", async () => {
  const { pipeline, campaign } = await launched(WS_A);
  const result = await prepareMetaRelaunch(WS_A, campaign._id, USER, ports({ status: "ACTIVE" }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "still_live");
  assert.ok(await findMetaCampaignForPipeline(WS_A, pipeline._id));
  assert.equal(await MetaAd.countDocuments({ workspaceId: WS_A }), 1);
  assert.equal((await findMetaCampaign(WS_A, campaign._id))?.localStatus, "enabled");
});

test("an ARCHIVED campaign is not relaunched (it can be restored) and nothing is cleared", async () => {
  const { pipeline, campaign } = await launched(WS_A);
  const result = await prepareMetaRelaunch(WS_A, campaign._id, USER, ports({ status: "ARCHIVED" }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "archived");
  assert.ok(await findMetaCampaignForPipeline(WS_A, pipeline._id));
});

test("an unreadable campaign is never treated as deleted", async () => {
  const { pipeline, campaign } = await launched(WS_A);
  const result = await prepareMetaRelaunch(WS_A, campaign._id, USER, ports({ fail: true }));
  assert.equal(result.ok, false);
  assert.ok(await findMetaCampaignForPipeline(WS_A, pipeline._id));
  const row = await findMetaCampaign(WS_A, campaign._id);
  assert.equal(row?.localStatus, "unknown");
  assert.equal(row?.statusConfirmedAt, null);
});

test("a campaign from a different ad account is refused", async () => {
  const { pipeline, campaign } = await launched(WS_A);
  const result = await prepareMetaRelaunch(WS_A, campaign._id, USER, ports({ status: "DELETED", accountId: "777" }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "account_mismatch");
  assert.ok(await findMetaCampaignForPipeline(WS_A, pipeline._id));
});

test("a launch still running is not reopened", async () => {
  const { pipeline, campaign } = await launched(WS_A);
  await MetaPipeline.updateOne({ _id: pipeline._id }, { $set: { stage: "launch_pending" } });
  const result = await prepareMetaRelaunch(WS_A, campaign._id, USER, ports({ status: "DELETED" }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "launching");
  assert.equal(calls.includes("read"), false);
});

test("running it twice is safe: the old id is recorded once", async () => {
  const { pipeline, campaign } = await launched(WS_A);
  await prepareMetaRelaunch(WS_A, campaign._id, USER, ports({}));
  const again = await prepareMetaRelaunch(WS_A, campaign._id, USER, ports({}));
  assert.equal(again.ok, false); // the campaign row is gone: nothing to relaunch
  const row = await MetaPipeline.findOne({ _id: pipeline._id }).lean<{ previousMetaCampaignIds: string[] }>();
  assert.deepEqual(row?.previousMetaCampaignIds, ["120001"]);
});

test("another workspace cannot relaunch this campaign, and nothing of either is touched", async () => {
  const a = await launched(WS_A, "120001");
  const b = await launched(WS_B, "220001");
  const result = await prepareMetaRelaunch(WS_B, a.campaign._id, USER, ports({ status: "DELETED" }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "not_found");
  assert.equal(calls.includes("read"), false);
  assert.ok(await findMetaCampaignForPipeline(WS_A, a.pipeline._id));
  assert.ok(await findMetaCampaignForPipeline(WS_B, b.pipeline._id));
});

test("the route authorizes first and creates nothing on Meta; the screens offer it", () => {
  // Phase 8: re-pointed to app/api/meta-campaigns/… (S3); authorization is `requireWorkspace(request)`.
  const route = readFileSync("app/api/meta-campaigns/[campaignId]/relaunch/route.ts", "utf8");
  assert.ok(route.indexOf("await requireWorkspace(request)") > 0);
  assert.ok(route.indexOf("await requireWorkspace(request)") < route.indexOf("prepareMetaRelaunch(id"));
  const relaunchSource = readFileSync("lib/meta-ads/relaunch.ts", "utf8");
  // Preparation only: no create call, and no launch is queued from here.
  assert.doesNotMatch(relaunchSource, /createMeta|enqueueWorkspaceJob|callMetaGraph/);
  assert.match(readFileSync("app/app/meta-campaigns/[campaignId]/stats/page.tsx", "utf8"), /MetaRelaunchControl/);
  assert.match(readFileSync("app/app/meta-pipelines/[metaPipelineId]/page.tsx", "utf8"), /MetaRelaunchControl/); // Phase 8: re-pointed (S3)
});
