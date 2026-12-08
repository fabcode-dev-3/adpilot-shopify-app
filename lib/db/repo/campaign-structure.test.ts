import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { NegativeKeyword, PipelineAdGroup, AdAsset } from "../models";
import { connectMongo } from "../mongo";
import {
  listAdGroupPlan,
  replaceAdGroupPlan,
  updateAdGroupPlan,
  deleteAdGroupPlanForPipeline,
  deleteAdGroupPlanForWorkspace,
  listNegatives,
  addNegatives,
  removeNegative,
  deleteNegativesForPipeline,
  deleteNegativesForWorkspace,
  listAdAssets,
  listApprovedAdAssets,
  replaceGeneratedAssets,
  updateAdAsset,
  deleteAdAsset,
  deleteAdAssetsForPipeline,
  deleteAdAssetsForWorkspace,
} from "./campaign-structure";

// ─────────────────────────────────────────────────────────────────────────────
// THE PERSISTENCE PATH FOR THE THREE PLAN COLLECTIONS.
//
// Every other test in this project is pure. This one is not, and the reason is
// that the properties it exists to prove CANNOT be proved by a pure test:
//
//   • a unique index only refuses a duplicate if it was actually BUILT, and
//     `lib/db/mongo.ts` sets `autoIndex: false` on purpose — so "the schema
//     declares a unique index" and "a duplicate is refused" are two different
//     claims and only the second one matters;
//   • `insertMany({ ordered: false })` reporting a PARTIAL success on the
//     thrown error (`err.insertedDocs`) is driver behaviour, not ours, and
//     `addNegatives` is built entirely on it;
//   • `$unset` clearing a field versus `$set: null` storing one is a real
//     round-trip difference that a mocked model cannot show;
//   • workspace isolation is a claim about what a QUERY returns when another
//     tenant's rows are physically present in the same collection. With no
//     second tenant's rows in the database there is nothing to be isolated
//     from, and the test proves nothing.
//
// ── WHAT THIS RUNS AGAINST ──
//
// `mongodb-memory-server` — a real `mongod`, started on a random port, torn down
// at the end of the file. NOT the project's Atlas cluster, and it could not
// reach it: the URI is built here and handed to the same `connectMongo()` every
// repository uses, guard included. The in-memory database is deliberately NAMED
// `adpilot_shopify`, because the db-name guard refuses anything else and routing
// this test around the guard would test a connection path nothing in production
// uses.
// ─────────────────────────────────────────────────────────────────────────────

let mongod: MongoMemoryServer;

const WS_A = "ws-alpha";
const WS_B = "ws-beta";
const PIPE_1 = "pipeline-one";
const PIPE_2 = "pipeline-two";

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";

  await connectMongo();

  // The application NEVER does this implicitly — `autoIndex` is false and
  // `scripts/sync-indexes.ts` is the only thing that creates an index. Calling
  // the same `syncIndexes()` that script calls is what makes the unique-constraint
  // assertions below a test of the deployed configuration rather than of a
  // convenience the test set up for itself.
  await PipelineAdGroup.syncIndexes();
  await NegativeKeyword.syncIndexes();
  await AdAsset.syncIndexes();
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([
    PipelineAdGroup.deleteMany({}),
    NegativeKeyword.deleteMany({}),
    AdAsset.deleteMany({}),
  ]);
});

/** The index whose key pattern is exactly `key`, or undefined. */
async function indexFor(
  model: { collection: { indexes(): Promise<Record<string, unknown>[]> } },
  key: Record<string, number>,
) {
  const indexes = await model.collection.indexes();
  return indexes.find(
    (i) => JSON.stringify(i.key) === JSON.stringify(key),
  ) as { name: string; unique?: boolean } | undefined;
}

// ── indexes ──────────────────────────────────────────────────────────────────

test("the declared indexes are actually BUILT, and the two uniques are unique", async () => {
  // The claim is not "the schema has an index" — it is "the database refuses a
  // duplicate", and that is only true once `syncIndexes()` has run. `autoIndex`
  // is false, so on a database where `npm run db:sync-indexes` was never run,
  // every unique-constraint test below would silently pass its inserts.
  assert.ok(await indexFor(PipelineAdGroup, { workspaceId: 1, pipelineId: 1, position: 1 }));
  const adGroupName = await indexFor(PipelineAdGroup, {
    workspaceId: 1,
    pipelineId: 1,
    name: 1,
  });
  assert.equal(adGroupName?.unique, true);

  assert.ok(await indexFor(NegativeKeyword, { workspaceId: 1, pipelineId: 1, createdAt: -1 }));
  const negativeUnique = await indexFor(NegativeKeyword, {
    workspaceId: 1,
    pipelineId: 1,
    level: 1,
    adGroupId: 1,
    text: 1,
    matchType: 1,
  });
  assert.equal(negativeUnique?.unique, true);

  assert.ok(await indexFor(AdAsset, { workspaceId: 1, pipelineId: 1, kind: 1, position: 1 }));
});

test("ad_assets has NO unique index, and that is the documented choice", async () => {
  // Two sitelinks may legitimately share a link text if they point at different
  // pages, so a unique index here would refuse a valid plan. Asserted rather
  // than assumed, because "we forgot one" and "we decided against one" look
  // identical in a schema file.
  const indexes = await AdAsset.collection.indexes();
  assert.equal(
    indexes.filter((i) => i.unique === true).length,
    0,
  );
});

test("every COMPOUND index leads with workspaceId", async () => {
  // The tenant clause is in the FILTER on every query in the repository, but an
  // index that does not lead with `workspaceId` invites a later query that
  // leads with something else — the index makes the unscoped read fast, and
  // fast is what stops anyone noticing it.
  for (const model of [PipelineAdGroup, NegativeKeyword, AdAsset]) {
    for (const index of await model.collection.indexes()) {
      const keys = Object.keys(index.key);
      if (index.name === "_id_" || keys.length === 1) continue;
      assert.equal(
        keys[0],
        "workspaceId",
        `${model.collection.collectionName} index ${index.name} does not lead with workspaceId`,
      );
    }
  }
});

test("the single-field pipelineId index exists, is UNTENANTED, and is used by nothing", async () => {
  // PINNED AS A KNOWN GAP, NOT AS A DESIGN.
  //
  // `pipelineId: { index: true }` on the schema builds a standalone
  // `pipelineId_1` index that does NOT lead with `workspaceId`. No repository
  // function in this project queries by `pipelineId` alone — every filter is
  // `{ workspaceId, pipelineId }`, which the compound indexes already serve —
  // so this index is dead weight that happens to make exactly one kind of query
  // fast: an untenanted cross-workspace read. It does not create one, and the
  // isolation tests below prove none exists today. It lowers the cost of
  // writing one later, which is the opposite of what an index should do here.
  //
  // NOT FIXED IN THIS BATCH, deliberately. The same `index: true` appears on
  // six models — `Keyword`, `AdCopy` and `Campaign` as well as these three —
  // so removing it is a project-wide schema decision, and `syncIndexes()` would
  // DROP the index on the live database when it is made. That belongs in its
  // own batch with its own approval, not as a side effect of this one. Asserted
  // here so it is a recorded fact rather than an oversight, and so the day it
  // is removed this test fails and points at the decision.
  for (const model of [PipelineAdGroup, NegativeKeyword, AdAsset]) {
    const index = await indexFor(model, { pipelineId: 1 });
    assert.ok(index, `${model.collection.collectionName} lost its pipelineId_1 index`);
  }
});

// ── PipelineAdGroup: write and read back ─────────────────────────────────────

test("a planned ad group is written and read back with every field intact", async () => {
  await replaceAdGroupPlan(WS_A, PIPE_1, [
    {
      name: "Running Shoes",
      finalUrl: "https://example.com/running",
      budgetShareMicros: 4_000_000,
      cpcBidMicros: 1_500_000,
      listingDimension: "product_type",
      listingValue: "Shoes > Running",
    },
  ]);

  const [row] = await listAdGroupPlan(WS_A, PIPE_1);
  assert.equal(row.workspaceId, WS_A);
  assert.equal(row.pipelineId, PIPE_1);
  assert.equal(row.name, "Running Shoes");
  assert.equal(row.position, 0);
  assert.equal(row.finalUrl, "https://example.com/running");
  assert.equal(row.budgetShareMicros, 4_000_000);
  assert.equal(row.cpcBidMicros, 1_500_000);
  assert.equal(row.listingDimension, "product_type");
  assert.equal(row.listingValue, "Shoes > Running");
  // The id is ours, generated by the schema default — not a Mongo ObjectId.
  assert.equal(typeof row._id, "string");
  assert.match(String(row._id), /^[0-9a-f-]{36}$/);
});

test("the plan is returned in POSITION order, not insertion order", async () => {
  await replaceAdGroupPlan(WS_A, PIPE_1, [
    { name: "Third", position: 2 },
    { name: "First", position: 0 },
    { name: "Second", position: 1 },
  ]);
  assert.deepEqual(
    (await listAdGroupPlan(WS_A, PIPE_1)).map((g) => g.name),
    ["First", "Second", "Third"],
  );
});

test("replacing the plan removes the previous one WHOLE", async () => {
  await replaceAdGroupPlan(WS_A, PIPE_1, [{ name: "Old A" }, { name: "Old B" }]);
  await replaceAdGroupPlan(WS_A, PIPE_1, [{ name: "New A" }]);
  assert.deepEqual(
    (await listAdGroupPlan(WS_A, PIPE_1)).map((g) => g.name),
    ["New A"],
  );
});

test("replacing with an empty plan clears it and returns nothing", async () => {
  await replaceAdGroupPlan(WS_A, PIPE_1, [{ name: "Only" }]);
  assert.deepEqual(await replaceAdGroupPlan(WS_A, PIPE_1, []), []);
  assert.deepEqual(await listAdGroupPlan(WS_A, PIPE_1), []);
});

test("a rename survives the round trip, and null CLEARS an optional number", async () => {
  const [group] = await replaceAdGroupPlan(WS_A, PIPE_1, [
    { name: "Before", budgetShareMicros: 2_000_000 },
  ]);

  const renamed = await updateAdGroupPlan(WS_A, PIPE_1, String(group._id), {
    name: "After",
    budgetShareMicros: null,
  });
  assert.equal(renamed?.name, "After");
  // `$unset`, not `$set: null` — the field is gone, not present-and-null.
  const raw = await PipelineAdGroup.collection.findOne({ _id: group._id as never });
  assert.equal("budgetShareMicros" in (raw ?? {}), false);
});

test("finalUrl null is STORED as null rather than unset, because it is a choice", async () => {
  // Null means "fall back to the campaign's own landing page". Unsetting it
  // would make "the merchant chose the fallback" and "the merchant never said"
  // the same state.
  const [group] = await replaceAdGroupPlan(WS_A, PIPE_1, [
    { name: "G", finalUrl: "https://example.com/a" },
  ]);
  await updateAdGroupPlan(WS_A, PIPE_1, String(group._id), { finalUrl: null });
  const raw = await PipelineAdGroup.collection.findOne({ _id: group._id as never });
  assert.equal("finalUrl" in (raw ?? {}), true);
  assert.equal(raw?.finalUrl, null);
});

// ── PipelineAdGroup: the unique constraint ───────────────────────────────────

test("a DUPLICATE ad group name in one pipeline is refused by the DATABASE", async () => {
  // Google rejects a duplicate ad-group name within a campaign, and the
  // reference hit exactly that on a launch retry. Refusing it here means the
  // merchant sees it at planning time instead of as a rejected mutate batch.
  await replaceAdGroupPlan(WS_A, PIPE_1, [{ name: "Shoes" }]);
  await assert.rejects(
    () => PipelineAdGroup.create({ workspaceId: WS_A, pipelineId: PIPE_1, name: "Shoes" }),
    (err: { code?: number }) => err.code === 11000,
  );
});

test("the same ad group name is legal in a different pipeline AND a different workspace", async () => {
  // The unique key is scoped by both, so two businesses each having a "Shoes"
  // ad group — the overwhelmingly common case — is not a collision.
  await replaceAdGroupPlan(WS_A, PIPE_1, [{ name: "Shoes" }]);
  await replaceAdGroupPlan(WS_A, PIPE_2, [{ name: "Shoes" }]);
  await replaceAdGroupPlan(WS_B, PIPE_1, [{ name: "Shoes" }]);
  assert.equal(await PipelineAdGroup.countDocuments({ name: "Shoes" }), 3);
});

test("a plan containing its OWN duplicate name fails LOUDLY rather than silently dropping one", async () => {
  // A planner that proposes two groups with the same name is a bug upstream.
  // The important property is that it raises rather than quietly persisting
  // one of the two and reporting a complete plan.
  await assert.rejects(() =>
    replaceAdGroupPlan(WS_A, PIPE_1, [{ name: "Dup" }, { name: "Dup" }]),
  );
});

// ── NegativeKeyword: write, read back, append semantics ──────────────────────

test("a negative keyword is written and read back with every field intact", async () => {
  const result = await addNegatives(WS_A, PIPE_1, [
    {
      text: "free",
      matchType: "broad",
      level: "campaign",
      source: "generated",
      reason: "Attracts non-buying traffic",
    },
  ]);
  assert.deepEqual(result, { added: 1, skipped: 0 });

  const [row] = await listNegatives(WS_A, PIPE_1);
  assert.equal(row.workspaceId, WS_A);
  assert.equal(row.text, "free");
  assert.equal(row.matchType, "broad");
  assert.equal(row.level, "campaign");
  assert.equal(row.source, "generated");
  assert.equal(row.reason, "Attracts non-buying traffic");
  assert.equal(row.adGroupId, null);
});

test("negatives APPEND rather than replace, because they are standing decisions", async () => {
  await addNegatives(WS_A, PIPE_1, [
    { text: "free", matchType: "broad", level: "campaign", source: "manual" },
  ]);
  await addNegatives(WS_A, PIPE_1, [
    { text: "cheap", matchType: "broad", level: "campaign", source: "generated" },
  ]);
  assert.equal((await listNegatives(WS_A, PIPE_1)).length, 2);
});

test("a campaign-level negative is FORCED to a null adGroupId even if one is passed", async () => {
  await addNegatives(WS_A, PIPE_1, [
    {
      text: "free",
      matchType: "broad",
      level: "campaign",
      adGroupId: "should-be-ignored",
      source: "manual",
    },
  ]);
  assert.equal((await listNegatives(WS_A, PIPE_1))[0].adGroupId, null);
});

test("the SAME text at campaign level and ad-group level are two legal criteria", async () => {
  // Both are real, both are sendable, and they attach at different Google
  // resources — so `level` and `adGroupId` are part of the unique key.
  const result = await addNegatives(WS_A, PIPE_1, [
    { text: "free", matchType: "broad", level: "campaign", source: "manual" },
    {
      text: "free",
      matchType: "broad",
      level: "ad_group",
      adGroupId: "ag-1",
      source: "manual",
    },
  ]);
  assert.deepEqual(result, { added: 2, skipped: 0 });
});

test("the same text at two DIFFERENT match types are two legal criteria", async () => {
  const result = await addNegatives(WS_A, PIPE_1, [
    { text: "free", matchType: "broad", level: "campaign", source: "manual" },
    { text: "free", matchType: "exact", level: "campaign", source: "manual" },
  ]);
  assert.deepEqual(result, { added: 2, skipped: 0 });
});

// ── NegativeKeyword: the partial-success path that the whole design rests on ─

test("a duplicate negative is SKIPPED and the rest still land, with an honest count", async () => {
  // This is the assertion the pure tests could not make. `insertMany` with
  // `ordered: false` THROWS on the duplicate even though it inserted everything
  // else, and the count of what landed is on the error as `insertedDocs`. If
  // that driver detail ever changes, a merchant who added twelve negatives is
  // told none were added when eleven were — so it is pinned here.
  await addNegatives(WS_A, PIPE_1, [
    { text: "free", matchType: "broad", level: "campaign", source: "manual" },
  ]);

  const result = await addNegatives(WS_A, PIPE_1, [
    { text: "free", matchType: "broad", level: "campaign", source: "manual" },
    { text: "cheap", matchType: "broad", level: "campaign", source: "manual" },
    { text: "discount", matchType: "broad", level: "campaign", source: "manual" },
  ]);
  assert.deepEqual(result, { added: 2, skipped: 1 });
  assert.deepEqual(
    (await listNegatives(WS_A, PIPE_1)).map((n) => n.text).sort(),
    ["cheap", "discount", "free"],
  );
});

test("a batch that is ENTIRELY duplicates reports zero added and does not throw", async () => {
  await addNegatives(WS_A, PIPE_1, [
    { text: "free", matchType: "broad", level: "campaign", source: "manual" },
  ]);
  assert.deepEqual(
    await addNegatives(WS_A, PIPE_1, [
      { text: "free", matchType: "broad", level: "campaign", source: "manual" },
    ]),
    { added: 0, skipped: 1 },
  );
  assert.equal((await listNegatives(WS_A, PIPE_1)).length, 1);
});

test("an empty batch is a no-op that never reaches the database", async () => {
  assert.deepEqual(await addNegatives(WS_A, PIPE_1, []), { added: 0, skipped: 0 });
});

test("removing one negative removes exactly that one", async () => {
  await addNegatives(WS_A, PIPE_1, [
    { text: "free", matchType: "broad", level: "campaign", source: "manual" },
    { text: "cheap", matchType: "broad", level: "campaign", source: "manual" },
  ]);
  const [first] = await listNegatives(WS_A, PIPE_1);
  assert.equal(await removeNegative(WS_A, PIPE_1, String(first._id)), true);
  assert.equal((await listNegatives(WS_A, PIPE_1)).length, 1);
  // A second removal reports false rather than pretending it removed something.
  assert.equal(await removeNegative(WS_A, PIPE_1, String(first._id)), false);
});

// ── AdAsset: write, read back, and the regeneration rules ────────────────────

test("an ad asset is written and read back, and is NOT approved because it exists", async () => {
  const count = await replaceGeneratedAssets(WS_A, PIPE_1, "sitelink", [
    {
      kind: "sitelink",
      linkText: "Size Guide",
      description1: "Find your fit",
      description2: "Free returns",
      finalUrl: "https://example.com/size-guide",
    },
  ]);
  assert.equal(count, 1);

  const [row] = await listAdAssets(WS_A, PIPE_1);
  assert.equal(row.kind, "sitelink");
  assert.equal(row.linkText, "Size Guide");
  assert.equal(row.description1, "Find your fit");
  assert.equal(row.description2, "Free returns");
  assert.equal(row.finalUrl, "https://example.com/size-guide");
  assert.equal(row.approved, false);
  assert.equal(row.edited, false);
  assert.equal(row.position, 0);
});

test("a structured snippet round-trips its value ARRAY, not a flattened string", async () => {
  await replaceGeneratedAssets(WS_A, PIPE_1, "structured_snippet", [
    { kind: "structured_snippet", snippetHeader: "Brands", snippetValues: ["Nike", "Adidas"] },
  ]);
  const [row] = await listAdAssets(WS_A, PIPE_1);
  assert.deepEqual([...(row.snippetValues ?? [])], ["Nike", "Adidas"]);
});

test("regeneration keeps EDITED and APPROVED assets, and replaces only generated ones", async () => {
  await replaceGeneratedAssets(WS_A, PIPE_1, "callout", [
    { kind: "callout", calloutText: "Generated one" },
    { kind: "callout", calloutText: "To be edited" },
    { kind: "callout", calloutText: "To be approved" },
  ]);
  const rows = await listAdAssets(WS_A, PIPE_1);
  const edited = rows.find((r) => r.calloutText === "To be edited")!;
  const approved = rows.find((r) => r.calloutText === "To be approved")!;

  await updateAdAsset(WS_A, PIPE_1, String(edited._id), { calloutText: "Human wrote this" });
  await updateAdAsset(WS_A, PIPE_1, String(approved._id), { approved: true });

  await replaceGeneratedAssets(WS_A, PIPE_1, "callout", [
    { kind: "callout", calloutText: "Fresh" },
  ]);

  const after = (await listAdAssets(WS_A, PIPE_1)).map((r) => r.calloutText).sort();
  assert.deepEqual(after, ["Fresh", "Human wrote this", "To be approved"]);
});

test("regenerating one KIND does not touch another kind", async () => {
  await replaceGeneratedAssets(WS_A, PIPE_1, "callout", [
    { kind: "callout", calloutText: "Keep me" },
  ]);
  await replaceGeneratedAssets(WS_A, PIPE_1, "sitelink", [
    { kind: "sitelink", linkText: "New" },
  ]);
  assert.equal((await listAdAssets(WS_A, PIPE_1)).length, 2);
});

test("a content change marks the asset EDITED; approving it does not", async () => {
  // Approval is a decision about the text, not a change to it. Marking an
  // approved-but-generated asset as edited would freeze it against the next
  // regeneration for no reason the merchant asked for.
  await replaceGeneratedAssets(WS_A, PIPE_1, "callout", [
    { kind: "callout", calloutText: "A" },
    { kind: "callout", calloutText: "B" },
  ]);
  const rows = await listAdAssets(WS_A, PIPE_1);
  const a = rows.find((r) => r.calloutText === "A")!;
  const b = rows.find((r) => r.calloutText === "B")!;

  assert.equal((await updateAdAsset(WS_A, PIPE_1, String(a._id), { calloutText: "A2" }))?.edited, true);
  assert.equal((await updateAdAsset(WS_A, PIPE_1, String(b._id), { approved: true }))?.edited, false);
});

test("only APPROVED assets are visible to the launch builder", async () => {
  await replaceGeneratedAssets(WS_A, PIPE_1, "callout", [
    { kind: "callout", calloutText: "No" },
    { kind: "callout", calloutText: "Yes" },
  ]);
  const yes = (await listAdAssets(WS_A, PIPE_1)).find((r) => r.calloutText === "Yes")!;
  await updateAdAsset(WS_A, PIPE_1, String(yes._id), { approved: true });

  assert.deepEqual(
    (await listApprovedAdAssets(WS_A, PIPE_1)).map((r) => r.calloutText),
    ["Yes"],
  );
});

test("deleting one asset removes exactly that one, and a repeat reports false", async () => {
  await replaceGeneratedAssets(WS_A, PIPE_1, "callout", [{ kind: "callout", calloutText: "X" }]);
  const [row] = await listAdAssets(WS_A, PIPE_1);
  assert.equal(await deleteAdAsset(WS_A, PIPE_1, String(row._id)), true);
  assert.equal(await deleteAdAsset(WS_A, PIPE_1, String(row._id)), false);
});

// ── TENANT ISOLATION, with both tenants' rows physically present ─────────────

/** Identical plans, negatives and assets for both workspaces, same pipeline id. */
async function seedBothWorkspaces() {
  for (const ws of [WS_A, WS_B]) {
    await replaceAdGroupPlan(ws, PIPE_1, [{ name: "Shoes" }]);
    await addNegatives(ws, PIPE_1, [
      { text: "free", matchType: "broad", level: "campaign", source: "manual" },
    ]);
    await replaceGeneratedAssets(ws, PIPE_1, "callout", [
      { kind: "callout", calloutText: "Free Shipping" },
    ]);
  }
}

test("a workspace READS only its own rows, with the other tenant's present", async () => {
  // The pipeline id is deliberately THE SAME for both. If the tenant clause
  // were ever dropped from a filter, this is the shape that exposes it — a
  // pipeline-only query would return both rows and the test fails.
  await seedBothWorkspaces();

  for (const ws of [WS_A, WS_B]) {
    const groups = await listAdGroupPlan(ws, PIPE_1);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].workspaceId, ws);

    const negatives = await listNegatives(ws, PIPE_1);
    assert.equal(negatives.length, 1);
    assert.equal(negatives[0].workspaceId, ws);

    const assets = await listAdAssets(ws, PIPE_1);
    assert.equal(assets.length, 1);
    assert.equal(assets[0].workspaceId, ws);
  }
});

test("workspace B cannot UPDATE workspace A's ad group or asset", async () => {
  await seedBothWorkspaces();
  const [groupA] = await listAdGroupPlan(WS_A, PIPE_1);
  const [assetA] = await listAdAssets(WS_A, PIPE_1);

  // Null, not a thrown error, and that is the right shape: to workspace B the
  // row does not exist, and an error distinguishable from "no such id" would
  // confirm that some other tenant holds it.
  assert.equal(
    await updateAdGroupPlan(WS_B, PIPE_1, String(groupA._id), { name: "Hijacked" }),
    null,
  );
  assert.equal(
    await updateAdAsset(WS_B, PIPE_1, String(assetA._id), { calloutText: "Hijacked" }),
    null,
  );

  // And A's rows are untouched.
  assert.equal((await listAdGroupPlan(WS_A, PIPE_1))[0].name, "Shoes");
  assert.equal((await listAdAssets(WS_A, PIPE_1))[0].calloutText, "Free Shipping");
});

test("workspace B cannot DELETE workspace A's negative or asset", async () => {
  await seedBothWorkspaces();
  const [negativeA] = await listNegatives(WS_A, PIPE_1);
  const [assetA] = await listAdAssets(WS_A, PIPE_1);

  assert.equal(await removeNegative(WS_B, PIPE_1, String(negativeA._id)), false);
  assert.equal(await deleteAdAsset(WS_B, PIPE_1, String(assetA._id)), false);
  assert.equal((await listNegatives(WS_A, PIPE_1)).length, 1);
  assert.equal((await listAdAssets(WS_A, PIPE_1)).length, 1);
});

test("workspace B REPLACING its plan does not delete workspace A's", async () => {
  // `replaceAdGroupPlan` opens with a `deleteMany`. An unscoped one would wipe
  // every tenant's plan for a pipeline id that collided.
  await seedBothWorkspaces();
  await replaceAdGroupPlan(WS_B, PIPE_1, [{ name: "B only" }]);

  assert.deepEqual((await listAdGroupPlan(WS_A, PIPE_1)).map((g) => g.name), ["Shoes"]);
  assert.deepEqual((await listAdGroupPlan(WS_B, PIPE_1)).map((g) => g.name), ["B only"]);
});

test("workspace B REGENERATING assets does not delete workspace A's", async () => {
  await seedBothWorkspaces();
  await replaceGeneratedAssets(WS_B, PIPE_1, "callout", [
    { kind: "callout", calloutText: "B only" },
  ]);
  assert.deepEqual(
    (await listAdAssets(WS_A, PIPE_1)).map((r) => r.calloutText),
    ["Free Shipping"],
  );
});

test("the per-PIPELINE deletes are scoped to the workspace too", async () => {
  await seedBothWorkspaces();
  assert.equal(await deleteAdGroupPlanForPipeline(WS_B, PIPE_1), 1);
  assert.equal(await deleteNegativesForPipeline(WS_B, PIPE_1), 1);
  assert.equal(await deleteAdAssetsForPipeline(WS_B, PIPE_1), 1);

  assert.equal((await listAdGroupPlan(WS_A, PIPE_1)).length, 1);
  assert.equal((await listNegatives(WS_A, PIPE_1)).length, 1);
  assert.equal((await listAdAssets(WS_A, PIPE_1)).length, 1);
});

test("the cascade's per-WORKSPACE deletes remove one tenant and only one", async () => {
  // These three are what `lib/db/cascade.ts` calls on workspace deletion. A
  // missing tenant clause here deletes every workspace's plan in the system.
  await seedBothWorkspaces();
  await replaceAdGroupPlan(WS_B, PIPE_2, [{ name: "Second pipeline" }]);

  assert.equal(await deleteAdGroupPlanForWorkspace(WS_B), 2);
  assert.equal(await deleteNegativesForWorkspace(WS_B), 1);
  assert.equal(await deleteAdAssetsForWorkspace(WS_B), 1);

  assert.equal(await PipelineAdGroup.countDocuments({ workspaceId: WS_A }), 1);
  assert.equal(await NegativeKeyword.countDocuments({ workspaceId: WS_A }), 1);
  assert.equal(await AdAsset.countDocuments({ workspaceId: WS_A }), 1);
  assert.equal(await PipelineAdGroup.countDocuments({ workspaceId: WS_B }), 0);
});

// ── persistence failures ─────────────────────────────────────────────────────

test("an update against an id that does not exist returns null, not a throw", async () => {
  assert.equal(
    await updateAdGroupPlan(WS_A, PIPE_1, "11111111-1111-1111-1111-111111111111", {
      name: "X",
    }),
    null,
  );
  assert.equal(
    await updateAdAsset(WS_A, PIPE_1, "11111111-1111-1111-1111-111111111111", {
      calloutText: "X",
    }),
    null,
  );
});

test("a delete of nothing reports zero rather than succeeding vacuously", async () => {
  assert.equal(await deleteAdGroupPlanForPipeline(WS_A, "no-such-pipeline"), 0);
  assert.equal(await deleteNegativesForPipeline(WS_A, "no-such-pipeline"), 0);
  assert.equal(await deleteAdAssetsForPipeline(WS_A, "no-such-pipeline"), 0);
});

test("a schema enum violation is REFUSED at write time", async () => {
  // `source`, `matchType`, `level`, `kind` and `listingDimension` are closed
  // lists. A value outside one is a bug that would otherwise travel all the way
  // to a Google mutate before anything objected.
  await assert.rejects(() =>
    NegativeKeyword.create({
      workspaceId: WS_A,
      pipelineId: PIPE_1,
      text: "x",
      matchType: "not-a-match-type",
      level: "campaign",
      source: "manual",
    }),
  );
  await assert.rejects(() =>
    AdAsset.create({ workspaceId: WS_A, pipelineId: PIPE_1, kind: "banner" }),
  );
});

test("a row with no workspaceId is REFUSED, so an untenanted row cannot exist", async () => {
  // The isolation tests above prove the queries are scoped. This one proves
  // there can be no row they would fail to scope: a document with no owner
  // cannot be written in the first place.
  for (const create of [
    () => PipelineAdGroup.create({ pipelineId: PIPE_1, name: "X" }),
    () =>
      NegativeKeyword.create({
        pipelineId: PIPE_1,
        text: "x",
        matchType: "broad",
        level: "campaign",
        source: "manual",
      }),
    () => AdAsset.create({ pipelineId: PIPE_1, kind: "callout" }),
  ]) {
    await assert.rejects(create);
  }
});
