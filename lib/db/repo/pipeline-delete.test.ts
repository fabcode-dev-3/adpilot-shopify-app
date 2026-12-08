import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import {
  Pipeline,
  Keyword,
  AdCopy,
  AdGroupCopy,
  NegativeKeyword,
  PipelineAdGroup,
  AdAsset,
} from "../models";
import { connectMongo } from "../mongo";
import { deletePipelineCascade } from "../cascade";
import { createPipeline, findPipeline, updatePipeline, listPipelines } from "./pipelines";
import { replaceKeywordsForSource, upsertAdCopy } from "./campaign-build";
import { addNegatives, replaceAdGroupPlan, replaceGeneratedAssets } from "./campaign-structure";
import { upsertAdGroupCopy } from "./ad-group-copy";

// ─────────────────────────────────────────────────────────────────────────────
// DELETING AND EDITING ONE BUILD.
//
// `deletePipeline` on its own removes the Pipeline ROW and nothing else. Every
// keyword, headline, planned ad group, negative and asset would stay behind,
// owned by an id that no longer resolves — invisible, un-listable, and counted
// by nothing. These tests exist because that orphaning is silent: the delete
// reports success either way, so only a count of what is actually left in the
// collections can tell the two apart.
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;
const WS_A = "ws-alpha";
const WS_B = "ws-beta";

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await Promise.all([
    Pipeline.syncIndexes(),
    Keyword.syncIndexes(),
    AdCopy.syncIndexes(),
    AdGroupCopy.syncIndexes(),
    NegativeKeyword.syncIndexes(),
    PipelineAdGroup.syncIndexes(),
    AdAsset.syncIndexes(),
  ]);
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([
    Pipeline.deleteMany({}),
    Keyword.deleteMany({}),
    AdCopy.deleteMany({}),
    AdGroupCopy.deleteMany({}),
    NegativeKeyword.deleteMany({}),
    PipelineAdGroup.deleteMany({}),
    AdAsset.deleteMany({}),
  ]);
});

/** A build with one of everything it can own. */
async function seedFullBuild(workspaceId: string, name: string) {
  const pipeline = await createPipeline(workspaceId, {
    name,
    campaignType: "rsa",
    objective: "leads",
    budgetDailyMicros: 25_000_000,
    landingPageUrl: "https://example.com/",
    locationCode: 2356,
  });
  const pipelineId = String(pipeline._id);

  await replaceKeywordsForSource(workspaceId, pipelineId, "manual", [
    { text: "running shoes", matchType: "exact" },
    { text: "trail runners", matchType: "exact" },
  ]);
  await upsertAdCopy(workspaceId, pipelineId, {
    headlines: ["One", "Two", "Three"],
    descriptions: ["First description", "Second description"],
  });
  await addNegatives(workspaceId, pipelineId, [
    { text: "free", matchType: "broad", level: "campaign", source: "manual" },
  ]);
  const [adGroup] = await replaceAdGroupPlan(workspaceId, pipelineId, [{ name: "Shoes" }]);
  // The ad group's OWN copy, which is a different row from the campaign's and
  // is addressed by the group id rather than by the pipeline.
  await upsertAdGroupCopy(workspaceId, pipelineId, String(adGroup._id), {
    headlines: ["Group one", "Group two", "Group three"],
    descriptions: ["Group description one", "Group description two"],
  });
  await replaceGeneratedAssets(workspaceId, pipelineId, "callout", [
    { kind: "callout", calloutText: "Free shipping" },
  ]);

  return pipelineId;
}

async function countsFor(workspaceId: string, pipelineId: string) {
  return {
    pipelines: await Pipeline.countDocuments({ workspaceId, _id: pipelineId }),
    keywords: await Keyword.countDocuments({ workspaceId, pipelineId }),
    adCopy: await AdCopy.countDocuments({ workspaceId, pipelineId }),
    adGroupCopy: await AdGroupCopy.countDocuments({ workspaceId, pipelineId }),
    negatives: await NegativeKeyword.countDocuments({ workspaceId, pipelineId }),
    adGroups: await PipelineAdGroup.countDocuments({ workspaceId, pipelineId }),
    assets: await AdAsset.countDocuments({ workspaceId, pipelineId }),
  };
}

// ── delete takes everything the build owns ──────────────────────────────────

test("deleting a build removes the build AND everything it owns", async () => {
  const pipelineId = await seedFullBuild(WS_A, "Test build");
  assert.deepEqual(await countsFor(WS_A, pipelineId), {
    pipelines: 1,
    keywords: 2,
    adCopy: 1,
    adGroupCopy: 1,
    negatives: 1,
    adGroups: 1,
    assets: 1,
  });

  const result = await deletePipelineCascade(WS_A, pipelineId);

  assert.deepEqual(await countsFor(WS_A, pipelineId), {
    pipelines: 0,
    keywords: 0,
    adCopy: 0,
    adGroupCopy: 0,
    negatives: 0,
    adGroups: 0,
    assets: 0,
  });
  // EVERY COUNT IS REPORTED. A delete that quietly left rows behind and still
  // said "deleted" is the failure this cascade exists to prevent.
  assert.deepEqual(result.removed, {
    keywords: 2,
    ad_copy: 1,
    negative_keywords: 1,
    ad_group_copy: 1,
    pipeline_ad_groups: 1,
    ad_assets: 1,
    // Local store visits images: zero here (a Search build), reported anyway.
    google_image_assets: 0,
    google_image_objects: 0,
    // ZERO, and reported rather than omitted. This build never launched, so it
    // has no launch record and no optimizer history — but the cascade now
    // removes both when there ARE any (a build whose campaign Google confirmed
    // REMOVED can be deleted), and a count that appears only sometimes is a
    // count nobody can read.
    optimizer_logs: 0,
    campaigns: 0,
    campaign_ad_groups: 0,
    campaign_ads: 0,
    pipelines: 1,
  });
});

test("deleting ONE build leaves another build in the same workspace untouched", async () => {
  const keep = await seedFullBuild(WS_A, "Keep this");
  const drop = await seedFullBuild(WS_A, "Drop this");

  await deletePipelineCascade(WS_A, drop);

  assert.deepEqual(await countsFor(WS_A, keep), {
    pipelines: 1,
    keywords: 2,
    adCopy: 1,
    adGroupCopy: 1,
    negatives: 1,
    adGroups: 1,
    assets: 1,
  });
  assert.deepEqual((await listPipelines(WS_A)).map((p) => p.name), ["Keep this"]);
});

test("deleting a build that owns nothing reports zeroes rather than failing", async () => {
  const pipeline = await createPipeline(WS_A, {
    name: "Bare",
    campaignType: "rsa",
    objective: "leads",
    budgetDailyMicros: 10_000_000,
    locationCode: 2356,
  });
  const result = await deletePipelineCascade(WS_A, String(pipeline._id));
  assert.equal(result.removed.pipelines, 1);
  assert.equal(result.removed.keywords, 0);
});

test("deleting a build that does not exist removes nothing and does not throw", async () => {
  const result = await deletePipelineCascade(WS_A, "11111111-1111-1111-1111-111111111111");
  assert.equal(result.removed.pipelines, 0);
});

// ── tenancy ─────────────────────────────────────────────────────────────────

test("workspace B cannot delete workspace A's build, or any of its rows", async () => {
  const aPipeline = await seedFullBuild(WS_A, "A's build");

  const result = await deletePipelineCascade(WS_B, aPipeline);

  // Nothing matched, and nothing of A's moved.
  assert.equal(result.removed.pipelines, 0);
  assert.equal(result.removed.keywords, 0);
  assert.deepEqual(await countsFor(WS_A, aPipeline), {
    pipelines: 1,
    keywords: 2,
    adCopy: 1,
    adGroupCopy: 1,
    negatives: 1,
    adGroups: 1,
    assets: 1,
  });
});

test("two workspaces deleting their own builds do not reach each other's", async () => {
  const a = await seedFullBuild(WS_A, "Shared name");
  const b = await seedFullBuild(WS_B, "Shared name");

  await deletePipelineCascade(WS_A, a);

  assert.equal((await countsFor(WS_A, a)).pipelines, 0);
  assert.deepEqual(await countsFor(WS_B, b), {
    pipelines: 1,
    keywords: 2,
    adCopy: 1,
    adGroupCopy: 1,
    negatives: 1,
    adGroups: 1,
    assets: 1,
  });
});

// ── edit ────────────────────────────────────────────────────────────────────

test("editing a build changes the settings and leaves its work alone", async () => {
  const pipelineId = await seedFullBuild(WS_A, "Before");

  const updated = await updatePipeline(WS_A, pipelineId, {
    name: "After",
    objective: "sales",
    budgetDailyMicros: 50_000_000,
    landingPageUrl: "https://example.com/new",
    locationCode: 2826,
  });

  assert.equal(updated?.name, "After");
  assert.equal(updated?.objective, "sales");
  assert.equal(updated?.budgetDailyMicros, 50_000_000);
  assert.equal(updated?.landingPageUrl, "https://example.com/new");
  assert.equal(updated?.locationCode, 2826);
  // An edit is a settings change, not a reset — the keywords and copy stay.
  assert.equal((await countsFor(WS_A, pipelineId)).keywords, 2);
  assert.equal((await countsFor(WS_A, pipelineId)).adCopy, 1);
});

test("clearing the landing page stores null rather than losing the field", async () => {
  const pipelineId = await seedFullBuild(WS_A, "Build");
  const updated = await updatePipeline(WS_A, pipelineId, { landingPageUrl: null });
  assert.equal(updated?.landingPageUrl ?? null, null);
});

test("workspace B cannot edit workspace A's build", async () => {
  const aPipeline = await seedFullBuild(WS_A, "A's build");

  assert.equal(await updatePipeline(WS_B, aPipeline, { name: "Hijacked" }), null);
  assert.equal((await findPipeline(WS_A, aPipeline))?.name, "A's build");
});

test("an edit does not move the stage", async () => {
  // The stage is forward-only and owned by `advanceStage`. An edit that reset it
  // would make a build with keywords claim to be a fresh draft.
  const pipelineId = await seedFullBuild(WS_A, "Build");
  const before = (await findPipeline(WS_A, pipelineId))?.stage;
  await updatePipeline(WS_A, pipelineId, { name: "Renamed" });
  assert.equal((await findPipeline(WS_A, pipelineId))?.stage, before);
});
