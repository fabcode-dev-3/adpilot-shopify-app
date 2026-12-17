import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { Campaign, CampaignChangeLog } from "../models";
import { connectMongo } from "../mongo";
import { recordLaunch, findCampaign, listChanges, setLocalStatus } from "./campaigns";
import { controlLaunchedGoogleCampaign } from "../../google-ads/campaign-controls";
import type { ExternalGooglePorts } from "../../google-ads/external-controls";

// PAUSE / RESUME / BUDGET FOR A CAMPAIGN ADPILOT LAUNCHED. Google is changed
// first; the local record moves only once Google confirmed (D1). Run against a
// real `mongod` because the claim is about what is, and is NOT, written.

let mongod: MongoMemoryServer;
const WS_A = "ws-alpha";
const WS_B = "ws-beta";
const USER = "user-1";
const OLD_CONFIRMATION = new Date("2026-10-01T00:00:00Z");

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

async function launched(workspaceId: string, googleCampaignId = "111") {
  const { campaign } = await recordLaunch(workspaceId, {
    pipelineId: `pipe-${googleCampaignId}`,
    campaignType: "rsa",
    googleCampaignId,
    googleBudgetId: `9${googleCampaignId}`,
    campaignName: "Shopify",
    budgetDailyMicros: 20_000_000,
    biddingStrategy: "target_spend",
    locationCode: 2124,
    adGroups: [],
  });
  // A launch records PAUSED. Start these as ENABLED with a known confirmation so
  // every assertion below proves something moved (or did not).
  await setLocalStatus(workspaceId, campaign._id, "enabled", OLD_CONFIRMATION);
  return campaign;
}

const sent: { validateOnly: boolean; op: Record<string, unknown> }[] = [];
const audits: { action: string; outcome: string; detail?: Record<string, unknown> }[] = [];

function ports(
  live: { status: string; budgetMicros?: number; shared?: boolean },
  failMutate = false,
): ExternalGooglePorts {
  sent.length = 0;
  audits.length = 0;
  return {
    now: () => new Date("2026-11-06T10:00:00Z"),
    findConnection: async () => ({ customerId: "1234567890" }),
    readCampaign: async () => ({
      ok: true,
      campaign: {
        status: live.status,
        budgetResourceName: "customers/1234567890/campaignBudgets/9",
        budgetMicros: live.budgetMicros ?? 20_000_000,
        budgetShared: live.shared ?? false,
      },
    }),
    mutate: async (
      _o: unknown,
      input: { body: { validateOnly: boolean; mutateOperations: Record<string, unknown>[] } },
    ) => {
      sent.push({ validateOnly: input.body.validateOnly, op: input.body.mutateOperations[0] });
      if (failMutate && !input.body.validateOnly) {
        return { ok: false, message: "Google said no.", classified: { code: "network" } };
      }
      return { ok: true, value: { resourceNames: [] } };
    },
    acquireLock: async () => "token",
    releaseLock: async () => undefined,
    audit: async (e: { action: string; outcome: string; detail?: Record<string, unknown> }) => {
      audits.push({ action: e.action, outcome: e.outcome, detail: e.detail });
    },
  } as unknown as ExternalGooglePorts;
}

test("pausing sends Google a validate-only pass then the real change, and only then records paused", async () => {
  const c = await launched(WS_A);
  const result = await controlLaunchedGoogleCampaign(WS_A, c._id, { action: "pause" }, USER, ports({ status: "ENABLED" }));
  assert.ok(result.ok && result.changed);
  assert.deepEqual(sent.map((s) => s.validateOnly), [true, false]);
  const after = await findCampaign(WS_A, c._id);
  assert.equal(after?.localStatus, "paused");
  assert.ok(after?.statusConfirmedAt);
  assert.ok((await listChanges(WS_A, { campaignId: c._id, limit: 5 })).some((x) => x.kind === "campaign_paused"));
});

test("a Google failure writes NOTHING locally", async () => {
  const c = await launched(WS_A);
  const before = await findCampaign(WS_A, c._id);
  const result = await controlLaunchedGoogleCampaign(WS_A, c._id, { action: "pause" }, USER, ports({ status: "ENABLED" }, true));
  assert.equal(result.ok, false);
  const after = await findCampaign(WS_A, c._id);
  assert.equal(after?.localStatus, "enabled");
  assert.equal(after?.statusConfirmedAt?.getTime(), before?.statusConfirmedAt?.getTime());
  const changes = await listChanges(WS_A, { campaignId: c._id, limit: 5 });
  assert.equal(changes.filter((x) => x.kind === "campaign_paused").length, 0);
});

test("resuming sets enabled and says the ad groups keep their own status", async () => {
  const c = await launched(WS_A);
  await setLocalStatus(WS_A, c._id, "paused", OLD_CONFIRMATION);
  const result = await controlLaunchedGoogleCampaign(WS_A, c._id, { action: "resume" }, USER, ports({ status: "PAUSED" }));
  assert.ok(result.ok && result.changed);
  assert.match(result.message, /keep their own status/);
  assert.equal((await findCampaign(WS_A, c._id))?.localStatus, "enabled");
});

test("a campaign Google reports as removed is refused and nothing is changed", async () => {
  const c = await launched(WS_A);
  const result = await controlLaunchedGoogleCampaign(WS_A, c._id, { action: "pause" }, USER, ports({ status: "REMOVED" }));
  assert.equal(result.ok, false);
  assert.equal(sent.length, 0);
});

test("a budget change moves the stored budget only after Google accepted it", async () => {
  const c = await launched(WS_A);
  const result = await controlLaunchedGoogleCampaign(WS_A, c._id, { action: "budget", dailyBudget: "25" }, USER, ports({ status: "ENABLED" }));
  assert.ok(result.ok && result.changed);
  assert.equal((await findCampaign(WS_A, c._id))?.budgetDailyMicros, 25_000_000);
  assert.ok((await listChanges(WS_A, { campaignId: c._id, limit: 5 })).some((x) => x.kind === "budget_updated"));
});

test("a budget beyond x1.5, or on a shared budget, is refused and the stored budget is untouched", async () => {
  const c = await launched(WS_A);
  const big = await controlLaunchedGoogleCampaign(WS_A, c._id, { action: "budget", dailyBudget: "100" }, USER, ports({ status: "ENABLED" }));
  assert.equal(big.ok, false);
  const shared = await controlLaunchedGoogleCampaign(WS_A, c._id, { action: "budget", dailyBudget: "25" }, USER, ports({ status: "ENABLED", shared: true }));
  assert.equal(shared.ok, false);
  assert.equal(sent.length, 0);
  assert.equal((await findCampaign(WS_A, c._id))?.budgetDailyMicros, 20_000_000);
});

test("the audit row says this campaign is AutoAds AI's own, not external", async () => {
  const c = await launched(WS_A);
  await controlLaunchedGoogleCampaign(WS_A, c._id, { action: "pause" }, USER, ports({ status: "ENABLED" }));
  const row = audits.find((a) => a.action === "campaign.paused");
  assert.equal(row?.detail?.external, false);
  assert.equal(row?.detail?.pipelineId, c.pipelineId);
});

test("another workspace cannot control this campaign, and its own row is untouched", async () => {
  const a = await launched(WS_A, "111");
  const b = await launched(WS_B, "222");
  const result = await controlLaunchedGoogleCampaign(WS_B, a._id, { action: "pause" }, USER, ports({ status: "ENABLED" }));
  assert.equal(result.ok, false);
  assert.equal(sent.length, 0);
  const afterA = await findCampaign(WS_A, a._id);
  const afterB = await findCampaign(WS_B, b._id);
  assert.equal(afterA?.localStatus, "enabled");
  assert.equal(afterA?.statusConfirmedAt?.getTime(), OLD_CONFIRMATION.getTime());
  assert.equal(afterB?.localStatus, "enabled");
  assert.equal(afterB?.statusConfirmedAt?.getTime(), OLD_CONFIRMATION.getTime());
});

test("the route authorizes first, takes a strict body, and the screen drops the disabled button", () => {
  const route = readFileSync("app/api/campaigns/[campaignId]/control/route.ts", "utf8"); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.ok(route.indexOf("await requireWorkspace(") < route.indexOf("controlLaunchedGoogleCampaign(")); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.match(route, /\.strict\(\)/);
  const bar = readFileSync("components/campaigns/CampaignStatusBar.tsx", "utf8");
  assert.doesNotMatch(bar, /Not built yet/);
  assert.match(bar, /Confirm — start spending/);
  assert.match(bar, /\/control`/);
});
