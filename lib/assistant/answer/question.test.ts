import { test } from "node:test";
import { metaTest } from "../../testing/meta-test";
import assert from "node:assert/strict";

import { analyseQuestion, asksFor, wants } from "./question";
import { EMPTY_CONTEXT, type AssistantContext } from "../context";

// Deciding what a question is about — BEFORE retrieval, so the model only sees
// what it needs. The property that matters most: on a campaign page, the other
// platform is included ONLY on an explicit ask.

const meta: AssistantContext = { ...EMPTY_CONTEXT, platform: "meta", campaign: { id: "m", name: "Autumn", status: "paused" } };
const google: AssistantContext = { ...EMPTY_CONTEXT, platform: "google", campaign: { id: "g", name: "Search", status: "enabled" } };

test("on a campaign page, an ordinary question stays on THIS platform", () => {
  for (const q of ["How is this campaign doing?", "What are my keywords?", "Why was the ad rejected?", "Show my budget"]) {
    assert.equal(analyseQuestion(q, meta).crossPlatform, false, q);
    assert.equal(analyseQuestion(q, google).crossPlatform, false, q);
  }
});

metaTest("on a Meta page, naming GOOGLE is an explicit cross-platform ask — and vice versa", () => {
  assert.equal(analyseQuestion("How does this compare to my Google campaigns?", meta).crossPlatform, true);
  assert.equal(analyseQuestion("Is my Facebook ad doing better than this?", google).crossPlatform, true);
  // Naming the SAME platform is not an ask across.
  assert.equal(analyseQuestion("Is this Meta campaign working?", meta).crossPlatform, false);
  assert.equal(analyseQuestion("Is this Google campaign working?", google).crossPlatform, false);
});

test("asking across the business widens even without naming a platform", () => {
  for (const q of ["How are all my campaigns doing?", "Which platform is doing better overall?", "Compare everything"]) {
    assert.equal(analyseQuestion(q, meta).crossPlatform, true, q);
  }
});

metaTest("at workspace level, naming ONE platform narrows the facts to it", () => {
  assert.deepEqual(analyseQuestion("How are my Google Ads doing?", EMPTY_CONTEXT).platforms, { google: true, meta: false });
  assert.deepEqual(analyseQuestion("Any problems on Instagram?", EMPTY_CONTEXT).platforms, { google: false, meta: true });
  assert.deepEqual(analyseQuestion("Compare Google and Meta", EMPTY_CONTEXT).platforms, { google: true, meta: true });
  assert.deepEqual(analyseQuestion("What should I do next?", EMPTY_CONTEXT).platforms, { google: true, meta: true });
});

test("topics decide the detail; an unrecognised question gets the default set, never nothing", () => {
  const kw = analyseQuestion("Which keywords are wasting money?", google);
  assert.ok(kw.topics.has("keywords"));
  assert.ok(asksFor(kw, "keywords"));
  assert.equal(asksFor(kw, "trend"), false, "no daily series for a keyword question");

  const trend = analyseQuestion("How did clicks change over the last week?", google);
  assert.ok(asksFor(trend, "trend"));

  const vague = analyseQuestion("Tell me about it", google);
  assert.equal(vague.general, true);
  assert.ok(wants(vague, "keywords") && wants(vague, "ads"), "the default set is included for a vague question");
  assert.equal(asksFor(vague, "keywords"), false, "but heavy detail is not");
});
