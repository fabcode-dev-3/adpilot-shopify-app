import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { GoogleImageAsset, Pipeline } from "../models";
import { connectMongo } from "../mongo";
import {
  deleteGoogleImage,
  deleteGoogleImagesForPipeline,
  deleteGoogleImagesForWorkspace,
  findGoogleImage,
  listGoogleImageStorageKeys,
  listGoogleImages,
  recordGoogleImage,
} from "./google-images";
import { deletePipelineCascade } from "../cascade";

// Real `mongod`, BOTH workspaces' rows present under the SAME pipeline id —
// the shape that exposes a dropped tenant clause.

let mongod: MongoMemoryServer;
const WS_A = "ws-alpha";
const WS_B = "ws-beta";
const PIPE = "pipeline-shared-id";

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await GoogleImageAsset.syncIndexes();
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await GoogleImageAsset.deleteMany({});
  await Pipeline.deleteMany({});
});

function row(workspaceId: string, id: string, role: "landscape" | "square" | "logo" = "square") {
  return recordGoogleImage(workspaceId, {
    id,
    pipelineId: PIPE,
    role,
    source: "upload",
    storageKey: `adpilot-shopify/workspaces/${workspaceId}/creative/${id}.jpg`,
    contentType: "image/jpeg",
    byteSize: 1000,
    width: 1200,
    height: 1200,
  });
}

test("the index leads with the tenant", async () => {
  const indexes = await GoogleImageAsset.collection.indexes();
  const compound = indexes.filter((index) => Object.keys(index.key).length > 1);
  assert.ok(compound.length > 0);
  for (const index of compound) assert.equal(Object.keys(index.key)[0], "workspaceId");
});

test("write and read back, every field intact, in creation order", async () => {
  await row(WS_A, "img-1", "landscape");
  await row(WS_A, "img-2", "logo");
  const rows = await listGoogleImages(WS_A, PIPE);
  assert.deepEqual(rows.map((r) => [r._id, r.role]), [["img-1", "landscape"], ["img-2", "logo"]]);
  assert.equal(rows[0].width, 1200);
  assert.equal(rows[0].source, "upload");
});

test("one workspace can neither read, find nor delete another's image under the same pipeline id", async () => {
  await row(WS_A, "a-img");
  await row(WS_B, "b-img");
  assert.deepEqual((await listGoogleImages(WS_A, PIPE)).map((r) => r._id), ["a-img"]);
  assert.equal(await findGoogleImage(WS_A, PIPE, "b-img"), null);
  assert.equal(await deleteGoogleImage(WS_A, PIPE, "b-img"), null);
  assert.deepEqual((await listGoogleImages(WS_B, PIPE)).map((r) => r._id), ["b-img"]);
  assert.deepEqual(await listGoogleImageStorageKeys(WS_A, PIPE), ["adpilot-shopify/workspaces/ws-alpha/creative/a-img.jpg"]);
});

test("the scoped deletes stay in their tenant", async () => {
  await row(WS_A, "a-1");
  await row(WS_B, "b-1");
  assert.equal(await deleteGoogleImagesForPipeline(WS_A, PIPE), 1);
  assert.equal((await listGoogleImages(WS_B, PIPE)).length, 1);
  await row(WS_A, "a-2");
  assert.equal(await deleteGoogleImagesForWorkspace(WS_A), 1);
  assert.equal((await listGoogleImages(WS_B, PIPE)).length, 1);
});

test("deleting a Google draft takes its images with it, and not another workspace's", async () => {
  const now = new Date();
  await Pipeline.create({
    _id: PIPE,
    workspaceId: WS_A,
    name: "Bakery stores",
    campaignType: "local",
    objective: "local_store_visits",
    stage: "draft",
    budgetDailyMicros: 10_000_000,
    businessName: "Crumb Bakery",
    createdAt: now,
    updatedAt: now,
  });
  await row(WS_A, "a-1", "landscape");
  await row(WS_A, "a-2", "logo");
  await row(WS_B, "b-1");

  const result = await deletePipelineCascade(WS_A, PIPE);
  assert.equal(result.removed.google_image_assets, 2);
  assert.equal((await listGoogleImages(WS_A, PIPE)).length, 0);
  assert.equal((await listGoogleImages(WS_B, PIPE)).length, 1, "another workspace's rows survive");
});
