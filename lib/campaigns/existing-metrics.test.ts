import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  metricsByMetaCampaign,
  metricsFromGoogle,
  parseExistingWindow,
} from "./existing-metrics";

test("only 7, 14 and 30 are accepted windows", () => {
  assert.equal(parseExistingWindow(7), 7);
  assert.equal(parseExistingWindow(30), 30);
  for (const bad of [0, 1, 90, "7", null, undefined, NaN]) assert.equal(parseExistingWindow(bad), null);
});

test("Google metrics are derived by the Stats pages' own arithmetic", () => {
  const m = metricsFromGoogle({
    impressions: 1000,
    clicks: 50,
    costMicros: 25_000_000,
    conversions: 5,
    conversionValueMicros: 100_000_000,
  });
  assert.equal(m.ctr, 0.05);
  assert.equal(m.cpcMicros, 500_000);
  assert.equal(m.costPerConversionMicros, 5_000_000);
  assert.equal(m.roas, 4);
});

test("unset is never zero: missing counters stay null and rates are null", () => {
  const m = metricsFromGoogle({});
  assert.equal(m.spendMicros, null);
  assert.equal(m.ctr, null);
  assert.equal(m.costPerConversionMicros, null);
  assert.equal(m.roas, null);
  // Clicks but no conversions: CPA is not zero, it is absent.
  const noConv = metricsFromGoogle({ impressions: 100, clicks: 10, costMicros: 5_000_000, conversions: 0 });
  assert.equal(noConv.costPerConversionMicros, null);
});

test("Meta rows are keyed by campaign id and use a window row's own reach", () => {
  const out = metricsByMetaCampaign([
    {
      campaign_id: "111",
      campaign_name: "A",
      date_start: "2026-10-01",
      date_stop: "2026-10-07",
      spend: "12.50",
      impressions: "2000",
      reach: "1000",
      clicks: "40",
      actions: [{ action_type: "purchase", value: "2" }],
      action_values: [{ action_type: "purchase", value: "50.00" }],
    },
    { campaign_id: "not-numeric", date_start: "2026-10-01", date_stop: "2026-10-07" },
    null,
  ]);
  assert.deepEqual(Object.keys(out), ["111"]);
  assert.equal(out["111"]!.spendMicros, 12_500_000);
  assert.equal(out["111"]!.ctr, 0.02);
  assert.equal(out["111"]!.conversions, 2);
  assert.equal(out["111"]!.costPerConversionMicros, 6_250_000);
  assert.equal(out["111"]!.roas, 4);
});

test("a Meta campaign with no purchases has null conversions, not zero", () => {
  const out = metricsByMetaCampaign([
    { campaign_id: "5", date_start: "2026-10-01", date_stop: "2026-10-07", spend: "1.00", impressions: "10", clicks: "1" },
  ]);
  assert.equal(out["5"]!.conversions, null);
  assert.equal(out["5"]!.costPerConversionMicros, null);
});

test("the Google metrics read uses Google's own window, excludes removed, and is bounded", () => {
  const full = readFileSync("lib/google-ads/account-campaigns.ts", "utf8");
  // The AGGREGATE read only — the detail read below it legitimately selects segments.date.
  const src = full.split("// ── one campaign in detail")[0]!;
  assert.match(src, /segments\.date DURING \$\{GAQL_WINDOW\[input\.days\]\}/);
  assert.match(src, /LAST_7_DAYS/);
  assert.match(src, /campaign\.status != 'REMOVED' AND segments\.date/);
  // No date segment is SELECTed: one aggregated row per campaign.
  assert.doesNotMatch(src, /SELECT[^"]*segments\.date/);
});

test("the route reads metrics as a second call so a failure keeps the list", () => {
  const src = readFileSync("app/api/campaigns/discover/route.ts", "utf8"); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.match(src, /metricsError/);
  assert.match(src, /readAccountCampaignMetrics/);
  assert.match(src, /readAccountCampaignInsights/);
  assert.match(src, /Choose 7, 14 or 30 days/);
  // Still a read: no writer anywhere in the route.
  assert.doesNotMatch(src, /\b(create|insert|upsert|update|record|set)[A-Z]\w*\(/);
});

test("the panel says 'no data', never a zero, for a campaign without a row", () => {
  const src = readFileSync("components/campaigns/ExistingCampaignsPanel.tsx", "utf8");
  assert.match(src, /not a measured zero/);
});

// ── single-campaign detail ──────────────────────────────────────────────────
import { metaAdSetBreakdown, metaDailySeries } from "./existing-metrics";

test("Meta daily rows become a sorted one-day-per-row series; ranges and bad rows are dropped", () => {
  const days = metaDailySeries([
    { campaign_id: "1", date_start: "2026-10-03", date_stop: "2026-10-03", spend: "3.00", impressions: "30", clicks: "3" },
    { campaign_id: "1", date_start: "2026-10-01", date_stop: "2026-10-01", spend: "1.00", impressions: "10", clicks: "1",
      actions: [{ action_type: "purchase", value: "1" }] },
    { campaign_id: "1", date_start: "2026-10-01", date_stop: "2026-10-07", spend: "99" }, // a range, not a day
    { campaign_id: "x", date_start: "2026-10-02", date_stop: "2026-10-02" },
  ]);
  assert.deepEqual(days.map((d) => d.dateKey), ["2026-10-01", "2026-10-03"]);
  assert.equal(days[0]!.costMicros, 1_000_000);
  assert.equal(days[0]!.conversions, 1);
  assert.equal(days[1]!.conversions, null); // no purchases is absent, not zero
});

test("Meta ad sets are ranked by spend and an unspent ad set sorts last, not first", () => {
  const rows = metaAdSetBreakdown([
    { adset_id: "2", adset_name: "Low", date_start: "2026-10-01", date_stop: "2026-10-07", spend: "1.00", impressions: "10", clicks: "1" },
    { adset_id: "3", adset_name: "No spend field", date_start: "2026-10-01", date_stop: "2026-10-07" },
    { adset_id: "4", adset_name: "High", date_start: "2026-10-01", date_stop: "2026-10-07", spend: "9.00", impressions: "90", clicks: "9" },
  ]);
  assert.deepEqual(rows.map((r) => r.name), ["High", "Low", "No spend field"]);
  assert.equal(rows[2]!.metrics.spendMicros, null);
});

test("the Google detail reads are bounded, exclude removed ad groups and are digit-validated", () => {
  const src = readFileSync("lib/google-ads/account-campaigns.ts", "utf8");
  assert.match(src, /FROM ad_group[\s\S]*ad_group\.status != 'REMOVED'/);
  assert.match(src, /LIMIT 400/);
  assert.match(src, /LIMIT 50/);
  assert.ok(src.includes("!/^\\d{1,20}$/.test(campaignId)"));
});

test("the detail route checks the Meta campaign belongs to the connected account BEFORE reading insights", () => {
  const src = readFileSync("app/api/campaigns/discover/detail/route.ts", "utf8"); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.ok(src.indexOf("await requireWorkspace(") < src.indexOf("findGoogleConnection(")); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.ok(src.indexOf("readMetaCampaignStatus") < src.indexOf("readCampaignInsightsPreset({"));
  assert.match(src, /not on the connected ad account/);
  assert.match(src, /seriesError/);
  assert.match(src, /breakdownError/);
  assert.doesNotMatch(src, /export async function GET/);
  assert.doesNotMatch(src, /\b(create|insert|upsert|update|record|set)[A-Z]\w*\(/);
});

test("the detail component loads on a click and never on mount", () => {
  const src = readFileSync("components/campaigns/ExistingCampaignDetail.tsx", "utf8");
  assert.doesNotMatch(src, /useEffect/);
  assert.match(src, /onClick=\{load\}/);
  assert.match(src, /not a measured\s+zero/);
});
