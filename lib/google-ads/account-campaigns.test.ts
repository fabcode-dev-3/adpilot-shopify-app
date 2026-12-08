import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseAccountCampaigns } from "./account-campaigns";
import { parseAccountCampaigns as parseMeta } from "../meta-ads/api";

test("Google rows are parsed from the REST camelCase shape", () => {
  const rows = parseAccountCampaigns([
    {
      campaign: { id: "123", name: "Brand", status: "ENABLED", advertisingChannelType: "SEARCH" },
      campaignBudget: { amountMicros: "25000000" },
    },
  ]);
  assert.deepEqual(rows, [
    { id: "123", name: "Brand", status: "ENABLED", channelType: "SEARCH", dailyBudgetMicros: 25_000_000 },
  ]);
});

test("a row with no usable id is dropped, and absence is null not zero", () => {
  const rows = parseAccountCampaigns([
    { campaign: { name: "no id" } },
    { campaign: { id: "12 OR 1=1", name: "bad" } },
    null,
    { campaign: { id: 77, name: "  " } },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.id, "77");
  assert.equal(rows[0]!.dailyBudgetMicros, null);
  assert.equal(rows[0]!.status, "UNKNOWN");
});

test("Meta rows keep budgets as minor units and absent budgets as null", () => {
  const rows = parseMeta([
    { id: "9", name: "Traffic", status: "PAUSED", effective_status: "PAUSED", objective: "OUTCOME_TRAFFIC", daily_budget: "2500" },
    { id: "10", name: "CBO off", status: "ACTIVE" },
    { id: "abc", name: "bad" },
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.dailyBudgetMinorUnits, 2500);
  assert.equal(rows[1]!.dailyBudgetMinorUnits, null);
  assert.equal(rows[1]!.lifetimeBudgetMinorUnits, null);
  assert.deepEqual(parseMeta("nope"), []);
});

test("the GAQL excludes removed campaigns, selects no metrics and is bounded", () => {
  const full = readFileSync("lib/google-ads/account-campaigns.ts", "utf8");
  // The LISTING read only — metrics are a separate, second read in this file.
  const src = full.split("// ── metrics, a separate read")[0]!;
  assert.match(src, /campaign\.status != 'REMOVED'/);
  assert.match(src, /LIMIT \$\{ACCOUNT_CAMPAIGN_LIMIT\}/);
  assert.doesNotMatch(src, /metrics\./);
});

test("the discover route is a tenant-scoped, read-only POST that stores nothing", () => {
  const src = readFileSync("app/api/campaigns/discover/route.ts", "utf8"); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.ok(src.indexOf("await requireWorkspace(") < src.indexOf("findGoogleConnection(")); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.match(src, /export async function POST/);
  assert.doesNotMatch(src, /export async function GET/);
  assert.doesNotMatch(src, /\b(create|insert|upsert|update|record|set)[A-Z]\w*\(/);
});

test("the panel reads each CONNECTED platform once on open, guarded against a double run, and keeps a Refresh", () => {
  const src = readFileSync("components/campaigns/ExistingCampaignsPanel.tsx", "utf8");
  assert.match(src, /useEffect/);
  assert.match(src, /started\.current/);
  assert.match(src, /if \(googleReady\) await fetchPlatform\("google", false\)/);
  assert.match(src, /if \(metaReady\) await fetchPlatform\("meta", false\)/);
  assert.match(src, /Refresh \$\{LABEL\[platform\]\}/);
});
