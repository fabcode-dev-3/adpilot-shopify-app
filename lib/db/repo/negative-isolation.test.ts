import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { NegativeKeyword, PipelineAdGroup } from "../models";
import { connectMongo } from "../mongo";
import {
  listNegatives,
  addNegatives,
  updateNegative,
  removeNegative,
  deleteNegativesForPipeline,
  replaceAdGroupPlan,
} from "./campaign-structure";
import { buildNegativeContext } from "../../keywords/negative-context";

// ─────────────────────────────────────────────────────────────────────────────
// A NEGATIVE BELONGS TO ONE WORKSPACE AND ONE PIPELINE. PROVED, NOT ASSERTED.
//
// Against a real `mongod`, because the two properties that matter are both
// facts about the database rather than about the code that calls it:
//
//  · the UNIQUE index is what makes a duplicate a refusal. "The schema declares
//    one" and "a duplicate is refused" are different claims, and `autoIndex` is
//    off, so only `syncIndexes()` makes the second one true.
//  · isolation is a claim about what a query returns WHEN ANOTHER TENANT'S ROWS
//    ARE PHYSICALLY PRESENT. Every test below seeds workspace A and workspace B
//    under the SAME pipeline id — the shape that exposes a dropped tenant
//    clause. With nothing to be isolated from, an isolation test proves nothing.
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;

const WS_A = "ws-alpha";
const WS_B = "ws-beta";
const PIPE = "pipeline-one";

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await Promise.all([NegativeKeyword.syncIndexes(), PipelineAdGroup.syncIndexes()]);
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([NegativeKeyword.deleteMany({}), PipelineAdGroup.deleteMany({})]);
});

// ── the unique index is really built ────────────────────────────────────────

test("the duplicate refusal is the DATABASE's, not application logic", async () => {
  const indexes = await NegativeKeyword.collection.indexes();
  const unique = indexes.find((index) => index.unique);
  assert.ok(unique, "negative_keywords must carry a unique index");
  assert.deepEqual(Object.keys(unique.key), [
    "workspaceId",
    "pipelineId",
    "level",
    "adGroupId",
    "text",
    "matchType",
  ]);
  // THE TENANT LEADS IT. Without `workspaceId` first, two workspaces could not
  // hold the same negative on their own campaigns.
  assert.equal(Object.keys(unique.key)[0], "workspaceId");
});

// ── persistence lands on the right workspace and pipeline ───────────────────

test("AI RECOMMENDATIONS PERSIST TO THE CORRECT WORKSPACE AND PIPELINE", async () => {
  const result = await addNegatives(WS_A, PIPE, [
    {
      text: "shopify developer jobs",
      matchType: "phrase",
      level: "campaign",
      adGroupId: null,
      source: "generated",
      reason: "Job seekers, not clients hiring an agency.",
    },
  ]);

  assert.equal(result.added, 1);

  const stored = await listNegatives(WS_A, PIPE);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].workspaceId, WS_A);
  assert.equal(stored[0].pipelineId, PIPE);
  // The SOURCE survives, so a term this app proposed is never presented back as
  // the merchant's own decision.
  assert.equal(stored[0].source, "generated");
  assert.equal(stored[0].reason, "Job seekers, not clients hiring an agency.");

  // And the other workspace has nothing, under the same pipeline id.
  assert.deepEqual(await listNegatives(WS_B, PIPE), []);
});

test("a manually added negative is stored as the merchant's own", async () => {
  await addNegatives(WS_A, PIPE, [
    { text: "free", matchType: "broad", level: "campaign", adGroupId: null, source: "manual" },
  ]);
  const stored = await listNegatives(WS_A, PIPE);
  assert.equal(stored[0].source, "manual");
});

// ── isolation, with both tenants' rows present ──────────────────────────────

test("ANOTHER WORKSPACE'S NEGATIVES CANNOT LEAK INTO THIS CAMPAIGN'S CONTEXT", async () => {
  await addNegatives(WS_A, PIPE, [
    { text: "mine", matchType: "phrase", level: "campaign", adGroupId: null, source: "manual" },
  ]);
  await addNegatives(WS_B, PIPE, [
    { text: "theirs", matchType: "phrase", level: "campaign", adGroupId: null, source: "manual" },
  ]);

  const mine = await listNegatives(WS_A, PIPE);
  assert.deepEqual(mine.map((row) => row.text), ["mine"]);

  // The context the model is given is built from THAT read and nothing else.
  const context = buildNegativeContext({
    campaignType: "rsa",
    objective: "leads",
    keywords: [],
    adGroups: [],
    existingNegatives: mine.map((row) => ({ text: row.text, matchType: row.matchType })),
  });
  assert.deepEqual(context.existingNegatives, [{ text: "mine", matchType: "phrase" }]);
});

test("the same negative on two workspaces is legal — the unique key is per tenant", async () => {
  const a = await addNegatives(WS_A, PIPE, [
    { text: "free", matchType: "broad", level: "campaign", adGroupId: null, source: "manual" },
  ]);
  const b = await addNegatives(WS_B, PIPE, [
    { text: "free", matchType: "broad", level: "campaign", adGroupId: null, source: "manual" },
  ]);
  assert.equal(a.added, 1);
  assert.equal(b.added, 1);
});

test("a duplicate within ONE campaign is skipped, not thrown", async () => {
  await addNegatives(WS_A, PIPE, [
    { text: "free", matchType: "broad", level: "campaign", adGroupId: null, source: "manual" },
  ]);
  const again = await addNegatives(WS_A, PIPE, [
    { text: "free", matchType: "broad", level: "campaign", adGroupId: null, source: "generated" },
    { text: "cheap", matchType: "broad", level: "campaign", adGroupId: null, source: "generated" },
  ]);
  assert.equal(again.added, 1);
  assert.equal(again.skipped, 1);
});

test("the same text at two match types is TWO criteria, and both are legal", async () => {
  const result = await addNegatives(WS_A, PIPE, [
    { text: "free", matchType: "broad", level: "campaign", adGroupId: null, source: "manual" },
    { text: "free", matchType: "phrase", level: "campaign", adGroupId: null, source: "manual" },
  ]);
  assert.equal(result.added, 2);
});

// ── editing ─────────────────────────────────────────────────────────────────

test("an edit is scoped by workspace AND pipeline, never by id alone", async () => {
  await addNegatives(WS_A, PIPE, [
    { text: "mine", matchType: "phrase", level: "campaign", adGroupId: null, source: "generated" },
  ]);
  const [row] = await listNegatives(WS_A, PIPE);

  // Workspace B holds the id but not the row.
  const stolen = await updateNegative(WS_B, PIPE, row._id, {
    text: "hijacked",
    matchType: "broad",
    level: "campaign",
    adGroupId: null,
  });
  assert.equal(stolen, null);

  const untouched = await listNegatives(WS_A, PIPE);
  assert.equal(untouched[0].text, "mine");
});

test("EDITING A SUGGESTION MAKES IT THE MERCHANT'S OWN", async () => {
  // Leaving it `generated` would keep presenting their own words back to them
  // as something this app proposed.
  await addNegatives(WS_A, PIPE, [
    { text: "mine", matchType: "phrase", level: "campaign", adGroupId: null, source: "generated" },
  ]);
  const [row] = await listNegatives(WS_A, PIPE);

  const updated = await updateNegative(WS_A, PIPE, row._id, {
    text: "mine edited",
    matchType: "broad",
    level: "campaign",
    adGroupId: null,
  });

  assert.equal(updated?.text, "mine edited");
  assert.equal(updated?.matchType, "broad");
  assert.equal(updated?.source, "manual");
});

test("clearing a reason UNSETS it rather than storing an empty one", async () => {
  await addNegatives(WS_A, PIPE, [
    {
      text: "mine",
      matchType: "phrase",
      level: "campaign",
      adGroupId: null,
      source: "generated",
      reason: "originally suggested",
    },
  ]);
  const [row] = await listNegatives(WS_A, PIPE);

  await updateNegative(WS_A, PIPE, row._id, {
    text: "mine",
    matchType: "phrase",
    level: "campaign",
    adGroupId: null,
    reason: null,
  });

  const [after] = await listNegatives(WS_A, PIPE);
  assert.equal(after.reason ?? null, null);
});

// ── removal ─────────────────────────────────────────────────────────────────

test("one workspace cannot remove another's negative", async () => {
  await addNegatives(WS_A, PIPE, [
    { text: "mine", matchType: "phrase", level: "campaign", adGroupId: null, source: "manual" },
  ]);
  const [row] = await listNegatives(WS_A, PIPE);

  assert.equal(await removeNegative(WS_B, PIPE, row._id), false);
  assert.equal((await listNegatives(WS_A, PIPE)).length, 1);

  assert.equal(await removeNegative(WS_A, PIPE, row._id), true);
  assert.equal((await listNegatives(WS_A, PIPE)).length, 0);
});

test("the pipeline-wide delete scopes to one workspace", async () => {
  await addNegatives(WS_A, PIPE, [
    { text: "mine", matchType: "phrase", level: "campaign", adGroupId: null, source: "manual" },
  ]);
  await addNegatives(WS_B, PIPE, [
    { text: "theirs", matchType: "phrase", level: "campaign", adGroupId: null, source: "manual" },
  ]);

  await deleteNegativesForPipeline(WS_A, PIPE);

  assert.equal((await listNegatives(WS_A, PIPE)).length, 0);
  assert.equal((await listNegatives(WS_B, PIPE)).length, 1);
});

// ── ad-group scoping ────────────────────────────────────────────────────────

test("a negative can be scoped to one ad group, and the same text at campaign level is separate", async () => {
  await replaceAdGroupPlan(WS_A, PIPE, [{ name: "Development", finalUrl: null }]);
  const [group] = await PipelineAdGroup.find({ workspaceId: WS_A, pipelineId: PIPE }).lean();

  const result = await addNegatives(WS_A, PIPE, [
    { text: "themes", matchType: "phrase", level: "campaign", adGroupId: null, source: "manual" },
    {
      text: "themes",
      matchType: "phrase",
      level: "ad_group",
      adGroupId: String(group._id),
      source: "manual",
    },
  ]);

  // Both legal: the SAME text at campaign level and at ad-group level are two
  // different, both-valid Google criteria — which is why `level` and
  // `adGroupId` are in the unique key.
  assert.equal(result.added, 2);

  const stored = await listNegatives(WS_A, PIPE);
  assert.equal(stored.filter((row) => row.level === "ad_group").length, 1);
  assert.equal(
    stored.find((row) => row.level === "ad_group")?.adGroupId,
    String(group._id),
  );
});
