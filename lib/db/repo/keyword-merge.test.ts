import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { Keyword } from "../models";
import { connectMongo } from "../mongo";
import {
  appendKeywordsForSource,
  listKeywords,
  replaceKeywordsForSource,
  setKeywordInclusion,
} from "./campaign-build";

// ─────────────────────────────────────────────────────────────────────────────
// ADDING MANUAL KEYWORDS IS ADDITIVE — the CSV cohort survives it.
//
// The replace is scoped BY SOURCE, so a manual save clears only what a previous
// manual save added. What makes that safe rather than lucky is the unique index
// `{workspaceId, pipelineId, text, matchType}`, which does NOT include the
// source — so a keyword typed by hand that the CSV already holds collides, and
// `insertMany` throws on it even with `ordered: false`.
//
// Against a real `mongod`, because the property under test IS the index: with no
// index there is nothing to collide and a mocked model would prove the mock.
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
  // The constraint is only real if it was actually BUILT — `autoIndex` is off.
  await Keyword.syncIndexes();
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Keyword.deleteMany({});
});

const rows = (...texts: string[]) => texts.map((text) => ({ text, matchType: "exact" as const }));

async function textsFor(workspaceId: string, source?: string): Promise<string[]> {
  const all = await listKeywords(workspaceId, PIPE);
  return all
    .filter((row) => (source ? row.source === source : true))
    .map((row) => row.text)
    .sort();
}

// ── 4 + 5. the CSV cohort survives, the manual one is added ────────────────

test("CSV keywords REMAIN after a manual save, and the manual ones are added", async () => {
  await replaceKeywordsForSource(WS_A, PIPE, "planner", rows("running shoes", "trail runners"));
  await replaceKeywordsForSource(WS_A, PIPE, "manual", rows("hiking boots"));

  assert.deepEqual(await textsFor(WS_A, "planner"), ["running shoes", "trail runners"]);
  assert.deepEqual(await textsFor(WS_A, "manual"), ["hiking boots"]);
  assert.equal((await listKeywords(WS_A, PIPE)).length, 3);
});

test("a SECOND manual save replaces only the manual cohort, never the CSV", async () => {
  await replaceKeywordsForSource(WS_A, PIPE, "planner", rows("running shoes"));
  await replaceKeywordsForSource(WS_A, PIPE, "manual", rows("first paste"));
  await replaceKeywordsForSource(WS_A, PIPE, "manual", rows("second paste"));

  assert.deepEqual(await textsFor(WS_A, "planner"), ["running shoes"]);
  assert.deepEqual(await textsFor(WS_A, "manual"), ["second paste"]);
});

test("a chunked manual paste APPENDS after the first chunk instead of truncating", async () => {
  // The panel sends `append: i > 0`. Sending every chunk as a replacement would
  // leave only the last chunk — a bug that looks like a successful save.
  await replaceKeywordsForSource(WS_A, PIPE, "manual", rows("chunk one a", "chunk one b"));
  await appendKeywordsForSource(WS_A, PIPE, "manual", rows("chunk two a", "chunk two b"));

  assert.deepEqual(await textsFor(WS_A, "manual"), [
    "chunk one a",
    "chunk one b",
    "chunk two a",
    "chunk two b",
  ]);
});

// ── 6. duplicates ──────────────────────────────────────────────────────────

test("a manual keyword that DUPLICATES a CSV row does not create a second row", async () => {
  await replaceKeywordsForSource(WS_A, PIPE, "planner", rows("running shoes"));
  await replaceKeywordsForSource(WS_A, PIPE, "manual", rows("running shoes"));

  const all = await listKeywords(WS_A, PIPE);
  assert.equal(all.filter((row) => row.text === "running shoes").length, 1);
  // The row that survives is the original — the existing keyword keeps its
  // source, and with it its verdict, score, group and enabled state.
  assert.equal(all[0].source, "planner");
});

test("the duplicate does NOT fail the save — the rest of the paste still lands", async () => {
  await replaceKeywordsForSource(WS_A, PIPE, "planner", rows("running shoes"));

  // `insertMany` throws on the collision even with `ordered: false`. Treating
  // that as a failure 500s a save that had already written most of its rows.
  const written = await replaceKeywordsForSource(
    WS_A,
    PIPE,
    "manual",
    rows("running shoes", "hiking boots", "trail socks"),
  );

  assert.equal(written, 2, "the two new keywords are reported as written");
  assert.deepEqual(await textsFor(WS_A, "manual"), ["hiking boots", "trail socks"]);
  assert.deepEqual(await textsFor(WS_A, "planner"), ["running shoes"]);
});

test("the same text at a DIFFERENT match type is a different keyword", async () => {
  await replaceKeywordsForSource(WS_A, PIPE, "planner", [
    { text: "running shoes", matchType: "exact" as const },
  ]);
  await replaceKeywordsForSource(WS_A, PIPE, "manual", [
    { text: "running shoes", matchType: "phrase" as const },
  ]);

  const all = await listKeywords(WS_A, PIPE);
  assert.equal(all.filter((row) => row.text === "running shoes").length, 2);
});

// ── 3. a failed save never destroys what was already there ─────────────────

test("a save that collides on EVERY row deletes nothing and keeps the CSV whole", async () => {
  await replaceKeywordsForSource(WS_A, PIPE, "planner", rows("alpha", "beta"));

  const written = await appendKeywordsForSource(WS_A, PIPE, "manual", rows("alpha", "beta"));

  assert.equal(written, 0);
  assert.deepEqual(await textsFor(WS_A, "planner"), ["alpha", "beta"]);
  assert.equal((await listKeywords(WS_A, PIPE)).length, 2);
});

test("a manual save does not disturb the CSV rows' analysis state", async () => {
  await replaceKeywordsForSource(WS_A, PIPE, "planner", rows("alpha", "beta"));
  const seeded = await listKeywords(WS_A, PIPE);
  // BY TEXT, not by index — `listKeywords` sorts by score, so position 0 is not
  // necessarily "alpha".
  const seededAlpha = seeded.find((row) => row.text === "alpha");
  assert.ok(seededAlpha);
  await setKeywordInclusion(WS_A, PIPE, [
    { _id: seededAlpha._id, enabled: true, verdict: "include", excludeReason: null },
  ]);

  await replaceKeywordsForSource(WS_A, PIPE, "manual", rows("alpha", "gamma"));

  const after = await listKeywords(WS_A, PIPE);
  const alpha = after.find((row) => row.text === "alpha");
  assert.ok(alpha);
  // The classified CSV row is untouched by a manual save that names it.
  assert.equal(alpha.enabled, true);
  assert.equal(alpha.verdict, "include");
  assert.equal(alpha.source, "planner");
});

// ── 7. isolation ───────────────────────────────────────────────────────────

test("WORKSPACE ISOLATION: a manual save in one workspace cannot touch another's", async () => {
  // Both workspaces seeded under the SAME pipeline id, which is the shape that
  // exposes a dropped tenant clause.
  await replaceKeywordsForSource(WS_A, PIPE, "planner", rows("shared text"));
  await replaceKeywordsForSource(WS_B, PIPE, "planner", rows("shared text"));

  await replaceKeywordsForSource(WS_B, PIPE, "manual", rows("only in beta"));

  assert.deepEqual(await textsFor(WS_A), ["shared text"]);
  assert.deepEqual(await textsFor(WS_B), ["only in beta", "shared text"]);
});

test("the same keyword text in two workspaces is NOT a duplicate", async () => {
  // The unique index is scoped to the tenant, so one workspace's keyword can
  // never refuse another's.
  await replaceKeywordsForSource(WS_A, PIPE, "manual", rows("running shoes"));
  const written = await replaceKeywordsForSource(WS_B, PIPE, "manual", rows("running shoes"));

  assert.equal(written, 1);
  assert.equal((await listKeywords(WS_A, PIPE)).length, 1);
  assert.equal((await listKeywords(WS_B, PIPE)).length, 1);
});

test("replacing one workspace's cohort leaves the other's alone", async () => {
  await replaceKeywordsForSource(WS_A, PIPE, "manual", rows("alpha only"));
  await replaceKeywordsForSource(WS_B, PIPE, "manual", rows("beta only"));

  await replaceKeywordsForSource(WS_A, PIPE, "manual", rows("alpha replaced"));

  assert.deepEqual(await textsFor(WS_A), ["alpha replaced"]);
  assert.deepEqual(await textsFor(WS_B), ["beta only"]);
});

// ── 2. incremental saving, which the timeout fix must not have changed ─────

test("each completed chunk is saved before the next runs", async () => {
  // The analysis loop has the same shape: one claim, one save, then the next
  // request. A later failure must not cost the earlier writes.
  await replaceKeywordsForSource(WS_A, PIPE, "manual", rows("batch one"));
  assert.equal((await listKeywords(WS_A, PIPE)).length, 1);

  await appendKeywordsForSource(WS_A, PIPE, "manual", rows("batch two"));
  assert.equal((await listKeywords(WS_A, PIPE)).length, 2);

  // A third chunk that collides entirely leaves both earlier chunks intact.
  await appendKeywordsForSource(WS_A, PIPE, "manual", rows("batch one", "batch two"));
  assert.deepEqual(await textsFor(WS_A), ["batch one", "batch two"]);
});
