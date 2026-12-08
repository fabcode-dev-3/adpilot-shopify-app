import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { Campaign, CampaignChangeLog } from "../models";
import { connectMongo } from "../mongo";
import { recordLaunch } from "./campaigns";
import { controlLaunchedGoogleCampaign } from "../../google-ads/campaign-controls";
import type { ExternalGooglePorts } from "../../google-ads/external-controls";

// WHO DID IT. A teammate's launch, pause or budget change must be recorded under
// the teammate, not the owner. The code used to write `workspace.ownerId` as the
// actor at ~17 sites; the signed-in user is the actor now.

let mongod: MongoMemoryServer;
const WS = "ws-alpha";
const OWNER = "owner-1";
const MATE = "mate-1";

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await Campaign.syncIndexes();
});
after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(async () => {
  await Promise.all([Campaign.deleteMany({}), CampaignChangeLog.deleteMany({})]);
});

const audits: { userId?: string | null; action: string }[] = [];

function ports(): ExternalGooglePorts {
  audits.length = 0;
  return {
    now: () => new Date("2026-11-06T10:00:00Z"),
    findConnection: async () => ({ customerId: "1234567890" }),
    readCampaign: async () => ({
      ok: true,
      campaign: { status: "ENABLED", budgetResourceName: "customers/1/campaignBudgets/9", budgetMicros: 20_000_000, budgetShared: false },
    }),
    mutate: async () => ({ ok: true, value: { resourceNames: [] } }),
    acquireLock: async () => "token",
    releaseLock: async () => undefined,
    audit: async (entry: { userId?: string | null; action: string }) => {
      audits.push({ userId: entry.userId, action: entry.action });
    },
  } as unknown as ExternalGooglePorts;
}

test("a teammate's pause is recorded under the teammate in both the audit log and the change log", async () => {
  const { campaign } = await recordLaunch(WS, {
    pipelineId: "pipe-1",
    campaignType: "rsa",
    googleCampaignId: "111",
    googleBudgetId: "911",
    campaignName: "Shopify",
    budgetDailyMicros: 20_000_000,
    biddingStrategy: "target_spend",
    locationCode: 2124,
    adGroups: [],
  });
  const result = await controlLaunchedGoogleCampaign(WS, campaign._id, { action: "pause" }, MATE, ports());
  assert.ok(result.ok);

  const audit = audits.find((a) => a.action === "campaign.paused");
  assert.equal(audit?.userId, MATE);
  const change = await CampaignChangeLog.findOne({ workspaceId: WS, kind: "campaign_paused" }).lean<{ actorUserId?: string }>();
  assert.equal(change?.actorUserId, MATE);
  assert.notEqual(change?.actorUserId, OWNER);
});

// ── NO ROUTE WRITES THE OWNER AS THE ACTOR ──────────────────────────────────

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? routeFiles(path) : name === "route.ts" ? [path] : [];
  });
}

// Routes that legitimately name the owner: the workspace routes themselves (the
// owner creates and deletes), the team routes (owner-only management), and the
// store-activate route (the business-type hint is keyed on its owner).
const MAY_NAME_THE_OWNER = [
  "app/api/workspaces/route.ts",
  "app/api/workspaces/[id]/route.ts",
  "app/api/workspaces/[id]/team/",
  "app/api/workspaces/[id]/store/activate/route.ts",
];

test("no API route records the workspace owner as the person who acted", () => {
  const offenders: string[] = [];
  for (const file of routeFiles("app/api")) {
    const normalized = file.split("\\").join("/");
    if (MAY_NAME_THE_OWNER.some((allowed) => normalized.startsWith(allowed) || normalized === allowed)) continue;
    const text = readFileSync(file, "utf8");
    // The fallback form `session?.user?.id ?? workspace.ownerId` is the signed-in
    // user first; anything else naming the owner as actor is the bug.
    const bare = text.replace(/\(session\?\.user\?\.id \?\? workspace\.ownerId\)/g, "");
    if (/(actorUserId|userId|enqueuedByUserId)\s*[:=]\s*workspace\.ownerId/.test(bare)) offenders.push(normalized);
  }
  assert.deepEqual(offenders, []);
});

// Phase 7: the ported launch and relaunch routes (re-pointed, S3) have no owner at all (S6): the
// actor is the signed-in Shopify staff `sub`, taken from the verified session. So they are checked
// here for that, instead of the SaaS's "signed-in user first, owner as fallback" form below.
test("the ported launch and relaunch routes record the signed-in staff member as the actor", () => {
  for (const file of ["app/api/pipelines/[pipelineId]/launch/route.ts", "app/api/pipelines/[pipelineId]/relaunch/route.ts"]) {
    const text = readFileSync(file, "utf8");
    assert.match(text, /const userId = auth\.session\.staffUserId;/, file);
    assert.match(text, /actorUserId: userId/, file);
    assert.match(text, /enqueuedByUserId: userId/, file);
    assert.doesNotMatch(text.replace(/\/\/.*$/gm, ""), /ownerId/, file);
  }
});

// Phase 7: the three campaign control/reconcile routes are ported (S3) and have no owner to fall
// back to (S6). They are checked in their own test below for the signed-in staff member as the
// actor; the SaaS form stays for the routes not ported yet.
test("the ported campaign control and reconcile routes record the signed-in staff member as the actor", () => {
  for (const file of [
    "app/api/campaigns/[campaignId]/control/route.ts",
    "app/api/campaigns/[campaignId]/reconcile/route.ts",
    "app/api/campaigns/discover/control/route.ts",
  ]) {
    const text = readFileSync(file, "utf8");
    // The verified session's staff `sub`, read after authorization; "" only when Shopify sent
    // no user. Never the owner, never a guess.
    assert.match(text, /const actorUserId(: string)? = auth\.session\.staffUserId \?\? "";/, file);
    assert.ok(text.indexOf("await requireWorkspace(request)") < text.indexOf("const actorUserId"), file);
    assert.match(text, /actorUserId\)|actorUserId: actorUserId/, file);
    assert.doesNotMatch(text.replace(/\/\/.*$/gm, ""), /ownerId/, file);
  }
});

test("every actor site uses the signed-in user first, and the owner only as an unreachable type fallback", () => {
  const files: string[] = [
    // Phase 7: the three campaign routes moved to the test above (ported, S3/S6).
  ];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    assert.match(text, /session\?\.user\?\.id \?\? workspace\.ownerId/, file);
    // The queue payload names the person who pressed the button, so the guard can
    // refuse the work if that person is removed before it runs.
    if (text.includes("enqueuedByUserId")) {
      assert.match(text, /enqueuedByUserId: \(session\?\.user\?\.id \?\? workspace\.ownerId\)/, file);
    }
  }
  // Phase 8: the Meta relaunch route is ported (app/api/meta-campaigns/…, S3). Its actor is the
  // verified session's staff `sub`, read after authorization ("" only when Shopify sent no user),
  // never the owner (S6), and it is what reaches `prepareMetaRelaunch`.
  const metaRelaunch = readFileSync("app/api/meta-campaigns/[campaignId]/relaunch/route.ts", "utf8");
  assert.match(metaRelaunch, /const userId = auth\.session\.staffUserId \?\? "";/);
  assert.ok(metaRelaunch.indexOf("await requireWorkspace(request)") < metaRelaunch.indexOf("const userId"));
  assert.match(metaRelaunch, /prepareMetaRelaunch\(id, campaignId, userId\)/);
  assert.doesNotMatch(metaRelaunch.replace(/\/\/.*$/gm, ""), /ownerId/);
});
