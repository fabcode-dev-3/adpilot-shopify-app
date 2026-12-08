import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { Keyword } from "../models";
import { connectMongo } from "../mongo";
import {
  listKeywords,
  listLaunchableKeywords,
  keywordCounts,
  replaceKeywordsForSource,
  setKeywordInclusion,
  deleteKeywordsByIds,
  claimKeywordsForAnalysis,
  releaseStaleClaims,
  deleteAllKeywordsForPipeline,
} from "./campaign-build";
import { inclusionUpdateFor, launchableIds } from "../../keywords/selection";

// ─────────────────────────────────────────────────────────────────────────────
// THE MERCHANT'S DECISION, PERSISTED.
//
// The Keywords step's tick is not local state — it writes `enabled`, and
// `enabled` is what `launchableScope` reads at launch. So the property that
// actually matters is END TO END: tick a row, and the SAME row comes back from
// the launch query. A pure test of the reducer cannot show that; only a real
// round trip through the repository can.
//
// Runs against `mongodb-memory-server`, exactly as
// `repo/campaign-structure.test.ts` does and for the same reasons — see that
// file's header.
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
  await Keyword.syncIndexes();
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Keyword.deleteMany({});
});

/** Seed a pipeline with `texts` as an imported planner cohort. */
async function seed(workspaceId: string, texts: readonly string[]) {
  await replaceKeywordsForSource(
    workspaceId,
    PIPE,
    "planner",
    texts.map((text) => ({ text, matchType: "phrase" as const })),
  );
  return listKeywords(workspaceId, PIPE);
}

// ── the round trip that the step depends on ──────────────────────────────────

test("an imported keyword arrives NOT enabled, so nothing launches by accident", () => {
  // Pinned because the reference's flag defaulted true, which is how a forgotten
  // field made a row silently launchable.
  return (async () => {
    const rows = await seed(WS_A, ["running shoes", "trail runners"]);
    assert.equal(rows.length, 2);
    assert.ok(rows.every((row) => row.enabled === false));
    assert.deepEqual(await listLaunchableKeywords(WS_A, PIPE), []);
  })();
});

test("ticking a keyword makes it LAUNCHABLE, read back by the launch query", async () => {
  const rows = await seed(WS_A, ["running shoes", "trail runners"]);
  const target = rows[0];

  await setKeywordInclusion(WS_A, PIPE, [inclusionUpdateFor(String(target._id), true, null)]);

  const launchable = await listLaunchableKeywords(WS_A, PIPE);
  assert.deepEqual(launchable.map((row) => row.text), [target.text]);
  assert.equal(launchable[0].enabled, true);
  // The verdict stays NULL, because nothing has classified this row. See the
  // regression test below for why that matters.
  assert.equal(launchable[0].verdict ?? null, null);
});

test("unticking removes it from the launch set and records REVIEW, not EXCLUDE", async () => {
  const [target] = await seed(WS_A, ["running shoes"]);
  const id = String(target._id);

  await Keyword.updateOne({ _id: id }, { $set: { verdict: "include" } });
  await setKeywordInclusion(WS_A, PIPE, [inclusionUpdateFor(id, true, "include")]);
  await setKeywordInclusion(WS_A, PIPE, [inclusionUpdateFor(id, false, "include")]);

  assert.deepEqual(await listLaunchableKeywords(WS_A, PIPE), []);
  const [row] = await listKeywords(WS_A, PIPE);
  assert.equal(row.enabled, false);
  assert.equal(row.verdict, "review");
});

test("REGRESSION: select-all then unselect-all leaves a never-analyzed row ANALYZABLE", async () => {
  // FOUND IN THE BROWSER. Writing a verdict onto a never-analyzed row drops it
  // out of `unclassifiedScope` (which selects `verdict: null`) for good: the
  // next Analyze run reports "nothing left to classify" and every score column
  // stays an em dash forever. The reproduction was ordinary — tick select-all,
  // untick it, press Analyze.
  const rows = await seed(WS_A, ["a", "b", "c"]);
  const ids = rows.map((r) => String(r._id));

  await setKeywordInclusion(WS_A, PIPE, ids.map((id) => inclusionUpdateFor(id, true, null)));
  await setKeywordInclusion(WS_A, PIPE, ids.map((id) => inclusionUpdateFor(id, false, null)));

  const after = await listKeywords(WS_A, PIPE);
  assert.equal(after.filter((r) => (r.verdict ?? null) === null).length, 3);
  // And the count the analyzer drives off still sees all three.
  assert.equal((await keywordCounts(WS_A, PIPE)).unclassified, 3);
});

test("an ANALYZED row is still downgraded to review when unticked", async () => {
  const [target] = await seed(WS_A, ["scored term"]);
  const id = String(target._id);
  await Keyword.updateOne({ _id: id }, { $set: { verdict: "include", enabled: true } });

  await setKeywordInclusion(WS_A, PIPE, [inclusionUpdateFor(id, false, "include")]);
  const [row] = await listKeywords(WS_A, PIPE);
  assert.equal(row.verdict, "review");
  assert.equal(row.enabled, false);
});

test("a human decision CLEARS the classifier's exclude reason in the database", async () => {
  // Otherwise the table shows an included keyword beside a sentence explaining
  // why it was dropped, and the stale reason survives into the next read.
  const [target] = await seed(WS_A, ["free shoes"]);
  const id = String(target._id);
  await Keyword.updateOne(
    { _id: id },
    { $set: { verdict: "exclude", excludeReason: "Attracts non-buying traffic" } },
  );

  await setKeywordInclusion(WS_A, PIPE, [inclusionUpdateFor(id, true, "exclude")]);

  const [row] = await listKeywords(WS_A, PIPE);
  assert.equal(row.verdict, "include");
  assert.equal(row.excludeReason ?? null, null);
});

test("the SELECTED set and the LAUNCHABLE set are the same set", async () => {
  // The handoff this batch exists to make honest. `launchableIds` (pure, used by
  // the table) and `listLaunchableKeywords` (the query the launch uses) must
  // agree, or the merchant approves one set and Google receives another.
  const rows = await seed(WS_A, ["a", "b", "c", "d"]);
  const chosen = [String(rows[0]._id), String(rows[2]._id)];
  await setKeywordInclusion(
    WS_A,
    PIPE,
    chosen.map((id) => inclusionUpdateFor(id, true, null)),
  );

  const after = await listKeywords(WS_A, PIPE);
  const fromTable = launchableIds(
    after.map((row) => ({
      _id: String(row._id),
      text: row.text,
      enabled: row.enabled ?? false,
      verdict: row.verdict ?? null,
      excludeReason: row.excludeReason ?? null,
      isSeed: row.isSeed ?? false,
    })),
  ).sort();
  const fromLaunch = (await listLaunchableKeywords(WS_A, PIPE))
    .map((row) => String(row._id))
    .sort();

  assert.deepEqual(fromTable, fromLaunch);
  assert.deepEqual(fromTable, [...chosen].sort());
});

test("the selection SURVIVES a reload — the count is read back, not remembered", async () => {
  const rows = await seed(WS_A, ["a", "b", "c"]);
  await setKeywordInclusion(WS_A, PIPE, [
    inclusionUpdateFor(String(rows[0]._id), true, null),
    inclusionUpdateFor(String(rows[1]._id), true, null),
  ]);

  // A fresh read, as the server page does on load.
  const counts = await keywordCounts(WS_A, PIPE);
  const reloaded = await listKeywords(WS_A, PIPE);
  assert.equal(reloaded.filter((row) => row.enabled).length, 2);
  assert.equal(counts.total, 3);
});

// ── removal ──────────────────────────────────────────────────────────────────

test("removing named keywords removes those and only those", async () => {
  const rows = await seed(WS_A, ["a", "b", "c"]);
  const removed = await deleteKeywordsByIds(WS_A, PIPE, [String(rows[1]._id)]);
  assert.equal(removed, 1);
  assert.equal((await listKeywords(WS_A, PIPE)).length, 2);
});

test("removing nothing reports zero rather than succeeding vacuously", async () => {
  await seed(WS_A, ["a"]);
  assert.equal(await deleteKeywordsByIds(WS_A, PIPE, []), 0);
  assert.equal(await deleteKeywordsByIds(WS_A, PIPE, ["no-such-id"]), 0);
  assert.equal((await listKeywords(WS_A, PIPE)).length, 1);
});

// ── TENANT ISOLATION, with both tenants' rows present ────────────────────────

test("workspace B cannot SELECT workspace A's keyword", async () => {
  // Both workspaces, the SAME pipeline id — the shape that exposes a dropped
  // tenant clause. The id is inside the filter, so A's row matches nothing for B.
  const aRows = await seed(WS_A, ["shared term"]);
  await seed(WS_B, ["shared term"]);
  const aId = String(aRows[0]._id);

  const updated = await setKeywordInclusion(WS_B, PIPE, [inclusionUpdateFor(aId, true, null)]);
  assert.equal(updated, 0);
  assert.deepEqual(await listLaunchableKeywords(WS_A, PIPE), []);
});

test("workspace B cannot DELETE workspace A's keyword", async () => {
  const aRows = await seed(WS_A, ["shared term"]);
  await seed(WS_B, ["shared term"]);

  assert.equal(await deleteKeywordsByIds(WS_B, PIPE, [String(aRows[0]._id)]), 0);
  assert.equal((await listKeywords(WS_A, PIPE)).length, 1);
});

test("each workspace reads only its own keywords, under the same pipeline id", async () => {
  await seed(WS_A, ["a1", "a2"]);
  await seed(WS_B, ["b1"]);
  assert.deepEqual((await listKeywords(WS_A, PIPE)).map((r) => r.text).sort(), ["a1", "a2"]);
  assert.deepEqual((await listKeywords(WS_B, PIPE)).map((r) => r.text), ["b1"]);
});

// ── regression: the ingest paths this batch wired to a UI ────────────────────

test("REGRESSION: replacing one source leaves the other sources alone", async () => {
  // The manual and CSV buttons post to routes built on this. If a CSV upload
  // ever wiped the merchant's hand-typed list, this is the test that fails.
  await replaceKeywordsForSource(WS_A, PIPE, "manual", [
    { text: "typed by hand", matchType: "phrase" },
  ]);
  await replaceKeywordsForSource(WS_A, PIPE, "planner", [
    { text: "from the csv", matchType: "phrase" },
  ]);

  assert.deepEqual(
    (await listKeywords(WS_A, PIPE)).map((row) => row.text).sort(),
    ["from the csv", "typed by hand"],
  );

  // A second CSV upload replaces only the planner cohort.
  await replaceKeywordsForSource(WS_A, PIPE, "planner", [
    { text: "second csv", matchType: "phrase" },
  ]);
  assert.deepEqual(
    (await listKeywords(WS_A, PIPE)).map((row) => row.text).sort(),
    ["second csv", "typed by hand"],
  );
});

test("REGRESSION: re-importing a source does NOT resurrect a previous selection", async () => {
  // A replaced cohort is new rows with new ids and `enabled: false`. If an
  // import ever carried the old flags forward, a keyword the merchant had
  // removed from the launch set would come back enabled.
  const rows = await seed(WS_A, ["running shoes"]);
  await setKeywordInclusion(WS_A, PIPE, [inclusionUpdateFor(String(rows[0]._id), true, null)]);
  assert.equal((await listLaunchableKeywords(WS_A, PIPE)).length, 1);

  await replaceKeywordsForSource(WS_A, PIPE, "planner", [
    { text: "running shoes", matchType: "phrase" },
  ]);
  assert.equal((await listLaunchableKeywords(WS_A, PIPE)).length, 0);
});

test("REGRESSION: the pipeline-wide delete still removes everything for that pipeline only", async () => {
  await seed(WS_A, ["a", "b"]);
  await seed(WS_B, ["c"]);
  assert.equal(await deleteAllKeywordsForPipeline(WS_A, PIPE), 2);
  assert.equal((await listKeywords(WS_B, PIPE)).length, 1);
});

// ── a failed batch must leave its keywords ANALYZABLE ───────────────────────

test("REGRESSION: a refused batch returns its keywords to the unclassified pool", async () => {
  // FOUND LIVE. The analyze route used to write `verdict: "review"` to every
  // claimed row when the call failed — a rate limit, or the workspace's daily
  // cost ceiling — intending to "release the claim so the batch is retried".
  //
  // It did the opposite, twice:
  //   • `staleClaimScope` matches `verdict: "processing"`, so a row moved to
  //     `review` was no longer claimed and the release skipped it;
  //   • `unclassifiedScope` matches `verdict: null`, so it was no longer pending
  //     either — classified, by nothing, and invisible to every later run.
  //
  // Observed as six freshly imported keywords coming back `review` from a call
  // that was refused before it ever reached the model, while the response said
  // "nothing was changed".
  const rows = await seed(WS_A, ["a", "b", "c"]);
  assert.equal((await keywordCounts(WS_A, PIPE)).unclassified, 3);

  // Claim them, as the route does at the top of a batch. A claim marks the row
  // `processing` — which `keywordCounts` still reports as unclassified, because
  // to a merchant "being judged" and "not yet judged" are the same waiting.
  const claimed = await claimKeywordsForAnalysis(WS_A, PIPE, 3);
  assert.equal(claimed.length, 3);
  for (const row of await listKeywords(WS_A, PIPE)) {
    assert.equal(row.verdict, "processing");
  }

  // The failure path: release with no staleness window and NO verdict written.
  const released = await releaseStaleClaims(WS_A, PIPE, 0);
  assert.equal(released, 3);

  // Every row is analyzable again, and none carries a verdict nothing produced.
  assert.equal((await keywordCounts(WS_A, PIPE)).unclassified, 3);
  for (const row of await listKeywords(WS_A, PIPE)) {
    assert.equal(row.verdict ?? null, null, `${row.text} kept a verdict from a failed batch`);
  }
  assert.equal(rows.length, 3);
});
