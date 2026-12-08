import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { connectMongo } from "../mongo";
import { MetaAnalysis, MetaRecommendation } from "../models/MetaRecommendation";
import {
  decideMetaRecommendation,
  deleteMetaRecommendationsForPipeline,
  findMetaAnalysis,
  listMetaRecommendations,
  purgeSettledMetaRecommendations,
  saveMetaAnalysis,
  syncMetaRecommendations,
  claimMetaRecommendationForApply,
  settleMetaRecommendationApply,
  APPLY_CLAIM_STALE_MS,
} from "./meta-recommendations";
import type { GeneratedRecommendation } from "../../meta-ads/analysis";

// The recommendation lifecycle against a REAL mongod: dedupe by fingerprint,
// supersede on refresh, ATOMIC decisions under concurrency, tenant isolation.

let mongod: MongoMemoryServer;
const WS_A = "ws-alpha";
const WS_B = "ws-beta";
const NOW = new Date("2026-09-24T10:00:00Z");

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await Promise.all([MetaRecommendation.syncIndexes(), MetaAnalysis.syncIndexes()]);
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([MetaRecommendation.deleteMany({}), MetaAnalysis.deleteMany({})]);
});

function rec(fingerprint: string, over: Partial<GeneratedRecommendation> = {}): GeneratedRecommendation {
  return {
    rule: "scale_up",
    type: "budget_change",
    title: "Consider raising the daily budget",
    rationale: "ROAS is strong.",
    confidence: "medium",
    confidenceReason: "Based on 10 conversions.",
    metrics: { roas: 3.2 },
    proposedChange: { kind: "daily_budget", fromMicros: 1_000_000, toMicros: 1_150_000, factor: 1.15 },
    angle: null,
    fingerprint,
    ...over,
  };
}

async function sync(workspaceId: string, generated: GeneratedRecommendation[], campaignId = "camp-1") {
  return syncMetaRecommendations(workspaceId, {
    campaignId,
    metaPipelineId: "mp-1",
    windowSince: "2026-09-18",
    windowUntil: "2026-09-24",
    currencyCode: "INR",
    generated,
    now: NOW,
  });
}

async function decide(workspaceId: string, id: string, decision: "approved" | "dismissed" = "approved") {
  return decideMetaRecommendation(workspaceId, { campaignId: "camp-1", recommendationId: id, decision, userId: "u1", now: NOW });
}

test("the unique fingerprint index is BUILT and leads with the tenant", async () => {
  const unique = (await MetaRecommendation.collection.indexes()).find((i) => i.unique);
  assert.deepEqual(Object.keys(unique?.key ?? {}), ["workspaceId", "campaignId", "fingerprint"]);
});

test("REFRESH REPLACES PENDING: same facts → kept (not duplicated), new → inserted, gone → superseded", async () => {
  assert.deepEqual(await sync(WS_A, [rec("f1"), rec("f2")]), { inserted: 2, superseded: 0 });
  assert.deepEqual(await sync(WS_A, [rec("f1"), rec("f3")]), { inserted: 1, superseded: 1 });
  const rows = await listMetaRecommendations(WS_A, "camp-1");
  const byFp = Object.fromEntries(rows.map((r) => [r.fingerprint, r.status]));
  assert.deepEqual(byFp, { f1: "pending", f2: "superseded", f3: "pending" });
  assert.equal(rows.length, 3);
});

test("A DECIDED recommendation is never re-raised and never touched by a refresh", async () => {
  await sync(WS_A, [rec("f1")]);
  const [row] = await listMetaRecommendations(WS_A, "camp-1");
  await decide(WS_A, row._id, "dismissed");
  await sync(WS_A, [rec("f1")]);
  await sync(WS_A, []);
  const rows = await listMetaRecommendations(WS_A, "camp-1");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "dismissed", "not re-raised as pending, not superseded");
});

test("APPROVAL IS ATOMIC: two concurrent decisions → exactly one wins", async () => {
  await sync(WS_A, [rec("f1")]);
  const [row] = await listMetaRecommendations(WS_A, "camp-1");
  const results = await Promise.all([decide(WS_A, row._id, "approved"), decide(WS_A, row._id, "dismissed"), decide(WS_A, row._id)]);
  assert.equal(results.filter(Boolean).length, 1);
  const [after] = await listMetaRecommendations(WS_A, "camp-1");
  assert.equal(after.decidedByUserId, "u1");
  assert.notEqual(after.status, "pending");
});

test("a superseded recommendation cannot be approved", async () => {
  await sync(WS_A, [rec("f1")]);
  await sync(WS_A, []);
  const [row] = await listMetaRecommendations(WS_A, "camp-1");
  assert.equal(await decide(WS_A, row._id), null);
});

test("TENANCY: another workspace can neither see nor decide it, even under the same campaign id", async () => {
  await sync(WS_A, [rec("f1")]);
  await sync(WS_B, [rec("f1")]);
  const [mine] = await listMetaRecommendations(WS_A, "camp-1");
  assert.equal((await listMetaRecommendations(WS_B, "camp-1")).length, 1);
  assert.equal(await decide(WS_B, mine._id), null);
  assert.equal((await listMetaRecommendations(WS_A, "camp-1"))[0].status, "pending");
  await sync(WS_B, []);
  assert.equal((await listMetaRecommendations(WS_A, "camp-1"))[0].status, "pending", "B's refresh cannot supersede A's");
});

test("RETENTION removes only SETTLED rows past 90 days; a pending one stays", async () => {
  await sync(WS_A, [rec("f1"), rec("f2")]);
  const rows = await listMetaRecommendations(WS_A, "camp-1");
  await decide(WS_A, rows.find((r) => r.fingerprint === "f1")!._id, "dismissed");
  const later = new Date(NOW.getTime() + 91 * 24 * 60 * 60 * 1000);
  assert.equal(await purgeSettledMetaRecommendations(WS_A, new Date(later.getTime() - 90 * 24 * 60 * 60 * 1000)), 1);
  assert.deepEqual((await listMetaRecommendations(WS_A, "camp-1")).map((r) => r.fingerprint), ["f2"]);
});

test("the analysis snapshot is one per campaign, scoped, and removed by the pipeline cascade", async () => {
  await saveMetaAnalysis(WS_A, "camp-1", { metaPipelineId: "mp-1", generatedAt: NOW, summary: "A" } as never);
  await saveMetaAnalysis(WS_A, "camp-1", { metaPipelineId: "mp-1", generatedAt: NOW, summary: "B" } as never);
  assert.equal((await findMetaAnalysis(WS_A, "camp-1"))?.summary, "B");
  assert.equal(await findMetaAnalysis(WS_B, "camp-1"), null);
  await sync(WS_A, [rec("f1")]);
  assert.deepEqual(await deleteMetaRecommendationsForPipeline(WS_A, "mp-1"), { recommendations: 1, analyses: 1 });
});

// ── the wiring ─────────────────────────────────────────────────────────────

const ROOT = join(import.meta.dirname, "..", "..", "..");
const read = (rel: string) =>
  readFileSync(join(ROOT, rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");

test("THE DECISION ROUTE applies nothing to Meta, and authorizes before it reads", () => {
  // Phase 8: the route lives at app/api/meta-campaigns/… (S3) and authorizes with
  // `requireWorkspace(request)` (session, then workspace) — first, before the body and every read.
  const route = read("app/api/meta-campaigns/[campaignId]/recommendations/[recommendationId]/route.ts");
  assert.doesNotMatch(route, /meta-ads\/api|setMetaObjectStatus|createMetaObject|callMetaGraph|meta-ads\/campaigns/);
  const authAt = route.indexOf("await requireWorkspace(request)");
  assert.ok(authAt > 0);
  assert.ok(authAt < route.indexOf("request.json("));
  assert.ok(authAt < route.indexOf("findMetaCampaign("));
  assert.ok(authAt < route.indexOf("decideMetaRecommendation("));
  assert.match(route, /status: 409/);
  assert.match(route, /applied: false/);
});

test("THE PAGE reads the saved analysis only — it never runs the analysis or the model", () => {
  // Phase 8: page and route re-pointed to app/app/meta-campaigns/… and app/api/meta-campaigns/… (S3).
  const page = read("app/app/meta-campaigns/[campaignId]/stats/page.tsx");
  assert.doesNotMatch(page, /runMetaCampaignAnalysis|callAnthropicJson|analysis-run/);
  assert.match(page, /findMetaAnalysis\(workspaceId, campaign\._id\)/);
  const post = read("app/api/meta-campaigns/[campaignId]/stats/route.ts");
  const get = post.slice(post.indexOf("export async function GET"), post.indexOf("export async function POST"));
  assert.doesNotMatch(get, /runMetaCampaignAnalysis/);
  assert.match(post.slice(post.indexOf("export async function POST")), /if \(result\.ok\) \{[\s\S]*runMetaCampaignAnalysis/);
});

// ── applying (Phase 3C) ────────────────────────────────────────────────────

async function claim(workspaceId: string, id: string, now = NOW) {
  return claimMetaRecommendationForApply(workspaceId, { campaignId: "camp-1", recommendationId: id, userId: "u1", now });
}

test("CONCURRENT APPLY: of three simultaneous claims exactly one moves pending → applying", async () => {
  await sync(WS_A, [rec("f1")]);
  const [row] = await listMetaRecommendations(WS_A, "camp-1");
  const claims = await Promise.all([claim(WS_A, row._id), claim(WS_A, row._id), claim(WS_A, row._id)]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal((await listMetaRecommendations(WS_A, "camp-1"))[0].status, "applying");
  // …and an applying row cannot also be approved or dismissed.
  assert.equal(await decide(WS_A, row._id, "dismissed"), null);
});

test("ALREADY DECIDED: a dismissed, approved or applied recommendation can never be claimed", async () => {
  await sync(WS_A, [rec("f1"), rec("f2")]);
  const rows = await listMetaRecommendations(WS_A, "camp-1");
  const [a, b] = rows;
  await decide(WS_A, a._id, "dismissed");
  assert.equal(await claim(WS_A, a._id), null);
  assert.ok(await claim(WS_A, b._id));
  await settleMetaRecommendationApply(WS_A, { campaignId: "camp-1", recommendationId: b._id, outcome: "applied", result: { changed: true }, now: NOW });
  assert.equal(await claim(WS_A, b._id), null, "applied once, never again");
  const after = await listMetaRecommendations(WS_A, "camp-1");
  assert.equal(after.find((r) => r._id === a._id)?.status, "dismissed", "a dismissed recommendation is unchanged");
});

test("SETTLE: applied records the result; failed records the error and is never applied; only an `applying` row moves", async () => {
  await sync(WS_A, [rec("f1"), rec("f2")]);
  const [x, y] = await listMetaRecommendations(WS_A, "camp-1");
  assert.equal(
    await settleMetaRecommendationApply(WS_A, { campaignId: "camp-1", recommendationId: x._id, outcome: "applied", now: NOW }),
    null,
    "a pending row that was never claimed cannot be marked applied",
  );
  await claim(WS_A, x._id);
  const failed = await settleMetaRecommendationApply(WS_A, {
    campaignId: "camp-1", recommendationId: x._id, outcome: "failed", error: { code: "budget_drift", message: "changed" }, now: NOW,
  });
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.appliedAt, null);
  assert.deepEqual(failed?.applyError, { code: "budget_drift", message: "changed" });
  await claim(WS_A, y._id);
  const back = await settleMetaRecommendationApply(WS_A, { campaignId: "camp-1", recommendationId: y._id, outcome: "pending", error: { code: "action_in_progress", message: "busy" }, now: NOW });
  assert.equal(back?.status, "pending", "nothing attempted → retryable");
});

test("A STALE CLAIM (a crash mid-apply) is reclaimable; a fresh one is not", async () => {
  await sync(WS_A, [rec("f1")]);
  const [row] = await listMetaRecommendations(WS_A, "camp-1");
  assert.ok(await claim(WS_A, row._id, NOW));
  assert.equal(await claim(WS_A, row._id, new Date(NOW.getTime() + 1000)), null);
  assert.ok(await claim(WS_A, row._id, new Date(NOW.getTime() + APPLY_CLAIM_STALE_MS + 1)));
});

test("APPLY ISOLATION: another workspace can neither claim nor settle it", async () => {
  await sync(WS_A, [rec("f1")]);
  const [row] = await listMetaRecommendations(WS_A, "camp-1");
  assert.equal(await claim(WS_B, row._id), null);
  await claim(WS_A, row._id);
  assert.equal(await settleMetaRecommendationApply(WS_B, { campaignId: "camp-1", recommendationId: row._id, outcome: "applied", now: NOW }), null);
  assert.equal((await listMetaRecommendations(WS_A, "camp-1"))[0].status, "applying");
});
