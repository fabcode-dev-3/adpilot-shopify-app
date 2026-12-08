import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildFactSheet,
  buildSummaryPrompt,
  checkSummaryReply,
  fallbackSummary,
  SUMMARY_SYSTEM_PROMPT,
  type FactSheet,
} from "./analysis-summary";
import { runMetaCampaignAnalysis, type AnalysisRunPorts } from "./analysis-run";
import type { MetaStatsView } from "./stats-view";

// ─────────────────────────────────────────────────────────────────────────────
// THE AI BOUNDARY: a fixed fact sheet in, prose out — no invented number, no
// advice, and never a recommendation. Enforced on the reply.
// ─────────────────────────────────────────────────────────────────────────────

function view(over: Partial<MetaStatsView> = {}): MetaStatsView {
  return {
    state: "ready",
    days: 7,
    since: "2026-09-18",
    until: "2026-09-24",
    currencyCode: "INR",
    timeZone: "Asia/Kolkata",
    fetchedAt: "2026-09-24T10:00:00.000Z",
    attemptedAt: "2026-09-24T10:00:00.000Z",
    stale: false,
    partial: [],
    lastRefreshFailed: false,
    noDelivery: false,
    reachAvailable: true,
    effectiveStatus: "ACTIVE",
    tiles: [
      { key: "spend", label: "Spend", value: 1_234_560_000, kind: "money", reason: null },
      { key: "impressions", label: "Impressions", value: 45_000, kind: "count", reason: null },
      { key: "clicks", label: "Clicks", value: 900, kind: "count", reason: null },
      { key: "ctr", label: "CTR", value: 0.02, kind: "percent", reason: null },
      { key: "conversions", label: "Conversions", value: 12, kind: "count", reason: null },
      { key: "reach", label: "Reach", value: null, kind: "count", reason: "not read" },
    ],
    trend: [],
    adSets: [],
    ads: [],
    ...over,
  };
}

const NO_ANALYSIS = { window: { days: 7, since: null, until: null }, caveats: [], recommendations: [], skipped: [], indicators: [] };

function sheet(): FactSheet {
  return buildFactSheet(view(), NO_ANALYSIS);
}

test("THE FACT SHEET holds only the saved view's values — an absent metric is left out, not zeroed", () => {
  const s = sheet();
  assert.deepEqual(s.facts, [
    { label: "Spend", value: "1234.56" },
    { label: "Impressions", value: "45000" },
    { label: "Clicks", value: "900" },
    { label: "CTR", value: "2.00%" },
    { label: "Conversions", value: "12" },
  ]);
  const prompt = buildSummaryPrompt(s);
  assert.doesNotMatch(prompt, /Reach/);
  assert.match(SUMMARY_SYSTEM_PROMPT, /ONLY the facts provided/);
  assert.match(SUMMARY_SYSTEM_PROMPT, /Do not give advice or recommend/);
});

test("A reply using only the sheet's numbers is accepted", () => {
  const ok = checkSummaryReply(
    { summary: "From 2026-09-18 to 2026-09-24 the campaign spent 1234.56 INR for 45,000 impressions and 900 clicks, a 2.00% click-through. Meta reports 12 conversions." },
    sheet(),
  );
  assert.equal(ok.ok, true);
});

test("AN INVENTED NUMBER IS REFUSED", () => {
  const bad = checkSummaryReply({ summary: "The campaign spent 1234.56 INR and reached 30,000 people." }, sheet());
  assert.equal(bad.ok, false);
  assert.match(!bad.ok ? bad.reason : "", /30,000/);
  const derived = checkSummaryReply({ summary: "Each conversion cost about 102.88 INR." }, sheet());
  assert.equal(derived.ok, false, "a number the model worked out itself is still not a fact");
});

test("ADVICE IS REFUSED — only the rules may recommend", () => {
  for (const summary of [
    "You should raise the budget.",
    "We recommend testing new creative.",
    "Consider pausing the campaign.",
    "It may be worth scaling this up.",
  ]) {
    assert.equal(checkSummaryReply({ summary }, sheet()).ok, false, summary);
  }
  assert.equal(checkSummaryReply({ summary: "" }, sheet()).ok, false);
  assert.equal(checkSummaryReply({ nope: "x" }, sheet()).ok, false);
  assert.equal(checkSummaryReply({ summary: "x".repeat(800) }, sheet()).ok, false);
});

test("THE FALLBACK is built from the same sheet and passes the same check", () => {
  const s = sheet();
  const text = fallbackSummary(s);
  assert.equal(checkSummaryReply({ summary: text }, s).ok, true, text);
  assert.match(text, /12 Meta-reported conversions/);
});

// ── the run ────────────────────────────────────────────────────────────────

const CAMPAIGN = { _id: "camp-1", metaPipelineId: "mp-1", budgetDailyMinorUnits: 20000, currencyCode: "INR" };

function harness(opts: { reply?: unknown; aiFails?: boolean; previousFingerprint?: string; v?: MetaStatsView } = {}) {
  const calls = { summarize: 0, synced: [] as unknown[], saved: [] as Record<string, unknown>[] };
  const ports: AnalysisRunPorts = {
    now: () => new Date("2026-09-24T10:00:00Z"),
    loadView: async () => ({ campaign: CAMPAIGN as never, view: opts.v ?? view() }),
    findPrevious: async () =>
      opts.previousFingerprint
        ? ({ factsFingerprint: opts.previousFingerprint, summary: "Earlier summary.", summarySource: "ai" } as never)
        : null,
    syncRecommendations: async (_ws, input) => {
      calls.synced.push(input.generated);
      return { inserted: 0, superseded: 0 };
    },
    saveAnalysis: async (_ws, _id, value) => {
      calls.saved.push(value as Record<string, unknown>);
      return null;
    },
    summarize: async () => {
      calls.summarize += 1;
      if (opts.aiFails) return { ok: false, code: "network", message: "down", retryable: true } as never;
      return { ok: true, value: opts.reply ?? { summary: "Meta reports 12 conversions from 900 clicks." } };
    },
  };
  return { ports, calls };
}

test("THE RUN: a valid reply is stored as the AI summary", () => {
  return (async () => {
    const { ports, calls } = harness();
    await runMetaCampaignAnalysis("ws-a", "camp-1", ports);
    assert.equal(calls.summarize, 1);
    assert.equal(calls.saved[0].summarySource, "ai");
  })();
});

test("AN INVENTED NUMBER from the model → the fixed summary is stored, with the reason", () => {
  return (async () => {
    const { ports, calls } = harness({ reply: { summary: "Meta reports 99 conversions." } });
    await runMetaCampaignAnalysis("ws-a", "camp-1", ports);
    assert.equal(calls.saved[0].summarySource, "fallback");
    assert.match(String(calls.saved[0].summaryNote), /number \(99\) not in the facts/);
  })();
});

test("THE MODEL CANNOT CREATE A RECOMMENDATION — recommendations come from the rules alone", () => {
  return (async () => {
    const withRecs = harness({
      reply: { summary: "Meta reports 12 conversions.", recommendations: [{ title: "Double the budget" }] },
    });
    await runMetaCampaignAnalysis("ws-a", "camp-1", withRecs.ports);
    const withoutAi = harness({ aiFails: true });
    await runMetaCampaignAnalysis("ws-a", "camp-1", withoutAi.ports);
    // The same recommendations are synced whatever the model said, or whether it answered at all.
    assert.deepEqual(withRecs.calls.synced, withoutAi.calls.synced);
    assert.ok(!JSON.stringify(withRecs.calls.synced).includes("Double the budget"));
  })();
});

test("an AI failure falls back; an UNCHANGED fact sheet reuses the summary; NO DELIVERY never calls the model", () => {
  return (async () => {
    const failed = harness({ aiFails: true });
    await runMetaCampaignAnalysis("ws-a", "camp-1", failed.ports);
    assert.equal(failed.calls.saved[0].summarySource, "fallback");

    const first = harness();
    await runMetaCampaignAnalysis("ws-a", "camp-1", first.ports);
    const fingerprint = String(first.calls.saved[0].factsFingerprint);
    const again = harness({ previousFingerprint: fingerprint });
    await runMetaCampaignAnalysis("ws-a", "camp-1", again.ports);
    assert.equal(again.calls.summarize, 0, "the same facts are not paid for twice");
    assert.equal(again.calls.saved[0].summary, "Earlier summary.");

    const quiet = harness({ v: view({ noDelivery: true, tiles: [] }) });
    await runMetaCampaignAnalysis("ws-a", "camp-1", quiet.ports);
    assert.equal(quiet.calls.summarize, 0);
  })();
});
