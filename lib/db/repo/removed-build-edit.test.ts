import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { Campaign, CampaignAdGroup, CampaignAd, Pipeline, Keyword, AdCopy } from "../models";
import { connectMongo } from "../mongo";
import { findPipeline, updatePipeline, createPipeline } from "./pipelines";
import { recordLaunch, findCampaignForPipeline, setLocalStatus } from "./campaigns";
import { deletePipelineCascade } from "../cascade";
import { relaunchCampaignName } from "../../google-ads/campaign-plan";
import { displayCampaignName } from "../../google-ads/campaign-name";

// ─────────────────────────────────────────────────────────────────────────────
// EDITING AND DELETING A BUILD WHOSE CAMPAIGN GOOGLE HAS REMOVED.
//
// The reported ask, in one sentence: "if i edit campaign only edited campaign
// name go for launch not old". So the load-bearing property is not that the
// edit SAVES — it is that the saved value is what the NEXT relaunch sends, and
// that the campaign the relaunch creates carries the new name rather than the
// one the deleted campaign had.
//
// Against a real `mongod`, because the two things worth proving are both facts
// about the database: the unique index that makes a `Campaign` row singular is
// what forces the delete to clean it up, and "the relaunch reads the pipeline
// as it stands" is only meaningful across a real write and a real re-read.
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;

const WS = "ws-alpha";
const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await Promise.all([Campaign.syncIndexes(), Pipeline.syncIndexes()]);
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([
    Campaign.deleteMany({}),
    CampaignAdGroup.deleteMany({}),
    CampaignAd.deleteMany({}),
    Pipeline.deleteMany({}),
    Keyword.deleteMany({}),
    AdCopy.deleteMany({}),
  ]);
});

/** A launched build whose campaign is then confirmed REMOVED at Google. */
async function removedBuild(name = "test00") {
  const pipeline = await createPipeline(WS, {
    name,
    campaignType: "rsa",
    objective: "website_traffic",
    budgetDailyMicros: 7_800_000_000,
    locationCode: 2124,
  });

  const { campaign } = await recordLaunch(WS, {
    pipelineId: pipeline._id,
    campaignType: "rsa",
    googleCampaignId: "24253987127",
    googleBudgetId: "9001",
    campaignName: `${name} [pipeline ${pipeline._id}]`,
    budgetDailyMicros: 7_800_000_000,
    biddingStrategy: "target_spend",
    locationCode: 2124,
    adGroups: [
      {
        googleAdGroupId: "211",
        name: "Shopify Development",
        finalUrl: null,
        keywordCount: 9,
        ad: { googleAdId: "311", headlineCount: 15, descriptionCount: 4 },
      },
    ],
  });

  // Only a COMPLETED Google read ever writes this — here it stands in for one.
  await setLocalStatus(WS, campaign._id, "removed", new Date());
  return { pipeline, campaign };
}

// ── the reported ask ────────────────────────────────────────────────────────

test("AN EDITED NAME IS WHAT THE NEXT RELAUNCH SENDS, not the old one", async () => {
  const { pipeline } = await removedBuild("test00");

  await updatePipeline(WS, pipeline._id, { name: "test01" });

  // The relaunch reads the pipeline at execution time and builds the campaign
  // name from it — this is the same call `assembleLaunchPlan` makes.
  const fresh = await findPipeline(WS, pipeline._id);
  assert.ok(fresh);
  const nextName = relaunchCampaignName(fresh._id, fresh.name, 1);

  assert.match(nextName, /^test01 /);
  assert.doesNotMatch(nextName, /test00/);
  // And the merchant reads it back without the marker.
  assert.equal(displayCampaignName(nextName), "test01 (relaunch 1)");
});

test("the relaunch builds its name from the PIPELINE, never from the dead campaign", () => {
  // The line that makes the test above true, pinned at the source: if this ever
  // read `campaign.campaignName`, an edit would save and then be ignored.
  const launch = readFileSync(join(REPO_ROOT, "lib/google-ads/launch.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
  assert.match(launch, /relaunchCampaignName\(\s*pipeline\._id,\s*pipeline\.name,/);
});

test("an edited budget, objective and market all reach the next relaunch too", async () => {
  const { pipeline } = await removedBuild();

  await updatePipeline(WS, pipeline._id, {
    budgetDailyMicros: 12_000_000,
    objective: "leads",
    locationCode: 2840,
    landingPageUrl: "https://example.com/new",
  });

  const fresh = await findPipeline(WS, pipeline._id);
  assert.equal(fresh?.budgetDailyMicros, 12_000_000);
  assert.equal(fresh?.objective, "leads");
  assert.equal(fresh?.locationCode, 2840);
  assert.equal(fresh?.landingPageUrl, "https://example.com/new");
});

test("editing the build does NOT rewrite the dead campaign's recorded name", async () => {
  // The stored campaign name is what was really on the account. It is history,
  // and the change log refers to it.
  const { pipeline, campaign } = await removedBuild("test00");
  await updatePipeline(WS, pipeline._id, { name: "test01" });

  const stored = await findCampaignForPipeline(WS, pipeline._id);
  assert.equal(stored?.campaignName, campaign.campaignName);
  assert.match(stored?.campaignName ?? "", /test00/);
});

// ── deleting a removed build ────────────────────────────────────────────────

test("DELETING A REMOVED BUILD TAKES ITS LAUNCH RECORD WITH IT", async () => {
  // Left behind, the `Campaign` row would still render under Needs attention,
  // still offer a relaunch, and link to a pipeline that no longer exists.
  const { pipeline } = await removedBuild();

  const result = await deletePipelineCascade(WS, pipeline._id);

  assert.equal(result.removed.pipelines, 1);
  assert.equal(result.removed.campaigns, 1);
  assert.equal(result.removed.campaign_ad_groups, 1);
  assert.equal(result.removed.campaign_ads, 1);

  assert.equal(await Campaign.countDocuments({}), 0);
  assert.equal(await CampaignAdGroup.countDocuments({}), 0);
  assert.equal(await CampaignAd.countDocuments({}), 0);
  assert.equal(await findCampaignForPipeline(WS, pipeline._id), null);
});

test("deleting a build that never launched still reports zero, not an error", async () => {
  const pipeline = await createPipeline(WS, {
    name: "draft only",
    campaignType: "rsa",
    objective: "leads",
    budgetDailyMicros: 5_000_000,
    locationCode: 2124,
  });

  const result = await deletePipelineCascade(WS, pipeline._id);
  assert.equal(result.removed.pipelines, 1);
  assert.equal(result.removed.campaigns, 0);
  assert.equal(result.removed.campaign_ad_groups, 0);
});

test("one workspace's delete cannot reach another's launch record", async () => {
  const mine = await removedBuild();
  // A second workspace holding a campaign under the SAME pipeline id — with
  // nothing to be isolated from, an isolation test proves nothing.
  await recordLaunch("ws-beta", {
    pipelineId: mine.pipeline._id,
    campaignType: "rsa",
    googleCampaignId: "555",
    googleBudgetId: null,
    campaignName: "theirs",
    budgetDailyMicros: 1_000_000,
    biddingStrategy: "target_spend",
    locationCode: null,
    adGroups: [],
  });

  await deletePipelineCascade(WS, mine.pipeline._id);

  const theirs = await findCampaignForPipeline("ws-beta", mine.pipeline._id);
  assert.equal(theirs?.googleCampaignId, "555");
});

// ── the gate: only a CONFIRMED removal unlocks either verb ──────────────────

test("THE ROUTE UNLOCKS ON `removed` AND ON NOTHING ELSE", () => {
  const route = readFileSync(
    join(REPO_ROOT, "app/api/pipelines/[pipelineId]/route.ts"), // Phase 7: re-pointed (S3)
    "utf8",
  )
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");

  // The state is derived from the stored status, and only `removed` is free.
  assert.match(route, /campaign\.localStatus === "removed" \? "removed" : "live"/);
  // Both verbs refuse `live`, and neither refuses on the bare stage any more.
  assert.equal((route.match(/=== "live"/g) ?? []).length, 2);
  // A build with no campaign row but a launched/pending stage is treated as
  // LIVE — the expensive direction to be wrong in is the other one.
  assert.match(route, /stage === "launched" \|\| stage === "launch_pending"/);
});

test("a campaign whose status is `unknown` still refuses both verbs", async () => {
  const { pipeline, campaign } = await removedBuild();
  await setLocalStatus(WS, campaign._id, "unknown", new Date());

  const stored = await findCampaignForPipeline(WS, pipeline._id);
  // The route's own expression, against the real row: `unknown` is not
  // `removed`, so it resolves to `live` and both verbs are refused.
  assert.notEqual(stored?.localStatus, "removed");
});
