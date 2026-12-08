import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildGoogleExistingReport,
  buildMetaExistingReport,
  type GoogleReportPorts,
  type MetaReportPorts,
} from "./existing-report";

const NOW = new Date("2026-10-08T12:00:00Z");
const W = "ws-1";

// ── Google ──────────────────────────────────────────────────────────────────

const dates = ["2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05", "2026-10-06", "2026-10-07"];

function googlePorts(over: Partial<Record<string, unknown>> = {}): GoogleReportPorts {
  return {
    now: () => NOW,
    findConnection: async () => ({ customerId: "123", timeZone: "UTC", currencyCode: "USD" }),
    readCampaign: async () => ({
      ok: true,
      campaign: { status: "ENABLED", budgetResourceName: "customers/1/campaignBudgets/9", budgetMicros: 50_000_000, budgetShared: false },
    }),
    readInputs: async () => ({
      ok: true,
      daily: dates.map((dateKey) => ({ dateKey, impressions: 500, clicks: 25, costMicros: 20_000_000, conversions: 0 })),
      keywords: [{ text: "waste term", matchType: "BROAD", impressions: 900, clicks: 60, costMicros: 90_000_000, conversions: 0 }],
    }),
    ...over,
  } as unknown as GoogleReportPorts;
}

test("Google report runs the Stats rules over the live window and stores nothing", async () => {
  const r = await buildGoogleExistingReport(W, "77", { objective: "leads", days: 7 }, googlePorts());
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.report.platform, "google");
  assert.equal(r.report.summarySource, "fixed");
  assert.match(r.report.summary, /spent 140\.00 USD/);
  assert.ok(r.report.assumptions.some((a) => /your answer, not something read from the account/.test(a)));
  // No target is known, so a check that needs one is SKIPPED with its reason, not guessed.
  assert.ok(r.report.skipped.length > 0);
});

test("Google: an unreadable window produces NO report, and says no conclusion was drawn", async () => {
  const r = await buildGoogleExistingReport(
    W, "77", { objective: "sales", days: 7 },
    googlePorts({ readInputs: async () => ({ ok: false, code: "http", message: "Google said no." }) }),
  );
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.message, /no conclusion was drawn/);
});

test("Google: a failed keyword read is NOT read as 'no keywords' — it is a stated caveat", async () => {
  const r = await buildGoogleExistingReport(
    W, "77", { objective: "leads", days: 7 },
    googlePorts({
      readInputs: async () => ({
        ok: true,
        daily: dates.map((dateKey) => ({ dateKey, impressions: 500, clicks: 25, costMicros: 20_000_000, conversions: 0 })),
        keywords: null,
      }),
    }),
  );
  assert.ok(r.ok && r.report.caveats.some((c) => /Keyword figures could not be read/.test(c)));
});

test("Google: days Google returned nothing for are reported, never treated as zero spend", async () => {
  const r = await buildGoogleExistingReport(
    W, "77", { objective: "leads", days: 7 },
    googlePorts({ readInputs: async () => ({ ok: true, daily: [], keywords: [] }) }),
  );
  assert.ok(r.ok);
  if (r.ok) {
    assert.match(r.report.summary, /no figures/);
    assert.deepEqual(r.report.findings, []);
  }
});

test("Google: a campaign that is not on the connected account is not found", async () => {
  const r = await buildGoogleExistingReport(
    W, "77", { objective: "leads", days: 7 },
    googlePorts({ readCampaign: async () => ({ ok: true, campaign: null }) }),
  );
  assert.equal(r.ok === false && r.code, "not_found");
});

// ── Meta ────────────────────────────────────────────────────────────────────

const ok = <T>(value: T) => ({ ok: true as const, value });
const fail = (code: string) => ({ ok: false as const, code, classified: { code }, message: `fail ${code}.` });

const dailyRows = dates.map((d) => ({
  campaign_id: "5", campaign_name: "Camp", date_start: d, date_stop: d,
  spend: "10.00", impressions: "1000", clicks: "30",
  actions: [{ action_type: "purchase", value: "1" }],
  action_values: [{ action_type: "purchase", value: "40.00" }],
}));
const windowRow = {
  campaign_id: "5", campaign_name: "Camp", date_start: "2026-10-01", date_stop: "2026-10-07",
  spend: "70.00", impressions: "7000", reach: "3000", clicks: "210",
  actions: [{ action_type: "purchase", value: "7" }],
  action_values: [{ action_type: "purchase", value: "280.00" }],
};
const adSetRows = dates.map((d) => ({
  adset_id: "9", adset_name: "Set A", date_start: d, date_stop: d, spend: "10.00", impressions: "1000", clicks: "30",
}));

function metaPorts(over: Partial<Record<string, unknown>> = {}) {
  const calls = { summarize: 0, insights: 0 };
  const ports = {
    now: () => NOW,
    findConnection: async () => ({ accessTokenEnc: {}, adAccountId: "act_111" }),
    readStatus: async () => ok({ status: "ACTIVE", effectiveStatus: "ACTIVE", accountId: "111" }),
    readAccount: async () => ok({ currencyCode: "USD", timeZone: "UTC" }),
    readBudget: async () => ok({ dailyBudgetMinorUnits: 10_000, lifetimeBudgetMinorUnits: null, accountId: "111" }),
    readInsights: async (o: { level: string; daily: boolean }) => {
      calls.insights += 1;
      if (o.level === "adset") return ok({ rows: adSetRows, truncated: false });
      return ok({ rows: o.daily ? dailyRows : [windowRow], truncated: false });
    },
    summarize: async () => {
      calls.summarize += 1;
      return { ok: false, code: "http", message: "x" };
    },
    ...over,
  } as unknown as MetaReportPorts;
  return { ports, calls };
}

test("Meta report: the same rules fire as for a launched campaign (strong ROAS → a budget recommendation)", async () => {
  const { ports } = metaPorts();
  const r = await buildMetaExistingReport(W, "5", ports);
  assert.ok(r.ok);
  if (!r.ok) return;
  const scale = r.report.findings.find((f) => /raising the daily budget/i.test(f.title));
  assert.ok(scale, "scale-up recommendation present");
  assert.match(scale!.suggestedAction, /100\.00 → 115\.00 USD \(advice only/);
  // A target CPA is unknown, so that rule is SKIPPED with a reason.
  assert.ok(r.report.skipped.some((s) => /high cpa/i.test(s.check)));
});

test("Meta report: a campaign on a DIFFERENT ad account is refused before any insight is read", async () => {
  const { ports, calls } = metaPorts({ readStatus: async () => ok({ status: "ACTIVE", accountId: "999" }) });
  const r = await buildMetaExistingReport(W, "5", ports);
  assert.equal(r.ok === false && r.code, "account_mismatch");
  assert.equal(calls.insights, 0);
});

test("Meta report: failed daily figures produce NO report; failed secondary reads only caveat/skip", async () => {
  const none = await buildMetaExistingReport(
    W, "5", metaPorts({ readInsights: async () => fail("http") }).ports,
  );
  assert.equal(none.ok, false);

  const partial = await buildMetaExistingReport(
    W, "5",
    metaPorts({
      readInsights: async (o: { level: string; daily: boolean }) =>
        o.level === "adset" ? fail("http") : ok({ rows: o.daily ? dailyRows : [windowRow], truncated: false }),
    }).ports,
  );
  assert.ok(partial.ok);
  if (partial.ok) assert.ok(partial.report.caveats.some((c) => /did not read/.test(c)));
});

test("Meta summary: a model failure falls back to the fixed template, with a note", async () => {
  const { ports, calls } = metaPorts();
  const r = await buildMetaExistingReport(W, "5", ports);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.report.summarySource, "fixed");
    assert.match(r.report.summaryNote ?? "", /could not be generated/);
    assert.match(r.report.summary, /^From /);
  }
  assert.equal(calls.summarize, 1);
});

test("Meta summary: an AI reply with an INVENTED number is refused; a grounded one is shown", async () => {
  const invented = await buildMetaExistingReport(
    W, "5", metaPorts({ summarize: async () => ({ ok: true, value: { summary: "Meta reports 999 purchases." } }) }).ports,
  );
  assert.ok(invented.ok);
  if (invented.ok) {
    assert.equal(invented.report.summarySource, "fixed");
    assert.match(invented.report.summaryNote ?? "", /not in the facts/);
  }

  const grounded = await buildMetaExistingReport(
    W, "5", metaPorts({ summarize: async () => ({ ok: true, value: { summary: "Meta reports purchases across the week." } }) }).ports,
  );
  assert.ok(grounded.ok && grounded.report.summarySource === "ai");
});

test("Meta summary: advice wording from the model is refused (only the rules may advise)", async () => {
  const r = await buildMetaExistingReport(
    W, "5", metaPorts({ summarize: async () => ({ ok: true, value: { summary: "You should increase spend." } }) }).ports,
  );
  assert.ok(r.ok && r.report.summarySource === "fixed");
});

test("Meta: no model call when there was no delivery", async () => {
  const { ports, calls } = metaPorts({
    readInsights: async () => ok({ rows: [], truncated: false }),
  });
  const r = await buildMetaExistingReport(W, "5", ports);
  assert.ok(r.ok);
  assert.equal(calls.summarize, 0);
});

test("Meta: an ad-set-level budget is not guessed — the budget rule is skipped and the assumption stated", async () => {
  const { ports } = metaPorts({
    readBudget: async () => ok({ dailyBudgetMinorUnits: null, lifetimeBudgetMinorUnits: null, accountId: "111" }),
  });
  const r = await buildMetaExistingReport(W, "5", ports);
  assert.ok(r.ok);
  if (r.ok) {
    assert.ok(r.report.assumptions.some((a) => /not set at campaign level/.test(a)));
    assert.equal(r.report.findings.some((f) => /raising the daily budget/i.test(f.title)), false);
  }
});

// ── structure ───────────────────────────────────────────────────────────────

test("nothing is stored: the report builders and route write nothing", () => {
  for (const f of ["lib/campaigns/existing-report.ts", "app/api/campaigns/discover/report/route.ts"]) { // Phase 7: S3 path / requireWorkspace / no workspaceId prop
    const src = readFileSync(f, "utf8").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(src, /\b(save|create|insert|upsert|update|record|sync|set)[A-Z]\w*\(/);
    // The only repo either may touch is the CONNECTION config (read-only); none of
    // the repos that hold campaigns, reports, insights or recommendations.
    assert.doesNotMatch(src, /db\/models/);
    assert.doesNotMatch(src, /db\/repo\/(campaigns|meta-campaigns|reports|meta-insights|meta-recommendations|pipelines)/);
  }
});

test("the report route authorizes first, is POST-only, and requires an objective for Google", () => {
  const src = readFileSync("app/api/campaigns/discover/report/route.ts", "utf8"); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.ok(src.indexOf("await requireWorkspace(") < src.indexOf("bodySchema.safeParse")); // Phase 7: S3 path / requireWorkspace / no workspaceId prop
  assert.doesNotMatch(src, /export async function GET/);
  assert.match(src, /Choose what this campaign is for first/);
});

test("the report UI fetches on a click, never on mount, and says an objective is the user's answer", () => {
  const src = readFileSync("components/campaigns/ExistingCampaignReport.tsx", "utf8");
  assert.doesNotMatch(src, /useEffect/);
  assert.match(src, /onClick=\{run\}/);
  assert.match(src, /What is this campaign for\?/);
});

test("the summary decision is ONE implementation shared with the saved Meta analysis", () => {
  const run = readFileSync("lib/meta-ads/analysis-run.ts", "utf8");
  const report = readFileSync("lib/campaigns/existing-report.ts", "utf8");
  assert.match(run, /export async function generateSummary/);
  assert.match(run, /await generateSummary\(/);
  assert.match(report, /generateSummary\(/);
  assert.doesNotMatch(report, /checkSummaryReply/);
});
