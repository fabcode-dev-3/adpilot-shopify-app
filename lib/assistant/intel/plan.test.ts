import { test } from "node:test";
import assert from "node:assert/strict";

import { detectDate, detectWindow, planRetrieval, resolveDateSpec, MAX_RANK_LIMIT } from "./plan";
import { EMPTY_CONTEXT, type AssistantContext } from "../context";

// Phase B: the deterministic router. What a question needs — never chosen by
// the model — and, above all, which (if any) live read it triggers.

const GOOGLE: AssistantContext = { ...EMPTY_CONTEXT, platform: "google", campaign: { id: "g-1", name: "Search", status: "enabled" } };
const META: AssistantContext = { ...EMPTY_CONTEXT, platform: "meta", campaign: { id: "m-1", name: "Autumn", status: "enabled" } };

test("the questions from the brief route to the right entity, intent, metric and read", () => {
  const cases: [string, AssistantContext, Partial<ReturnType<typeof planRetrieval>>][] = [
    ["How many keywords are in this campaign?", GOOGLE, { intent: "count", entity: "keyword", liveReads: [] }],
    ["Which keywords get the most clicks?", GOOGLE, { intent: "ranking", entity: "keyword", metric: "clicks", order: "top", liveReads: ["google_keyword_metrics"] }],
    ["Which keywords need attention?", GOOGLE, { intent: "attention", entity: "keyword", liveReads: ["google_keyword_metrics"] }],
    ["Which ad group is performing best?", GOOGLE, { intent: "ranking", entity: "ad_group", liveReads: ["google_ad_group_metrics"] }],
    ["Which ads get the most impressions?", GOOGLE, { intent: "ranking", entity: "ad", metric: "impressions", liveReads: ["google_ad_metrics"] }],
    ["How is this campaign performing?", GOOGLE, { intent: "performance", entity: "campaign", liveReads: [] }],
    ["How many ad sets does this campaign have?", META, { intent: "count", entity: "ad_set", liveReads: [] }],
    ["Which ad has the most impressions?", META, { intent: "ranking", entity: "ad", metric: "impressions", liveReads: [] }],
    ["Which ad set performs better?", META, { intent: "ranking", entity: "ad_set", liveReads: [] }],
    ["How has spend trended over the last 7 days?", META, { intent: "trend", windowDays: 7, liveReads: [] }],
  ];
  for (const [question, context, expected] of cases) {
    const plan = planRetrieval(question, context);
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(plan[key as keyof typeof plan], value, `${question} → ${key}`);
  }
});

test("TARGETED: a count, a trend, advice and campaign performance never plan a live read", () => {
  for (const q of ["How many ad groups are there?", "How has it trended this month?", "What do you recommend?", "How is it doing?", "Why is it not serving?"]) {
    assert.deepEqual(planRetrieval(q, GOOGLE).liveReads, [], q);
  }
});

test("PLATFORM SEPARATION: a Google read is planned only on a Google campaign — never on Meta or at business level", () => {
  assert.deepEqual(planRetrieval("Which keywords get the most clicks?", META).liveReads, []);
  assert.deepEqual(planRetrieval("Which keywords get the most clicks?", EMPTY_CONTEXT).liveReads, []);
  assert.deepEqual(planRetrieval("Which ads get the most clicks?", META).liveReads, []);
});

test("each platform keeps its own words: 'ad group' on Meta is an ad set, 'ad set' on Google is an ad group", () => {
  assert.equal(planRetrieval("Which ad group performs best?", META).entity, "ad_set");
  assert.equal(planRetrieval("Which ad set performs best?", GOOGLE).entity, "ad_group");
  assert.equal(planRetrieval("Which ad copy is approved?", GOOGLE).entity, "campaign", "ad copy is not an ad-entity ranking");
});

test("order, limit and the lowest/cheapest words", () => {
  assert.equal(planRetrieval("Which keywords get the fewest clicks?", GOOGLE).order, "bottom");
  assert.equal(planRetrieval("Show the top 5 keywords by cost", GOOGLE).limit, 5);
  assert.equal(planRetrieval("Show the top 80 keywords", GOOGLE).limit, MAX_RANK_LIMIT, "capped");
  assert.equal(planRetrieval("Which keywords have the lowest CTR?", GOOGLE).metric, "ctr");
});

test("windows: named ones are honoured, unsupported ones are mapped and SAID, the default is 30 and not 'explicit'", () => {
  assert.deepEqual(detectWindow("clicks in the last 7 days"), { days: 7, explicit: true, note: null });
  assert.deepEqual(detectWindow("this month"), { days: 30, explicit: true, note: null });
  assert.equal(detectWindow("last 10 days").days, 14);
  assert.match(detectWindow("last 10 days").note ?? "", /nearest available window/);
  assert.equal(detectWindow("how did it do yesterday").note, null, "yesterday is a DATE now, answered from daily rows");
  assert.match(detectWindow("today").note ?? "", /ends yesterday/);
  assert.deepEqual(detectWindow("how is it doing"), { days: 30, explicit: false, note: null });
});

test("DATES: a named day is detected and resolved in the ACCOUNT's zone; a future or impossible day is refused", () => {
  assert.deepEqual(detectDate("how did it do on 2026-09-20?"), { kind: "iso", date: "2026-09-20" });
  assert.deepEqual(detectDate("what happened yesterday"), { kind: "yesterday" });
  assert.deepEqual(detectDate("spend on September 20th"), { kind: "month_day", month: 9, day: 20 });
  assert.deepEqual(detectDate("spend on 3 Sept"), { kind: "month_day", month: 9, day: 3 });
  assert.equal(detectDate("last 7 days"), null, "a range is a window, not a date");
  // 00:30 UTC on 25 Sept is still 24 Sept in Los Angeles: "yesterday" follows the account.
  const now = new Date("2026-09-25T00:30:00Z");
  assert.equal(resolveDateSpec({ kind: "yesterday" }, now, "Asia/Kolkata"), "2026-09-24");
  assert.equal(resolveDateSpec({ kind: "yesterday" }, now, "America/Los_Angeles"), "2026-09-23");
  assert.equal(resolveDateSpec({ kind: "month_day", month: 12, day: 25 }, now, "UTC"), "2025-12-25", "an unqualified future month-day is last year's");
  assert.equal(resolveDateSpec({ kind: "iso", date: "2026-09-25" }, now, "UTC"), null, "today has not finished");
  assert.equal(resolveDateSpec({ kind: "iso", date: "2026-02-30" }, now, "UTC"), null, "not a real day");
});
