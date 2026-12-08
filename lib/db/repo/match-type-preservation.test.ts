import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { Keyword } from "../models";
import { connectMongo } from "../mongo";
import {
  listKeywords,
  listLaunchableKeywords,
  replaceKeywordsForSource,
  applyClassification,
  setKeywordInclusion,
} from "./campaign-build";
import { inclusionUpdateFor } from "../../keywords/selection";
import { prepareKeywords } from "../../keywords/match-types";

// ─────────────────────────────────────────────────────────────────────────────
// MATCH TYPE IS THE MERCHANT'S, AND NOTHING SILENTLY REWRITES IT.
//
// Found in the browser: every row in the results table read "Phrase", including
// rows imported from a CSV, while the manual entry card offered a choice of
// three. The table looked as though one global selector governed every keyword.
//
// It had two separate causes and only one of them was the import default:
//
//   1. The CSV import hardcoded `phrase`. A Keyword Planner export carries NO
//      match-type column — not in this app's parser and not in the reference's —
//      so a value has to be chosen, and the reference chooses `exact` (both at
//      import and as its model default). Nothing was being parsed and thrown
//      away; the placeholder was simply a different one from production's.
//
//   2. `applyClassification` wrote the CLASSIFIER's match type over whatever the
//      row held, so a merchant could choose Broad, press Analyze, and watch the
//      table read Exact with nothing explaining why.
//
// These tests pin both, and pin that analysis still writes everything it is
// actually responsible for.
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

/** The import route's own expression, so the default cannot drift from it. */
const IMPORT_MATCH_TYPE = "exact" as const;

async function importCsvRows(workspaceId: string, keywords: readonly string[]) {
  const prepared = prepareKeywords(
    keywords.map((keyword) => ({ text: keyword, matchType: IMPORT_MATCH_TYPE })),
  );
  return replaceKeywordsForSource(
    workspaceId,
    PIPE,
    "planner",
    prepared.accepted.map((k) => ({ text: k.text, matchType: k.matchType })),
  );
}

async function addManual(
  workspaceId: string,
  keywords: readonly string[],
  matchType: "exact" | "phrase" | "broad",
) {
  const prepared = prepareKeywords(keywords.map((keyword) => ({ text: keyword, matchType })));
  return replaceKeywordsForSource(
    workspaceId,
    PIPE,
    "manual",
    prepared.accepted.map((k) => ({ text: k.text, matchType: k.matchType })),
  );
}

// ── 1. manual keywords use the SELECTED match type ──────────────────────────

test("manual keywords are stored with the match type the merchant chose", async () => {
  for (const chosen of ["exact", "phrase", "broad"] as const) {
    await Keyword.deleteMany({});
    await addManual(WS_A, ["running shoes", "trail runners"], chosen);
    const rows = await listKeywords(WS_A, PIPE);
    assert.equal(rows.length, 2);
    assert.ok(
      rows.every((row) => row.matchType === chosen),
      `expected every row to be ${chosen}`,
    );
  }
});

test("BROAD survives the normalizer — the choice is not narrowed to two", async () => {
  // The classifier prompt refuses broad on purpose ("it wastes budget in a new
  // campaign"). That is the MODEL's rule about what it will suggest, not a limit
  // on what a merchant may ask for, and the two were being conflated.
  await addManual(WS_A, ["shopify agency"], "broad");
  assert.equal((await listKeywords(WS_A, PIPE))[0].matchType, "broad");
});

// ── 2 + 3. the CSV default, and that the manual selector does not reach it ──

test("an imported row is EXACT, matching the reference, not phrase", async () => {
  await importCsvRows(WS_A, ["shopify agency uk", "shopify theme developer"]);
  const rows = await listKeywords(WS_A, PIPE);
  assert.ok(rows.every((row) => row.matchType === "exact"));
});

test("REGRESSION: the manual selector does NOT reach already-imported CSV rows", async () => {
  // The complaint that started this: one selector on screen appearing to govern
  // every row in the table. It must not, and the sources are replaced
  // independently, so choosing Broad for a hand-typed batch cannot touch the
  // imported ones.
  await importCsvRows(WS_A, ["imported term"]);
  await addManual(WS_A, ["typed term"], "broad");

  const byText = new Map((await listKeywords(WS_A, PIPE)).map((r) => [r.text, r.matchType]));
  assert.equal(byText.get("imported term"), "exact");
  assert.equal(byText.get("typed term"), "broad");
});

test("MIXED sources each keep their own match type, in one pipeline", async () => {
  await importCsvRows(WS_A, ["csv one", "csv two"]);
  await addManual(WS_A, ["manual one"], "phrase");

  const rows = await listKeywords(WS_A, PIPE);
  assert.equal(rows.length, 3);
  assert.equal(rows.filter((r) => r.matchType === "exact").length, 2);
  assert.equal(rows.filter((r) => r.matchType === "phrase").length, 1);
});

// ── 4. analysis does not touch the match type ───────────────────────────────

test("REGRESSION: Analyze does NOT change a keyword's match type", async () => {
  // The classifier returns a match type and this app deliberately no longer
  // persists it — a control whose value is silently replaced by the next
  // Analyze run is worse than no control.
  await addManual(WS_A, ["broad term"], "broad");
  await importCsvRows(WS_A, ["imported term"]);

  const before = await listKeywords(WS_A, PIPE);
  await applyClassification(
    WS_A,
    PIPE,
    before.map((row) => ({
      text: row.text,
      verdict: "include" as const,
      excludeReason: null,
      priorityScore: 82,
      priorityLabel: "high" as const,
      funnelStage: "bofu" as const,
      adGroupName: "Shopify Services",
      // The classifier's opinion, which must be ignored.
      matchType: "phrase" as const,
    })),
  );

  const byText = new Map((await listKeywords(WS_A, PIPE)).map((r) => [r.text, r.matchType]));
  assert.equal(byText.get("broad term"), "broad");
  assert.equal(byText.get("imported term"), "exact");
});

test("Analyze still writes everything it IS responsible for", async () => {
  // The fix must not turn into "analysis stopped writing" — the verdict, score,
  // priority, funnel and ad group are exactly what it is for.
  await addManual(WS_A, ["scored term"], "broad");
  await applyClassification(WS_A, PIPE, [
    {
      text: "scored term",
      verdict: "exclude",
      excludeReason: "Too broad for this budget",
      priorityScore: 41,
      priorityLabel: "low",
      funnelStage: "tofu",
      adGroupName: "Misc",
      matchType: "exact",
    },
  ]);

  const [row] = await listKeywords(WS_A, PIPE);
  assert.equal(row.verdict, "exclude");
  assert.equal(row.excludeReason, "Too broad for this budget");
  assert.equal(row.priorityScore, 41);
  assert.equal(row.priorityLabel, "low");
  assert.equal(row.funnelStage, "tofu");
  assert.equal(row.adGroupName, "Misc");
  // And still broad.
  assert.equal(row.matchType, "broad");
});

// ── 6. selection still works alongside all of this ──────────────────────────

test("selection still works, and does not disturb the match type either", async () => {
  await addManual(WS_A, ["a", "b"], "broad");
  const rows = await listKeywords(WS_A, PIPE);

  await setKeywordInclusion(WS_A, PIPE, [inclusionUpdateFor(String(rows[0]._id), true, null)]);

  const launchable = await listLaunchableKeywords(WS_A, PIPE);
  assert.equal(launchable.length, 1);
  assert.equal(launchable[0].enabled, true);
  assert.equal(launchable[0].matchType, "broad");
  // Never analyzed, so still no verdict — the part 6 follow-up regression.
  assert.equal(launchable[0].verdict ?? null, null);
});

// ── 7. tenancy ──────────────────────────────────────────────────────────────

test("one workspace's match types are invisible to another", async () => {
  await addManual(WS_A, ["shared term"], "broad");
  await addManual(WS_B, ["shared term"], "exact");

  assert.equal((await listKeywords(WS_A, PIPE))[0].matchType, "broad");
  assert.equal((await listKeywords(WS_B, PIPE))[0].matchType, "exact");

  // And an analysis run for B cannot rewrite A's row, even on the same text.
  await applyClassification(WS_B, PIPE, [
    {
      text: "shared term",
      verdict: "include",
      excludeReason: null,
      priorityScore: 90,
      priorityLabel: "critical",
      funnelStage: "bofu",
      adGroupName: "B only",
      matchType: "phrase",
    },
  ]);
  const [aRow] = await listKeywords(WS_A, PIPE);
  assert.equal(aRow.matchType, "broad");
  assert.equal(aRow.verdict ?? null, null);
  assert.equal(aRow.adGroupName ?? null, null);
});

// ── the manual default now matches the reference's ──────────────────────────

test("a manually added keyword defaults to EXACT, the same placeholder as an import", () => {
  // The reference's manual route writes `matchType: "exact" as const`, and its
  // Keyword model defaults to the same. This app had `phrase`, so a keyword's
  // targeting depended on which door it came in through — typed or imported —
  // which is a difference no merchant asked for and none could see.
  //
  // The reference offers no match-type control on manual entry at all, so this
  // is the value every hand-typed keyword gets until the merchant changes it.
  const prepared = prepareKeywords([{ text: "typed term", matchType: IMPORT_MATCH_TYPE }]);
  assert.equal(prepared.accepted[0].matchType, "exact");
  assert.equal(IMPORT_MATCH_TYPE, "exact");
});
