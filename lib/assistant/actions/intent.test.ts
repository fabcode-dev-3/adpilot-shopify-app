import { test } from "node:test";
import { metaTest } from "../../testing/meta-test";
import assert from "node:assert/strict";

import {
  ACTION_SYSTEM_PROMPT,
  ACTION_TYPES,
  ACTION_PLATFORM,
  actionPromptIsComplete,
  detectActionIntent,
  modelActionSchema,
  parseModelAction,
} from "./intent";
import { ANSWER_SYSTEM_PROMPT } from "../answer/prompt";

// Phase 4, the pure half: what counts as a DIRECT request, and the exact shape
// the model may propose. Nothing here touches a database or a platform.

// ── the detector: the user's own words ─────────────────────────────────────

metaTest("a DIRECT request is detected, and its kind read from the user's words", () => {
  const cases: [string, string[]][] = [
    ["Pause this campaign", ["pause"]],
    ["please pause it", ["pause"]],
    ["Can you turn it off?", ["pause"]],
    ["resume the campaign", ["resume"]],
    ["unpause it please", ["resume"]],
    ["Could you set the daily budget to 600?", ["budget"]],
    ["increase the budget to 750.50", ["budget"]],
    ["apply the budget recommendation", ["apply_recommendation"]],
    ["Delete this campaign", ["other"]],
  ];
  for (const [question, kinds] of cases) {
    const intent = detectActionIntent(question);
    assert.equal(intent.requested, true, `not seen as a request: ${question}`);
    assert.deepEqual([...intent.kinds].sort(), kinds, question);
  }
});

test("READ-ONLY questions — including ones that mention actions — are NOT requests", () => {
  for (const question of [
    "How is this campaign doing?",
    "Should I pause this campaign?",
    "Why did it stop delivering?",
    "What changed this week?",
    "Is it paused?",
    "What would happen if I increase the budget?",
    "How do I apply a recommendation?",
    "What does the recommendation say?",
  ]) {
    assert.equal(detectActionIntent(question).requested, false, `treated as a request: ${question}`);
  }
});

metaTest("'pause or resume' is BOTH kinds, so neither can be proposed unambiguously", () => {
  const intent = detectActionIntent("pause it or resume it, whichever");
  assert.ok(intent.kinds.has("pause") && intent.kinds.has("resume"));
});

// ── the proposal schema ─────────────────────────────────────────────────────

test("the model's action is TYPE (+ an amount) only: a target, an id or any other key is refused", () => {
  assert.ok(modelActionSchema.safeParse({ type: "meta_pause_campaign" }).success);
  assert.ok(modelActionSchema.safeParse({ type: "meta_set_daily_budget", dailyBudget: "600" }).success);
  assert.ok(modelActionSchema.safeParse({ type: "unsupported" }).success);
  for (const bad of [
    { type: "meta_pause_campaign", campaignId: "m-camp-b" },
    { type: "meta_pause_campaign", workspaceId: "ws-beta" },
    { type: "google_pause_campaign" },
    { type: "meta_delete_campaign" },
    { type: "meta_set_daily_budget", dailyBudget: "" },
    { type: "meta_set_daily_budget", dailyBudget: "9".repeat(21) },
    {},
  ]) {
    assert.equal(modelActionSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
});

test("parseModelAction: absent/null is none, a valid one is an action, anything else is malformed", () => {
  assert.deepEqual(parseModelAction({ answer: "x" }), { kind: "none" });
  assert.deepEqual(parseModelAction({ answer: "x", action: null }), { kind: "none" });
  assert.deepEqual(parseModelAction("not an object"), { kind: "none" });
  assert.deepEqual(parseModelAction({ action: { type: "meta_resume_campaign" } }), {
    kind: "action",
    action: { type: "meta_resume_campaign" },
  });
  assert.deepEqual(parseModelAction({ action: { type: "meta_resume_campaign", campaignId: "x" } }), { kind: "malformed" });
  assert.deepEqual(parseModelAction({ action: "pause" }), { kind: "malformed" });
});

test("every supported action is a META action: there is no Google action type", () => {
  assert.ok(ACTION_TYPES.length > 0);
  for (const type of ACTION_TYPES) {
    assert.equal(ACTION_PLATFORM[type], "meta");
    assert.match(type, /^meta_/);
  }
});

// ── the prompts ─────────────────────────────────────────────────────────────

test("the action prompt swaps rule 6 and the reply shape; Phase 3's read-only prompt is unchanged", () => {
  assert.ok(actionPromptIsComplete(), "a swap did not land — Phase 3's prompt text changed");
  assert.match(ANSWER_SYSTEM_PROMPT, /6\. You are read-only\./);
  assert.match(ANSWER_SYSTEM_PROMPT, /Reply with JSON only: \{"answer": "\.\.\."\}$/);
  assert.doesNotMatch(ANSWER_SYSTEM_PROMPT, /meta_pause_campaign/);
  assert.match(ACTION_SYSTEM_PROMPT, /never say or imply that anything was changed/);
  assert.match(ACTION_SYSTEM_PROMPT, /"unsupported": .*Google Ads/);
  // Every other hard rule survives.
  for (const n of [1, 2, 3, 4, 5, 7, 8, 9, 10]) assert.match(ACTION_SYSTEM_PROMPT, new RegExp(`\\n${n}\\. `));
});
