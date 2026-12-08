import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { buildMetaStatsView, type InsightRowInput, type SyncInput } from "./stats-view";
import { refreshMetaCampaignInsights, MAX_INSIGHT_PAGES, type InsightsRefreshPorts } from "./insights-refresh";
import type { MetaInsightsRequest } from "./api";
import type { MetaInsightWrite } from "../db/repo/meta-insights";

// ─────────────────────────────────────────────────────────────────────────────
// META STATS — the view from saved rows, and the refresh that fills them.
// ─────────────────────────────────────────────────────────────────────────────

const NOW = new Date("2026-09-24T10:00:00Z");

function sync(over: Partial<SyncInput> = {}): SyncInput {
  return {
    attemptedAt: NOW,
    fetchedAt: NOW,
    outcome: "complete",
    failures: [],
    truncated: false,
    until: "2026-09-24",
    currencyCode: "GBP",
    timeZone: "Europe/London",
    effectiveStatus: "ACTIVE",
    ...over,
  };
}

function day(dateKey: string, over: Partial<InsightRowInput> = {}): InsightRowInput {
  return {
    level: "campaign",
    grain: "day",
    objectId: "100",
    objectName: "Camp",
    parentId: null,
    parentName: null,
    periodKey: dateKey,
    since: dateKey,
    until: dateKey,
    spendMicros: 10_000_000,
    impressions: 1000,
    reach: 700,
    clicks: 20,
    linkClicks: 15,
    purchases: 1,
    purchaseValueMicros: 30_000_000,
    ...over,
  };
}

function windowRow(days: number, over: Partial<InsightRowInput> = {}): InsightRowInput {
  return {
    ...day("2026-09-24"),
    grain: "window",
    periodKey: `last_${days}d`,
    since: `2026-09-${String(24 - days + 1).padStart(2, "0")}`,
    until: "2026-09-24",
    spendMicros: 70_000_000,
    impressions: 7000,
    reach: 3500,
    clicks: 140,
    purchases: 7,
    purchaseValueMicros: 210_000_000,
    ...over,
  };
}

// ── the view (loading/empty/stale/partial/error states) ────────────────────

test("NEVER REFRESHED is its own state, with no figures", () => {
  const view = buildMetaStatsView({ days: 7, sync: null, rows: [], now: NOW });
  assert.equal(view.state, "never_refreshed");
  assert.deepEqual(view.tiles, []);
});

test("a refresh that never read anything is FAILED_NO_DATA, not an empty campaign", () => {
  const view = buildMetaStatsView({
    days: 7,
    sync: sync({ outcome: "failed", fetchedAt: null, until: null, failures: [{ part: "insights", code: "network" }] }),
    rows: [],
    now: NOW,
  });
  assert.equal(view.state, "failed_no_data");
  assert.equal(view.lastRefreshFailed, true);
});

test("THE TILES: every audited metric, reach and frequency from Meta's window total", () => {
  const rows = ["2026-09-18", "2026-09-19", "2026-09-20", "2026-09-21", "2026-09-22", "2026-09-23", "2026-09-24"].map((d) => day(d));
  const view = buildMetaStatsView({ days: 7, sync: sync(), rows: [...rows, windowRow(7)], now: NOW });
  assert.equal(view.state, "ready");
  assert.deepEqual(view.tiles.map((t) => t.label), [
    "Spend", "Impressions", "Reach", "Clicks", "CTR", "CPC", "Conversions", "CPA", "ROAS", "Frequency", "CPM",
  ]);
  const tile = (key: string) => view.tiles.find((t) => t.key === key)!;
  assert.equal(tile("reach").value, 3500);
  assert.equal(tile("frequency").value, 2);
  assert.equal(tile("roas").value, 3);
  assert.equal(tile("cpa").value, 10_000_000);
  assert.equal(view.reachAvailable, true);
  assert.equal(view.currencyCode, "GBP");
  assert.equal(view.timeZone, "Europe/London");
});

test("without the window row, totals are the saved days and REACH/FREQUENCY are absent with a reason", () => {
  const view = buildMetaStatsView({ days: 7, sync: sync(), rows: [day("2026-09-24"), day("2026-09-23")], now: NOW });
  const reach = view.tiles.find((t) => t.key === "reach")!;
  assert.equal(reach.value, null, "daily reach is never summed");
  assert.match(reach.reason ?? "", /Reach was not read/);
  assert.equal(view.tiles.find((t) => t.key === "impressions")!.value, 2000);
});

test("windows slice the SAME saved rows: 7 days excludes day 8, 30 days includes it", () => {
  const rows = [day("2026-09-24"), day("2026-09-17", { spendMicros: 99_000_000 })];
  const seven = buildMetaStatsView({ days: 7, sync: sync(), rows, now: NOW });
  const thirty = buildMetaStatsView({ days: 30, sync: sync(), rows, now: NOW });
  assert.equal(seven.tiles[0].value, 10_000_000);
  assert.equal(thirty.tiles[0].value, 109_000_000);
  assert.equal(seven.trend.length, 7);
  assert.equal(thirty.trend.length, 30);
});

test("a day with no saved row is a GAP in the trend, never a zero", () => {
  const view = buildMetaStatsView({ days: 7, sync: sync(), rows: [day("2026-09-24")], now: NOW });
  assert.equal(view.trend.at(-1)?.spendMicros, 10_000_000);
  assert.equal(view.trend[0].spendMicros, null);
});

test("NO DELIVERY: a complete read with no rows says so, and no metric reads 0", () => {
  const view = buildMetaStatsView({ days: 7, sync: sync(), rows: [], now: NOW });
  assert.equal(view.noDelivery, true);
  for (const tile of view.tiles) {
    assert.equal(tile.value, null, tile.key);
    assert.equal(tile.reason, "No delivery in this window");
  }
});

test("STALE after 24h; PARTIAL names the part; a failed LAST refresh keeps the old figures", () => {
  const later = new Date(NOW.getTime() + 25 * 60 * 60 * 1000);
  assert.equal(buildMetaStatsView({ days: 7, sync: sync(), rows: [day("2026-09-24")], now: later }).stale, true);
  assert.equal(buildMetaStatsView({ days: 7, sync: sync(), rows: [day("2026-09-24")], now: NOW }).stale, false);

  const partial = buildMetaStatsView({
    days: 7,
    sync: sync({ outcome: "partial", failures: [{ part: "daily_ad", code: "rate_limited" }, { part: "daily_adset", code: "truncated" }] }),
    rows: [day("2026-09-24")],
    now: NOW,
  });
  assert.deepEqual(partial.partial, ["the ad figures", "the ad-set figures (more rows than one refresh reads)"]);

  const failed = buildMetaStatsView({
    days: 7,
    sync: sync({ outcome: "failed", failures: [{ part: "insights", code: "network" }] }),
    rows: [day("2026-09-24")],
    now: NOW,
  });
  assert.equal(failed.state, "ready");
  assert.equal(failed.lastRefreshFailed, true);
  assert.equal(failed.tiles[0].value, 10_000_000);
});

test("AD-SET and AD performance is summed per object, sorted by spend", () => {
  const rows = [
    day("2026-09-24", { level: "adset", objectId: "201", objectName: "A", spendMicros: 3_000_000, purchases: 1 }),
    day("2026-09-23", { level: "adset", objectId: "201", objectName: "A", spendMicros: 3_000_000, purchases: null }),
    day("2026-09-24", { level: "adset", objectId: "202", objectName: "B", spendMicros: 9_000_000 }),
    day("2026-09-24", { level: "ad", objectId: "301", objectName: "Ad", parentId: "201", parentName: "A" }),
  ];
  const view = buildMetaStatsView({ days: 7, sync: sync(), rows, now: NOW });
  assert.deepEqual(view.adSets.map((r) => r.objectId), ["202", "201"]);
  assert.equal(view.adSets[1].spendMicros, 6_000_000);
  assert.equal(view.adSets[1].purchases, 1);
  assert.equal(view.adSets[1].cpaMicros, 6_000_000);
  assert.equal(view.ads[0].parentName, "A");
});

// ── the refresh ────────────────────────────────────────────────────────────

const CAMPAIGN = { _id: "camp-1", workspaceId: "ws-a", metaPipelineId: "mp-1", metaCampaignId: "100" };

interface Log {
  graph: string[];
  requests: MetaInsightsRequest[];
  status: string[];
  written: MetaInsightWrite[];
  pruned: string[];
  syncs: Record<string, unknown>[];
}

function harness(opts: {
  statusFails?: boolean;
  accountFails?: boolean;
  levelFails?: string;
  endlessPaging?: string;
  noConnection?: boolean;
} = {}): { ports: InsightsRefreshPorts; log: Log } {
  const log: Log = { graph: [], requests: [], status: [], written: [], pruned: [], syncs: [] };
  const fail = (code: string) => ({
    ok: false as const,
    code: "http" as const,
    message: "Meta refused.",
    classified: { code: code as "network", message: "Meta refused.", requiresReconnect: false, retryable: true },
  });
  const ports: InsightsRefreshPorts = {
    now: () => NOW,
    newBatchId: () => "batch-1",
    findCampaign: async (ws, id) => {
      assert.equal(ws, "ws-a", "the campaign is read scoped to the workspace");
      return id === "camp-1" ? (CAMPAIGN as never) : null;
    },
    findConnection: async () =>
      opts.noConnection ? null : ({ accessTokenEnc: { v: 1 }, adAccountId: "act_1", status: "error" } as never),
    readAccount: async () => {
      log.graph.push("account");
      return opts.accountFails
        ? fail("network")
        : { ok: true, value: { id: "act_1", accountId: "1", name: null, currencyCode: "INR", timeZone: "Asia/Kolkata", status: 1, disableReason: 0, business: null } };
    },
    readStatus: async () => {
      log.graph.push("status");
      return opts.statusFails ? fail("network") : { ok: true, value: { status: "PAUSED", effectiveStatus: "CAMPAIGN_PAUSED" } };
    },
    readInsightsPage: async (request) => {
      log.graph.push(`insights:${request.level}:${request.daily ? "day" : "window"}`);
      log.requests.push(request);
      if (opts.levelFails === request.level && request.daily) return fail("rate_limited");
      if (opts.endlessPaging === request.level && request.daily) {
        return { ok: true, value: { rows: [], after: `cursor-${log.requests.length}` } };
      }
      const idKey = request.level === "campaign" ? "campaign_id" : request.level === "adset" ? "adset_id" : "ad_id";
      const row = {
        [idKey]: request.level === "campaign" ? "100" : request.level === "adset" ? "200" : "300",
        date_start: request.daily ? "2026-09-24" : request.since,
        date_stop: request.daily ? "2026-09-24" : request.until,
        spend: "12.50",
        impressions: "1000",
        reach: "600",
        actions: [{ action_type: "omni_purchase", value: "2" }, { action_type: "purchase", value: "2" }],
      };
      return { ok: true, value: { rows: [row], after: null } };
    },
    setStatusConfirmed: async (_ws, _id, status) => {
      log.status.push(`confirmed:${status}`);
      return null;
    },
    markStatusUnconfirmed: async () => {
      log.status.push("unconfirmed");
      return null;
    },
    upsertRows: async (_ws, rows) => {
      log.written.push(...rows);
      return rows.length;
    },
    deleteStale: async (_ws, input) => {
      log.pruned.push(`${input.level}:${input.grain}`);
      return 0;
    },
    saveSync: async (_ws, _id, value) => {
      log.syncs.push(value as Record<string, unknown>);
      return null;
    },
  };
  return { ports, log };
}

test("A COMPLETE REFRESH: status, daily rows at all three levels, reach windows — all READS", () => {
  return (async () => {
    const { ports, log } = harness();
    const result = await refreshMetaCampaignInsights("ws-a", "camp-1", ports);
    assert.equal(result.ok && result.outcome, "complete");
    assert.deepEqual(log.graph, [
      "account",
      "status",
      "insights:campaign:day",
      "insights:adset:day",
      "insights:ad:day",
      "insights:campaign:window",
      "insights:campaign:window",
      "insights:campaign:window",
    ]);
    assert.deepEqual(log.status, ["confirmed:paused"]);
    // The account's own currency and timezone, on every row; "today" in that zone.
    assert.ok(log.written.every((r) => r.currencyCode === "INR" && r.timeZone === "Asia/Kolkata"));
    const daily = log.requests.find((r) => r.daily)!;
    assert.deepEqual([daily.since, daily.until], ["2026-08-26", "2026-09-24"]);
    // Purchases by exact priority: 2, never 4.
    assert.ok(log.written.every((r) => r.purchases === 2 && r.purchaseActionType === "purchase"));
    assert.equal(log.written.filter((r) => r.grain === "window").length, 3);
    assert.deepEqual(log.pruned.sort(), ["ad:day", "adset:day", "campaign:day", "campaign:window"]);
    assert.equal(log.syncs.at(-1)?.outcome, "complete");
    assert.equal(log.syncs.at(-1)?.effectiveStatus, "CAMPAIGN_PAUSED");
  })();
});

test("A FAILED STATUS READ → UNKNOWN with the confirmation cleared, never removed; figures still saved", () => {
  return (async () => {
    const { ports, log } = harness({ statusFails: true });
    const result = await refreshMetaCampaignInsights("ws-a", "camp-1", ports);
    assert.deepEqual(log.status, ["unconfirmed"]);
    assert.equal(result.ok && result.outcome, "partial");
    assert.ok(log.written.length > 0);
  })();
});

test("A FAILED LEVEL is PARTIAL, and its old rows are NOT pruned — a failed read proves nothing", () => {
  return (async () => {
    const { ports, log } = harness({ levelFails: "ad" });
    const result = await refreshMetaCampaignInsights("ws-a", "camp-1", ports);
    assert.equal(result.ok && result.outcome, "partial");
    assert.ok(!log.pruned.includes("ad:day"));
    assert.deepEqual(log.syncs.at(-1)?.failures, [{ part: "daily_ad", code: "rate_limited" }]);
  })();
});

test("PAGING follows Meta's cursor and STOPS at the ceiling — truncated, partial, not pruned", () => {
  return (async () => {
    const { ports, log } = harness({ endlessPaging: "adset" });
    await refreshMetaCampaignInsights("ws-a", "camp-1", ports);
    const pages = log.requests.filter((r) => r.level === "adset" && r.daily);
    assert.equal(pages.length, MAX_INSIGHT_PAGES);
    assert.equal(pages[0].after, null);
    // The cursor Meta handed back on the previous page is the one sent.
    assert.equal(pages[1].after, "cursor-2");
    assert.ok(!log.pruned.includes("adset:day"));
    assert.equal(log.syncs.at(-1)?.truncated, true);
    assert.equal(log.syncs.at(-1)?.outcome, "partial");
  })();
});

test("AN UNREADABLE ACCOUNT stops before any insights call, and does not overwrite the last good refresh", () => {
  return (async () => {
    const { ports, log } = harness({ accountFails: true });
    const result = await refreshMetaCampaignInsights("ws-a", "camp-1", ports);
    assert.equal(result.ok, false);
    assert.deepEqual(log.graph, ["account"]);
    assert.deepEqual(log.written, []);
    const saved = log.syncs.at(-1)!;
    assert.equal(saved.outcome, "failed");
    assert.ok(!("fetchedAt" in saved), "the previous successful time is left alone");
    assert.ok(!("until" in saved));
  })();
});

test("no usable connection, or another workspace's campaign → nothing is read", () => {
  return (async () => {
    const none = harness({ noConnection: true });
    assert.equal((await refreshMetaCampaignInsights("ws-a", "camp-1", none.ports)).ok, false);
    assert.deepEqual(none.log.graph, []);
    const other = harness();
    const result = await refreshMetaCampaignInsights("ws-a", "someone-elses", other.ports);
    assert.equal(!result.ok && result.status, 404);
    assert.deepEqual(other.log.graph, []);
  })();
});

// ── the wiring ─────────────────────────────────────────────────────────────

const ROOT = join(import.meta.dirname, "..", "..");
const read = (rel: string) =>
  readFileSync(join(ROOT, rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");

test("A PAGE LOAD READS THE DATABASE ONLY; only the POST refreshes from Meta", () => {
  // Phase 8: page and route re-pointed to app/app/meta-campaigns/… and app/api/meta-campaigns/… (S3).
  const page = read("app/app/meta-campaigns/[campaignId]/stats/page.tsx");
  const route = read("app/api/meta-campaigns/[campaignId]/stats/route.ts");
  const loader = read("lib/meta-ads/stats-view-load.ts");
  for (const [name, code] of [["page", page], ["loader", loader]] as const) {
    assert.doesNotMatch(code, /refreshMetaCampaignInsights|meta-ads\/api|callMetaGraph|readMetaInsightsPage/, name);
  }
  const get = route.slice(route.indexOf("export async function GET"), route.indexOf("export async function POST"));
  assert.doesNotMatch(get, /refreshMetaCampaignInsights/);
  assert.match(route.slice(route.indexOf("export async function POST")), /refreshMetaCampaignInsights\(auth\.workspaceId/);
  // Session, then workspace access, before anything is read.
  // Phase 8: both are `requireWorkspace(request)`, the first statement of the shared `authorize`,
  // which each handler awaits before it reads the query, the database or Meta.
  const authorize = route.slice(route.indexOf("async function authorize"), route.indexOf("export async function GET"));
  assert.match(authorize, /^async function authorize\(request: Request, ctx: Ctx\) \{\s*const auth = await requireWorkspace\(request\);/);
  const post = route.slice(route.indexOf("export async function POST"));
  assert.ok(get.indexOf("await authorize(request, ctx)") > 0 && get.indexOf("await authorize(request, ctx)") < get.indexOf("loadMetaStatsView("));
  assert.ok(post.indexOf("await authorize(request, ctx)") > 0 && post.indexOf("await authorize(request, ctx)") < post.indexOf("refreshMetaCampaignInsights("));
});

test("the refresh makes no Meta mutation — only named READS", () => {
  const code = read("lib/meta-ads/insights-refresh.ts");
  assert.doesNotMatch(code, /createMetaObject|setMetaObjectStatus|uploadMetaAdImage|method:\s*"POST"/);
});

test("the campaign list links Meta rows to the Meta stats page", () => {
  const rows = read("components/campaigns/launched-rows.ts");
  assert.match(rows, /meta-campaigns\/\$\{row\.id\}\/stats/);
  // Phase 7: no workspace id in the href (S3); the stats link goes through liveHref, so a Meta
  // stats page is linked only once it exists (Phase 8).
  assert.match(read("components/campaigns/LaunchedTable.tsx"), /href=\{stats\}/);
  assert.match(read("components/campaigns/LaunchedTable.tsx"), /const stats = liveHref\(statsHref\(row\)\)/);
});

test("no currency or timezone is hard-coded in the Meta stats layer", () => {
  for (const file of [
    "lib/meta-ads/insights.ts",
    "lib/meta-ads/stats-view.ts",
    "lib/meta-ads/insights-refresh.ts",
    "components/campaigns/meta-stats/MetaStatsSections.tsx",
    // Phase 8: the page is app/app/meta-campaigns/… (S3).
    "app/app/meta-campaigns/[campaignId]/stats/page.tsx",
  ]) {
    assert.doesNotMatch(read(file), /["'](INR|USD|GBP|EUR)["']|Asia\/|America\/|Europe\/|en-IN|₹/, file);
  }
});
