import { test } from "node:test";
import assert from "node:assert/strict";

import { encodeStreamEvent, extractPartialAnswer, parseStreamEvent, StreamEventDecoder } from "./stream";
import { stableStreamingText } from "./ui";
import { AnthropicSseDecoder } from "../ai/anthropic";

// Streaming: the wire protocol, the preview extractor, and the provider's SSE.

test("the answer is extracted from PARTIAL JSON as it arrives; a half-received escape is held back", () => {
  assert.deepEqual(extractPartialAnswer('{"answ'), { text: "", complete: false });
  assert.deepEqual(extractPartialAnswer('{"answer": "Spent 500'), { text: "Spent 500", complete: false });
  assert.deepEqual(extractPartialAnswer('{"answer": "a\\nb \\"q\\" \\u00e9'), { text: 'a\nb "q" é', complete: false });
  assert.deepEqual(extractPartialAnswer('{"answer": "x \\u00'), { text: "x ", complete: false }, "partial \\u held back");
  assert.deepEqual(extractPartialAnswer('{"answer": "x \\'), { text: "x ", complete: false }, "partial escape held back");
  assert.deepEqual(extractPartialAnswer('{"answer": "done", "action": null}'), { text: "done", complete: true });
});

test("NDJSON: split lines are joined, junk is dropped, and an out-of-order or replayed seq is ignored", () => {
  const d = new StreamEventDecoder();
  const a = encodeStreamEvent({ type: "delta", text: "Hel", seq: 0 });
  const b = encodeStreamEvent({ type: "delta", text: "lo", seq: 1 });
  const events = [...d.push(a.slice(0, 7)), ...d.push(a.slice(7) + "not json\n" + b), ...d.push(encodeStreamEvent({ type: "delta", text: "X", seq: 1 }))];
  assert.deepEqual(events.map((e) => (e.type === "delta" ? e.text : e.type)), ["Hel", "lo"]);
  assert.equal(parseStreamEvent('{"type":"exec","seq":9}'), null, "unknown types are not guessed at");
});

test("a streaming table is held back until its separator row arrives — raw pipes never flash", () => {
  assert.equal(stableStreamingText("Leader: x.\n\n| # | Keyword |"), "Leader: x.\n");
  assert.equal(stableStreamingText("Leader.\n| # | Keyword |\n| --- | --- |\n| 1 | shoes"), "Leader.\n| # | Keyword |\n| --- | --- |");
  assert.equal(stableStreamingText("plain text"), "plain text");
});

// ── the provider's server-sent events ───────────────────────────────────────

const sse = (obj: object) => `event: x\ndata: ${JSON.stringify(obj)}\n\n`;

test("SSE: text deltas across chunk boundaries, a clean end, and nothing else is kept", () => {
  const d = new AnthropicSseDecoder();
  const stream =
    sse({ type: "message_start", message: { id: "msg_secret", usage: { input_tokens: 9 } } }) +
    sse({ type: "content_block_delta", delta: { type: "text_delta", text: '{"answer": "Hi' } }) +
    sse({ type: "content_block_delta", delta: { type: "text_delta", text: ' there"}' } }) +
    sse({ type: "message_delta", delta: { stop_reason: "end_turn" } }) +
    sse({ type: "message_stop" });
  const deltas = [...d.push(stream.slice(0, 50)), ...d.push(stream.slice(50))];
  assert.equal(deltas.join(""), '{"answer": "Hi there"}');
  assert.equal(d.text, '{"answer": "Hi there"}');
  assert.equal(d.stopReason, "end_turn");
  assert.equal(d.ended, true);
  assert.equal(d.errored, false);
});

test("SSE: a truncated or errored stream is recorded as such (the door then refuses it)", () => {
  const cut = new AnthropicSseDecoder();
  cut.push(sse({ type: "content_block_delta", delta: { type: "text_delta", text: '{"answer": "par' } }));
  assert.equal(cut.ended, false, "no message_stop → incomplete");
  const capped = new AnthropicSseDecoder();
  capped.push(sse({ type: "message_delta", delta: { stop_reason: "max_tokens" } }) + sse({ type: "message_stop" }));
  assert.equal(capped.stopReason, "max_tokens");
  const err = new AnthropicSseDecoder();
  err.push(sse({ type: "error", error: { type: "overloaded_error" } }));
  assert.equal(err.errored, true);
});
