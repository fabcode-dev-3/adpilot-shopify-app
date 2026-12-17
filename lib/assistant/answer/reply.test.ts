import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { parseAssistantReply, ReplyUnreadable } from "./reply";
import { parseJsonReply } from "../../ai/anthropic";

// ─────────────────────────────────────────────────────────────────────────────
// THE ASSISTANT'S REPLY PARSER. The first three cases are the model's own
// output, captured verbatim from the live model on 2026-09-25 for the turns
// that reached users as "could not read" — kept exactly, fence and all.
// ─────────────────────────────────────────────────────────────────────────────

const ROOT = join(import.meta.dirname, "..", "..", "..");
const source = (rel: string) =>
  readFileSync(join(ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");

const CAPTURED_AD_SET_COUNT =
  '```json\n{\n  "answer": "AutoAds AI does not have ad set data for your Meta campaigns in this report. The facts show only that your Meta campaign "Test-meta" exists and is paused, but do not include a breakdown of ad sets within it.\\n\\nSource: Meta campaigns data as of 2026-09-25 (last confirmed 2026-09-24)."\n}\n```';
const CAPTURED_WHICH_IS_LIVE =
  '```json\n{\n  "answer": "Neither your Google Ads nor Meta campaigns are live right now; both are paused as of their last confirmed status.\\n\\n**Google Ads:**\\n- "Testing-SAAS" — paused (confirmed 2026-09-25)\\n\\n**Meta:**\\n- "Test-meta" — paused (confirmed 2026-09-24)\\n\\nSource: Google Ads and Meta campaigns data as of 2026-09-25."\n}\n```';
const CAPTURED_COMPARISON_VALID =
  '```json\n{\n  "answer": "You have 1 Google Ads campaign and 1 Meta campaign, both currently paused.\\n\\n| Metric | Google Ads | Meta |\\n| --- | --- | --- |\\n| Campaign name | Testing-SAAS | Test-meta |\\n\\nYour Meta campaign build \\"Test-meta\\" failed to launch."\n}\n```';

const answerOf = (text: string) => (parseAssistantReply(text) as { answer: string }).answer;

test("THE BUG: the shared strict parser rejects the captured replies — the reason users saw 'could not read'", () => {
  assert.throws(() => parseJsonReply(CAPTURED_AD_SET_COUNT));
  assert.throws(() => parseJsonReply(CAPTURED_WHICH_IS_LIVE));
});

test("a captured reply with unescaped quotes is read exactly as the model wrote it", () => {
  const answer = answerOf(CAPTURED_AD_SET_COUNT);
  assert.match(answer, /^AutoAds AI does not have ad set data/);
  assert.ok(answer.includes('your Meta campaign "Test-meta" exists'), "the quotes are kept");
  assert.ok(answer.includes("\n\nSource: Meta campaigns data as of 2026-09-25"), "escaped newlines are decoded");
  assert.ok(!answer.includes("```") && !answer.includes('"answer"'), "no envelope leaks into the answer");

  const live = answerOf(CAPTURED_WHICH_IS_LIVE);
  assert.ok(live.includes('- "Testing-SAAS" — paused'));
  assert.ok(live.includes("**Meta:**\n- "));
});

test("valid JSON is read exactly as before — including an escaped quote and a table", () => {
  const answer = answerOf(CAPTURED_COMPARISON_VALID);
  assert.ok(answer.includes('build "Test-meta" failed'));
  assert.ok(answer.includes("| --- | --- | --- |"));
  // An action reply (two keys) still comes back whole, for `parseModelAction`.
  assert.deepEqual(parseAssistantReply('{"answer":"ok","action":{"type":"meta_pause_campaign"}}'), {
    answer: "ok",
    action: { type: "meta_pause_campaign" },
  });
  assert.deepEqual(parseAssistantReply('```\n{"answer":"fenced without a language"}\n```'), { answer: "fenced without a language" });
});

test("a plain-text reply with no envelope is the answer itself", () => {
  assert.deepEqual(parseAssistantReply('You have 1 Meta campaign: "Test-meta".'), { answer: 'You have 1 Meta campaign: "Test-meta".' });
});

test("JSON escapes are decoded; an unknown backslash is kept", () => {
  assert.equal(answerOf('{"answer": "tab\\there \\u00e9 \\\\ \\/ "q" \\x"}'), 'tab\there é \\ / "q" \\x');
});

test("genuinely unreadable replies are refused, each with its own reason", () => {
  const reason = (text: string) => {
    try {
      parseAssistantReply(text);
      return "parsed";
    } catch (err) {
      assert.ok(err instanceof ReplyUnreadable);
      return err.reasonCode;
    }
  };
  assert.equal(reason(""), "empty_reply");
  assert.equal(reason("```json\n```"), "empty_reply");
  assert.equal(reason('{"answer": "cut off mid-sent'), "json_syntax", "truncated");
  assert.equal(reason('{"text": "wrong key"} trailing'), "json_syntax");
  assert.equal(reason('["an", "array"]'), "not_an_object");
  assert.equal(reason('"just a string"'.replace(/^"/, "[")), "not_an_object");
  // Two members around an unescaped quote: the boundary cannot be known, so it is NOT guessed.
  assert.equal(reason('{"answer": "He said "hi"", "action": {"type": "meta_pause_campaign"}}'), "json_ambiguous_keys");
});

test("the reason code carries no reply text", () => {
  try {
    parseAssistantReply('{"answer": "secret figure 4242 cut');
  } catch (err) {
    assert.equal((err as Error).message, "json_syntax");
    assert.doesNotMatch(String((err as Error).message), /4242|secret/);
  }
});

// ── wiring ──────────────────────────────────────────────────────────────────

test("both production model ports read replies with the Assistant parser", () => {
  const model = source("lib/assistant/answer/model.ts");
  assert.equal(model.match(/parseAssistantReply,/g)?.length, 2, "plain AND streaming");
  assert.doesNotMatch(model, /parseJsonReply/);
});

test("the door records a fixed reason for every unreadable reply, never the parser's message", () => {
  const door = source("lib/ai/anthropic.ts");
  assert.match(door, /reason: typeof code === "string" \? code : "parse_failed"/);
  assert.match(door, /reason: "truncated_at_max_tokens"/);
  assert.match(door, /reason: "no_text_block"/);
  assert.match(door, /reason: decoder\.errored \? "stream_error" : "stream_incomplete"/);
  assert.doesNotMatch(door, /reason: \(?err as Error\)?\.message/);
});

test("the server log says why a reply failed, and never includes the reply or the question", () => {
  const flow = source("lib/assistant/conversations.ts");
  const warns = flow.match(/console\.warn\([^;]*\);/g) ?? [];
  assert.ok(warns.some((w) => /model reply not usable: \$\{result\.code\}/.test(w) && /result\.reason/.test(w)));
  assert.ok(warns.some((w) => /refused by the checker/.test(w)));
  for (const w of warns) {
    // Only what is INTERPOLATED counts; the fixed wording may say "answer".
    const values = (w.match(/\$\{[^}]*\}/g) ?? []).join(" ");
    assert.doesNotMatch(values, /content|result\.value|prompt|question|\banswer\b/, w);
  }
});

test("the checker still runs on every reply the parser reads", () => {
  const flow = source("lib/assistant/conversations.ts");
  assert.match(flow, /const checked = checkAnswer\(result\.value, \{/);
});
