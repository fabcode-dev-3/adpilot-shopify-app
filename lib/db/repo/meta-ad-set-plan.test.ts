import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { MetaAdSetPlan, MetaPipeline } from "../models";
import { connectMongo } from "../mongo";
import {
  findMetaAdSetPlan,
  upsertMetaAdSetPlan,
  deleteMetaAdSetPlanForPipeline,
  deleteMetaAdSetPlansForWorkspace,
  type MetaAdSetPlanWrite,
} from "./meta-ad-set-plans";
import { createMetaPipeline } from "./meta-pipelines";
import { deleteMetaPipelineCascade } from "../cascade";
import {
  adSetPlanFromRow,
  validateAdSetPlan,
  type StoredAdSetPlanRow,
} from "../../meta-ads/ad-set-plan";

// ─────────────────────────────────────────────────────────────────────────────
// ONE AD SET PER CAMPAIGN, AND WHOSE IT IS.
//
// Four properties, none of which a pure test can show:
//
//   · THE UNIQUE INDEX IS BUILT, not merely declared. `lib/db/mongo.ts` sets
//     `autoIndex: false` on purpose, so "the schema says unique" and "a second
//     row is refused" are two different claims and only the second matters.
//   · A SAVE REPLACES. Clearing a placement has to `$unset` the field, not be
//     silently dropped as a `$set: undefined`.
//   · A SECOND SAVE UPDATES THE SAME ROW rather than racing the index.
//   · TENANCY holds with the other tenant's rows PHYSICALLY PRESENT under the
//     same pipeline id — the only arrangement that can expose a dropped filter.
//
// Runs against `mongodb-memory-server`, exactly as the other repository tests
// in this directory do and for the same reasons.
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;

const WS_A = "ws-alpha";
const WS_B = "ws-beta";
const PIPE = "pipeline-one";

const IN = 2356;
const US = 2840;

const BASE: MetaAdSetPlanWrite = {
  locationCodes: [IN],
  ageMin: 25,
  ageMax: 54,
  genders: "female",
  advantageAudience: false,
  placementMode: "manual",
  publisherPlatforms: ["instagram"],
  instagramPositions: ["stream", "reels"],
  startTime: new Date("2026-10-01T00:00:00.000Z"),
  endTime: new Date("2026-10-10T00:00:00.000Z"),
};

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await MetaAdSetPlan.syncIndexes();
  await MetaPipeline.syncIndexes();
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([MetaAdSetPlan.deleteMany({}), MetaPipeline.deleteMany({})]);
});

// ── the index is real ───────────────────────────────────────────────────────

test("THE UNIQUE KEY IS BUILT, and it leads with the tenant", async () => {
  const indexes = await MetaAdSetPlan.collection.indexes();
  const unique = indexes.find(
    (index) =>
      JSON.stringify(index.key) === JSON.stringify({ workspaceId: 1, metaPipelineId: 1 }),
  );
  assert.ok(unique, "the compound index was not built");
  assert.equal(unique?.unique, true, "one ad set per campaign must be a DATABASE refusal");

  for (const index of indexes) {
    const keys = Object.keys(index.key);
    if (keys.length > 1) {
      assert.equal(keys[0], "workspaceId", `${keys.join(",")} does not lead with the tenant`);
    }
  }
});

test("a second row for the same campaign is refused by the database", async () => {
  await upsertMetaAdSetPlan(WS_A, PIPE, BASE);
  await assert.rejects(
    () => MetaAdSetPlan.create({ workspaceId: WS_A, metaPipelineId: PIPE }),
    (err: { code?: number }) => err.code === 11000,
  );
});

// ── write and read back ─────────────────────────────────────────────────────

test("every field survives the round trip", async () => {
  await upsertMetaAdSetPlan(WS_A, PIPE, BASE);
  const row = await findMetaAdSetPlan(WS_A, PIPE);

  assert.ok(row);
  assert.deepEqual(row.locationCodes, [IN]);
  assert.equal(row.ageMin, 25);
  assert.equal(row.ageMax, 54);
  assert.equal(row.genders, "female");
  assert.equal(row.advantageAudience, false);
  assert.equal(row.placementMode, "manual");
  assert.deepEqual(row.publisherPlatforms, ["instagram"]);
  assert.deepEqual(row.instagramPositions, ["stream", "reels"]);
  assert.equal(row.startTime?.toISOString(), "2026-10-01T00:00:00.000Z");
});

test("THE STORED ROW READS BACK AS THE PLAN THE LAUNCH WOULD SEND", async () => {
  // The join between the repository and the pure layer, which is where a
  // field name typo would otherwise be invisible until a launch.
  await upsertMetaAdSetPlan(WS_A, PIPE, BASE);
  const row = await findMetaAdSetPlan(WS_A, PIPE);
  const plan = adSetPlanFromRow(row, null);

  assert.deepEqual(plan.locationCodes, [IN]);
  assert.equal(plan.genders, "female");
  assert.equal(plan.placements.mode, "manual");
  assert.deepEqual(plan.placements.instagramPositions, ["stream", "reels"]);
  assert.deepEqual(validateAdSetPlan(plan, new Date("2026-09-22T00:00:00.000Z")).problems, []);
});

test("a second save updates the SAME row and keeps its id and createdAt", async () => {
  const first = await upsertMetaAdSetPlan(WS_A, PIPE, BASE);
  const second = await upsertMetaAdSetPlan(WS_A, PIPE, { ...BASE, ageMin: 30 });

  assert.equal(second._id, first._id);
  assert.equal(second.createdAt.getTime(), first.createdAt.getTime());
  assert.equal(second.ageMin, 30);
  assert.equal(await MetaAdSetPlan.countDocuments({ workspaceId: WS_A }), 1);
});

// ── a save REPLACES ─────────────────────────────────────────────────────────

test("SWITCHING TO AUTOMATIC CLEARS THE POSITIONS — `$unset`, not a dropped undefined", async () => {
  // `$set: { field: undefined }` is silently dropped by Mongo, so a positions
  // list left behind would sit in the document reading as "set" while nothing
  // sends it — and a review summary would have to decide whether to show it.
  await upsertMetaAdSetPlan(WS_A, PIPE, BASE);
  await upsertMetaAdSetPlan(WS_A, PIPE, {
    ...BASE,
    placementMode: "advantage",
    publisherPlatforms: undefined,
    instagramPositions: undefined,
  });

  const raw = await MetaAdSetPlan.collection.findOne({
    workspaceId: WS_A,
    metaPipelineId: PIPE,
  });
  assert.ok(raw);
  assert.equal("publisherPlatforms" in raw, false);
  assert.equal("instagramPositions" in raw, false);
  assert.equal(raw.placementMode, "advantage");
});

test("an EMPTY array clears the field too, rather than storing []", async () => {
  await upsertMetaAdSetPlan(WS_A, PIPE, BASE);
  await upsertMetaAdSetPlan(WS_A, PIPE, { ...BASE, instagramPositions: [] });

  const raw = await MetaAdSetPlan.collection.findOne({
    workspaceId: WS_A,
    metaPipelineId: PIPE,
  });
  assert.equal("instagramPositions" in (raw ?? {}), false);
});

test("clearing a date stores an absence, never the string null", async () => {
  await upsertMetaAdSetPlan(WS_A, PIPE, BASE);
  await upsertMetaAdSetPlan(WS_A, PIPE, { ...BASE, startTime: null, endTime: null });

  const raw = await MetaAdSetPlan.collection.findOne({
    workspaceId: WS_A,
    metaPipelineId: PIPE,
  });
  assert.ok(raw);
  assert.equal("startTime" in raw, false);
  assert.equal("endTime" in raw, false);
  // And it reads back as "runs from launch until you stop it". The cast is the
  // native driver's untyped document meeting the pure layer's structural one —
  // which is the shape a real read produces after `.lean()`.
  assert.equal(adSetPlanFromRow(raw as StoredAdSetPlanRow, null).startTime, null);
});

// ── tenancy, both tenants present under one pipeline id ─────────────────────

test("ONE WORKSPACE CANNOT READ ANOTHER'S AD SET", async () => {
  await upsertMetaAdSetPlan(WS_A, PIPE, BASE);
  await upsertMetaAdSetPlan(WS_B, PIPE, { ...BASE, locationCodes: [US], ageMin: 18 });

  const a = await findMetaAdSetPlan(WS_A, PIPE);
  const b = await findMetaAdSetPlan(WS_B, PIPE);
  assert.deepEqual(a?.locationCodes, [IN]);
  assert.deepEqual(b?.locationCodes, [US]);
  assert.equal(await findMetaAdSetPlan("ws-nobody", PIPE), null);
});

test("ONE WORKSPACE'S SAVE CANNOT OVERWRITE ANOTHER'S", async () => {
  await upsertMetaAdSetPlan(WS_A, PIPE, BASE);
  await upsertMetaAdSetPlan(WS_B, PIPE, { ...BASE, ageMin: 18, ageMax: 24 });

  const a = await findMetaAdSetPlan(WS_A, PIPE);
  assert.equal(a?.ageMin, 25, "A's ad set was changed by B's save");
  assert.equal(await MetaAdSetPlan.countDocuments({}), 2);
});

test("the same campaign id in two workspaces is two independent rows", async () => {
  const a = await upsertMetaAdSetPlan(WS_A, PIPE, BASE);
  const b = await upsertMetaAdSetPlan(WS_B, PIPE, BASE);
  assert.notEqual(a._id, b._id);
});

// ── the cascades ────────────────────────────────────────────────────────────

test("deleting a campaign takes its ad set, and ONLY its ad set", async () => {
  const keep = await createMetaPipeline(WS_A, {
    name: "Keep",
    objective: "website_traffic",
    budgetDailyMicros: 25_000_000,
  });
  const drop = await createMetaPipeline(WS_A, {
    name: "Drop",
    objective: "website_traffic",
    budgetDailyMicros: 25_000_000,
  });
  await upsertMetaAdSetPlan(WS_A, keep._id, BASE);
  await upsertMetaAdSetPlan(WS_A, drop._id, BASE);
  await upsertMetaAdSetPlan(WS_B, drop._id, BASE);

  const result = await deleteMetaPipelineCascade(WS_A, drop._id);

  assert.equal(result.removed.meta_ad_set_plans, 1);
  assert.equal(await findMetaAdSetPlan(WS_A, drop._id), null);
  assert.ok(await findMetaAdSetPlan(WS_A, keep._id), "the other campaign's ad set went too");
  assert.ok(await findMetaAdSetPlan(WS_B, drop._id), "another tenant's ad set went too");
});

test("the per-campaign and per-workspace deletes both stay inside their tenant", async () => {
  await upsertMetaAdSetPlan(WS_A, PIPE, BASE);
  await upsertMetaAdSetPlan(WS_B, PIPE, BASE);

  assert.equal(await deleteMetaAdSetPlanForPipeline(WS_A, PIPE), 1);
  assert.ok(await findMetaAdSetPlan(WS_B, PIPE));

  await upsertMetaAdSetPlan(WS_A, PIPE, BASE);
  assert.equal(await deleteMetaAdSetPlansForWorkspace(WS_A), 1);
  assert.ok(await findMetaAdSetPlan(WS_B, PIPE));
});

test("deleting nothing reports 0 rather than succeeding vacuously", async () => {
  assert.equal(await deleteMetaAdSetPlanForPipeline(WS_A, "no-such-campaign"), 0);
  assert.equal(await deleteMetaAdSetPlansForWorkspace("ws-nobody"), 0);
});

// ── the schema refuses what the vocabulary does not name ────────────────────

test("a gender outside the vocabulary is refused at write time", async () => {
  await assert.rejects(() =>
    MetaAdSetPlan.create({
      workspaceId: WS_A,
      metaPipelineId: PIPE,
      genders: "everyone",
    }),
  );
});

test("a row with no workspaceId cannot be written at all", async () => {
  // So there is no untenanted row for a scoped query to fail to scope.
  await assert.rejects(() => MetaAdSetPlan.create({ metaPipelineId: PIPE }));
});
