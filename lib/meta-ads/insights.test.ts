import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import {
  META_INSIGHT_FIELDS,
  PURCHASE_ACTION_PRIORITY,
  datesInRange,
  deriveMetaMetrics,
  localStatusFromMeta,
  normalizeInsightRow,
  parseCount,
  parseMetaStatsWindow,
  parseMoneyToMicros,
  resolvePurchases,
  sanitizeMetaStatus,
  sumDailyMetrics,
  todayInTimeZone,
  windowRange,
} from "./insights";

// ── purchases: exact type, in priority order — never a substring sum ───────

test("ONE PURCHASE REPORTED UNDER THREE TYPES IS COUNTED ONCE", () => {
  // Meta reports the same sale as pixel, generic and omni purchase at once.
  const actions = [
    { action_type: "omni_purchase", value: "4" },
    { action_type: "purchase", value: "4" },
    { action_type: "offsite_conversion.fb_pixel_purchase", value: "4" },
    { action_type: "link_click", value: "90" },
  ];
  const values = [
    { action_type: "omni_purchase", value: "400.00" },
    { action_type: "offsite_conversion.fb_pixel_purchase", value: "399.50" },
  ];
  const resolved = resolvePurchases(actions, values);
  assert.equal(resolved.purchases, 4, "never 12");
  assert.equal(resolved.purchaseActionType, "offsite_conversion.fb_pixel_purchase");
  // The value is read from the SAME type as the count.
  assert.equal(resolved.purchaseValueMicros, 399_500_000);
});

test("a type that merely CONTAINS 'purchase' is not a purchase", () => {
  const resolved = resolvePurchases(
    [
      { action_type: "custom_purchase_intent", value: "9" },
      { action_type: "offsite_conversion.custom.12345_purchase", value: "3" },
    ],
    [],
  );
  assert.equal(resolved.purchases, null);
  assert.equal(resolved.purchaseActionType, null);
});

test("the priority order is the audited one, and nothing in lib/meta-ads substring-matches purchases", () => {
  assert.deepEqual([...PURCHASE_ACTION_PRIORITY], [
    "offsite_conversion.fb_pixel_purchase",
    "purchase",
    "omni_purchase",
    "onsite_web_purchase",
    "onsite_web_app_purchase",
    "web_in_store_purchase",
  ]);
  const dir = join(import.meta.dirname);
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))) {
    const code = readFileSync(join(dir, file), "utf8");
    assert.doesNotMatch(code, /\.includes\(\s*["']purchase["']\s*\)/, file);
  }
});

test("no purchase entries → null (not reported), never a fabricated 0; value absent → null", () => {
  assert.deepEqual(resolvePurchases(undefined, undefined), {
    purchases: null,
    purchaseValueMicros: null,
    purchaseActionType: null,
  });
  const noValue = resolvePurchases([{ action_type: "purchase", value: "2" }], undefined);
  assert.equal(noValue.purchases, 2);
  assert.equal(noValue.purchaseValueMicros, null);
});

// ── parsing ────────────────────────────────────────────────────────────────

test("money is parsed digit-by-digit into micros; bad values are null", () => {
  assert.equal(parseMoneyToMicros("12.34"), 12_340_000);
  assert.equal(parseMoneyToMicros("0.1"), 100_000);
  assert.equal(parseMoneyToMicros("1500"), 1_500_000_000);
  assert.equal(parseMoneyToMicros(12.34), 12_340_000);
  for (const bad of ["", "-1", "1,000", "abc", null, undefined, {}]) {
    assert.equal(parseMoneyToMicros(bad), null, String(bad));
  }
  assert.equal(parseCount("123"), 123);
  assert.equal(parseCount(undefined), null);
  assert.equal(parseCount("-3"), null);
});

test("a row is normalised with its level's id and name, and refused without one", () => {
  const row = normalizeInsightRow(
    {
      ad_id: "2385",
      ad_name: "Autumn ad",
      adset_id: "2384",
      adset_name: "Adults UK",
      date_start: "2026-09-20",
      date_stop: "2026-09-20",
      spend: "5.25",
      impressions: "1000",
      reach: "800",
      clicks: "40",
      inline_link_clicks: "30",
      actions: [{ action_type: "purchase", value: "2" }],
      action_values: [{ action_type: "purchase", value: "60" }],
    },
    "ad",
  );
  assert.ok(row);
  assert.equal(row.objectId, "2385");
  assert.equal(row.parentId, "2384");
  assert.equal(row.spendMicros, 5_250_000);
  assert.equal(row.purchases, 2);
  assert.equal(row.purchaseValueMicros, 60_000_000);
  // No id for its level, or no date → not attributable.
  assert.equal(normalizeInsightRow({ date_start: "2026-09-20", date_stop: "2026-09-20" }, "campaign"), null);
  assert.equal(normalizeInsightRow({ campaign_id: "1" }, "campaign"), null);
  assert.equal(normalizeInsightRow({ campaign_id: "../x", date_start: "2026-09-20", date_stop: "2026-09-20" }, "campaign"), null);
});

// ── arithmetic ─────────────────────────────────────────────────────────────

const T = { spendMicros: 10_000_000, impressions: 2000, reach: 1000, clicks: 50, linkClicks: 40, purchases: 4, purchaseValueMicros: 40_000_000 };

test("CTR, CPC, CPM, CPA, ROAS and frequency", () => {
  const d = deriveMetaMetrics(T);
  assert.equal(d.ctr, 0.025);
  assert.equal(d.cpcMicros, 200_000);
  assert.equal(d.cpmMicros, 5_000_000);
  assert.equal(d.cpaMicros, 2_500_000);
  assert.equal(d.roas, 4);
  assert.equal(d.frequency, 2);
});

test("a zero or absent denominator is null — never 0, never Infinity", () => {
  const d = deriveMetaMetrics({ ...T, impressions: 0, clicks: 0, purchases: null, reach: null, spendMicros: 0 });
  assert.deepEqual(d, { ctr: null, cpcMicros: null, cpmMicros: null, cpaMicros: null, roas: null, frequency: null });
});

test("REACH IS NEVER SUMMED across days; other counters are, and absent stays absent", () => {
  const sum = sumDailyMetrics([T, { ...T, purchases: null, purchaseValueMicros: null }]);
  assert.equal(sum.reach, null);
  assert.equal(sum.impressions, 4000);
  assert.equal(sum.purchases, 4);
  assert.equal(sumDailyMetrics([]).spendMicros, null);
});

// ── dates, in the ad account's own timezone ────────────────────────────────

test("'today' is the AD ACCOUNT's day, from its IANA zone; an unusable zone is null", () => {
  const now = new Date("2026-09-24T20:30:00Z");
  assert.equal(todayInTimeZone(now, "Asia/Kolkata"), "2026-09-25");
  assert.equal(todayInTimeZone(now, "America/Los_Angeles"), "2026-09-24");
  assert.equal(todayInTimeZone(now, "Not/AZone"), null);
});

test("7/14/30-day windows are inclusive and end on the anchor day", () => {
  assert.deepEqual(windowRange(7, "2026-09-24"), { since: "2026-09-18", until: "2026-09-24" });
  assert.deepEqual(windowRange(30, "2026-03-01"), { since: "2026-01-31", until: "2026-03-01" });
  assert.equal(datesInRange("2026-09-18", "2026-09-24").length, 7);
  assert.equal(parseMetaStatsWindow("14"), 14);
  assert.equal(parseMetaStatsWindow("90"), 7, "only the offered windows");
  assert.equal(parseMetaStatsWindow(null), 7);
});

// ── status ─────────────────────────────────────────────────────────────────

test("Meta's configured status maps to ours; anything unrecognised is UNKNOWN, never removed", () => {
  assert.equal(localStatusFromMeta("ACTIVE"), "enabled");
  assert.equal(localStatusFromMeta("PAUSED"), "paused");
  assert.equal(localStatusFromMeta("DELETED"), "removed");
  assert.equal(localStatusFromMeta("ARCHIVED"), "removed");
  for (const other of ["IN_PROCESS", "WITH_ISSUES", "", null, undefined, 3]) {
    assert.equal(localStatusFromMeta(other), "unknown", String(other));
  }
  assert.equal(sanitizeMetaStatus("CAMPAIGN_PAUSED"), "CAMPAIGN_PAUSED");
  assert.equal(sanitizeMetaStatus("<script>"), null);
});

// ── the request ────────────────────────────────────────────────────────────

test("the fields sent are the audited set, per level, with no hard-coded attribution window", () => {
  assert.equal(
    META_INSIGHT_FIELDS.campaign,
    "spend,impressions,reach,clicks,inline_link_clicks,actions,action_values,campaign_id,campaign_name",
  );
  assert.match(META_INSIGHT_FIELDS.adset, /adset_id,adset_name$/);
  assert.match(META_INSIGHT_FIELDS.ad, /ad_id,ad_name,adset_id,adset_name$/);
  const api = readFileSync(join(import.meta.dirname, "api.ts"), "utf8");
  const fn = api.slice(api.indexOf("export async function readMetaInsightsPage"), api.indexOf("export interface MetaObjectStatus"));
  assert.match(fn, /operation: "read"/, "an insights read is metered as a READ (D43)");
  assert.doesNotMatch(fn, /action_attribution_windows/);
  assert.match(fn, /time_range: JSON\.stringify/);
});
