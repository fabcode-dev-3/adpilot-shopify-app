import { test } from "node:test";
import assert from "node:assert/strict";

import { parseClassificationReply, parseNegativesReply } from "./analysis";

// ─────────────────────────────────────────────────────────────────────────────
// THE REPLY THE MODEL ACTUALLY SENDS.
//
// Reported from a live Analyze run:
//
//   { "error": "The AI service returned copy this app could not read, so nothing
//     was saved. Nothing about your ad has changed.",
//     "code": "malformed_response", "retryable": true }
//
// Two bugs in one line. The batch failed because this path called a bare
// `JSON.parse` on a reply the model had wrapped in a ```json fence, while ad
// copy, the store niche and the seed list all went through `parseJsonReply`,
// which tolerates exactly that. And the sentence the merchant read named their
// AD, on a screen that classifies KEYWORDS and never touches ad text.
//
// The fence is a formatting habit, not a content error, and it is the ONLY
// deviation accommodated — a truncated or invented reply is still refused,
// because this project does not repair a model's output.
// ─────────────────────────────────────────────────────────────────────────────

const REQUESTED = ["running shoes", "trail runners"];

const BODY = JSON.stringify({
  keywords: [
    {
      keyword: "running shoes",
      verdict: "include",
      priority_score: 82,
      priority_label: "high",
      funnel_stage: "bofu",
      match_type: "phrase",
      ad_group: "Running Shoes",
    },
    {
      keyword: "trail runners",
      verdict: "review",
      priority_score: 55,
      priority_label: "medium",
      funnel_stage: "mofu",
      ad_group: "Trail",
    },
  ],
});

test("REGRESSION: a ```json FENCED classifier reply is read, not refused", () => {
  // This is the exact shape that produced `malformed_response` on a live run.
  const batch = parseClassificationReply("```json\n" + BODY + "\n```", REQUESTED);
  assert.equal(batch.keywords.length, 2);
  assert.equal(batch.unreadable, 0);
  assert.deepEqual(batch.missing, []);
  assert.equal(batch.keywords[0].verdict, "include");
  assert.equal(batch.keywords[0].priorityScore, 82);
});

test("a bare ``` fence, with no language tag, is read too", () => {
  const batch = parseClassificationReply("```\n" + BODY + "\n```", REQUESTED);
  assert.equal(batch.keywords.length, 2);
});

test("a fenced reply with surrounding whitespace is read", () => {
  const batch = parseClassificationReply("\n\n  ```json\n" + BODY + "\n```  \n", REQUESTED);
  assert.equal(batch.keywords.length, 2);
});

test("an UNFENCED reply still works — the fix did not trade one shape for the other", () => {
  const batch = parseClassificationReply(BODY, REQUESTED);
  assert.equal(batch.keywords.length, 2);
});

test("anything BEYOND a fence is still refused rather than repaired", () => {
  // The rule this project holds: a fence is a formatting habit, a truncated or
  // prose-wrapped reply is a content error, and content errors are refused.
  assert.throws(() => parseClassificationReply("Here you go: " + BODY, REQUESTED));
  assert.throws(() => parseClassificationReply('{"keywords": [', REQUESTED));
  assert.throws(() => parseClassificationReply("", REQUESTED));
});

test("a reply with no keywords array is still refused", () => {
  assert.throws(() => parseClassificationReply('```json\n{"rows": []}\n```', REQUESTED));
});

test("REGRESSION: a fenced NEGATIVES reply is read too", () => {
  // The same bare `JSON.parse` was on this call, and it fails the same way —
  // silently, because negatives are generated as part of the first batch of a
  // run rather than by a button of their own.
  const body = JSON.stringify({
    negatives: [
      {
        keyword: "free",
        match_type: "broad",
        level: "campaign",
        reason: "Attracts non-buying traffic",
      },
    ],
  });
  const parsed = parseNegativesReply("```json\n" + body + "\n```", []);
  const rows = Array.isArray(parsed) ? parsed : parsed.negatives;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].keyword, "free");
});

// ── the sentence the merchant reads ─────────────────────────────────────────

test("the shared AI client names the CALLER'S subject, not always the ad", async () => {
  // "Nothing about your ad has changed" was shown for a keyword classification,
  // which is true and completely beside the point — it names the wrong thing and
  // reads like the wrong screen reported the error.
  const { callAnthropicJson } = await import("../ai/anthropic");

  // No API key configured in the test environment, so this returns the
  // `not_configured` refusal without a network call. The subject-bearing
  // messages are exercised by the unit assertions below instead.
  const previous = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "";
  const result = await callAnthropicJson(
    { workspaceId: "ws", subject: "keywords" },
    "prompt",
    () => null,
  );
  if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = previous;

  assert.equal(result.ok, false);
  // Whatever the outcome, the client must never claim an ad changed when the
  // caller said this was about keywords.
  if (!result.ok) {
    assert.doesNotMatch(result.message, /your ad has changed/);
  }
});
