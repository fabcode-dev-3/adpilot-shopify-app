import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  ANALYZE_MAX_OUTPUT_TOKENS,
  CLASSIFIER_EFFORT,
  CLASSIFIER_TIMEOUT_MS,
} from "./analysis";
import { ANTHROPIC_REQUEST_TIMEOUT_MS } from "../ai/anthropic";

// ─────────────────────────────────────────────────────────────────────────────
// A BATCH IS NOT KILLED BY THIS APP'S OWN STOPWATCH.
//
// The shared client's 60-second abort is sized for a single ad's copy. A
// classification batch is forty keywords against a 32,000-token ceiling, and the
// reference measured that exact call at 51s on `low` effort, 87s on `medium` and
// 125s on the model's default. The merchant saw "the AI service took too long to
// answer" — our own timeout, reported as an outage at Anthropic.
// ─────────────────────────────────────────────────────────────────────────────

/** The reference's measured wall clock for one 40-keyword batch. */
const MEASURED = { low: 51_000, medium: 87_000, high: 125_000 } as const;

const ANALYSIS = readFileSync(new URL("./analysis.ts", import.meta.url), "utf8");
const CLIENT = readFileSync(new URL("../ai/anthropic.ts", import.meta.url), "utf8");
const ROUTE = readFileSync(
  new URL(
    "../../app/api/pipelines/[pipelineId]/keywords/analyze/route.ts",
    import.meta.url,
  ),
  "utf8",
);

/** Source with comments stripped — a scanner must not match its own explanation. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

// ── 1. the reported failure ─────────────────────────────────────────────────

test("THE REPORTED BUG: the shared default aborts a batch at the effort we were sending", () => {
  // The SaaS sent NO effort, so the model ran its default — the setting the
  // reference measured at 125s. The ad-sized 60s abort lands in the middle of
  // it, which is the "took too long to answer" the merchant saw.
  assert.ok(
    ANTHROPIC_REQUEST_TIMEOUT_MS < MEASURED.high,
    "the ad-sized default aborts a default-effort batch mid-call",
  );
  assert.ok(ANTHROPIC_REQUEST_TIMEOUT_MS < MEASURED.medium);

  // And even the FAST path had almost nothing to spare: 60s against a measured
  // 51s is under 20% headroom, on one measurement, on other hardware. A batch
  // was never reliably going to fit in the ad-sized budget.
  assert.ok(
    ANTHROPIC_REQUEST_TIMEOUT_MS < MEASURED.low * 1.2,
    "the default left no usable margin even at low effort",
  );
});

test("the classifier's timeout clears the measured worst case, with headroom", () => {
  assert.ok(
    CLASSIFIER_TIMEOUT_MS > MEASURED.high,
    `must exceed the ${MEASURED.high}ms the reference measured on default effort`,
  );
  // Not merely scraping past it — a batch that lands at the worst case must not
  // be a coin flip.
  assert.ok(CLASSIFIER_TIMEOUT_MS >= MEASURED.high * 1.4);
});

test("the classifier asks for a longer timeout than the shared default", () => {
  assert.ok(CLASSIFIER_TIMEOUT_MS > ANTHROPIC_REQUEST_TIMEOUT_MS);
  assert.match(code(ANALYSIS), /timeoutMs:\s*CLASSIFIER_TIMEOUT_MS/);
});

test("the effort setting is the reference's, and it is the latency fix", () => {
  // `low` measured identical verdicts to `medium` for 40% less wall clock, and
  // the model's default is what produced the 125s truncating call.
  assert.equal(CLASSIFIER_EFFORT, "low");
  assert.match(code(ANALYSIS), /effort:\s*CLASSIFIER_EFFORT/);
});

test("the output ceiling is unchanged — the classifier itself was not touched", () => {
  assert.equal(ANALYZE_MAX_OUTPUT_TOKENS, 32_000);
});

// ── the client stays the default for everyone else ──────────────────────────

test("the client still defaults to the ad-sized timeout, so no other caller moved", () => {
  const stripped = code(CLIENT);
  assert.match(stripped, /options\.timeoutMs\s*\?\?\s*ANTHROPIC_REQUEST_TIMEOUT_MS/);
  assert.match(stripped, /AbortSignal\.timeout\(timeoutMs\)/);
});

test("effort is only sent when a caller asked, so other request bodies are unchanged", () => {
  // The condition GAINED a second half — the model must also accept the
  // parameter — because `output_config.effort` is a measured 400 on Haiku
  // rather than a politely ignored field. A caller that asks for no effort
  // still sends no `output_config`, which is what this test has always been
  // about; `lib/ai/model.test.ts` owns the capability half.
  assert.match(
    code(CLIENT),
    /options\.effort && modelSupportsEffort\(model\)\s*\?\s*\{\s*output_config:/,
    "output_config must be conditional, not always present",
  );
});

test("only the classifier opts in — negatives and the rest keep the defaults", () => {
  const stripped = code(ANALYSIS);
  assert.equal((stripped.match(/timeoutMs:/g) ?? []).length, 1);
  assert.equal((stripped.match(/effort:/g) ?? []).length, 1);

  const negatives = stripped.split("export async function suggestNegatives")[1] ?? "";
  assert.ok(!/timeoutMs|effort:/.test(negatives));
});

// ── the request must outlive the client, not the other way round ────────────

test("the route's own budget exceeds the client timeout, so WE abort first", () => {
  // If the platform kills the function first there is no JSON body at all, and
  // the loop reads that as a crashed route rather than a batch to retry.
  const match = code(ROUTE).match(/export const maxDuration\s*=\s*(\d+)/);
  assert.ok(match, "the analyze route must declare a duration budget");

  const routeMs = Number(match[1]) * 1_000;
  assert.ok(
    routeMs > CLASSIFIER_TIMEOUT_MS,
    `route budget ${routeMs}ms must exceed the client's ${CLASSIFIER_TIMEOUT_MS}ms`,
  );
});

// ── batching and incremental saving are untouched ───────────────────────────

test("the batch size and the claim-per-request shape are unchanged", () => {
  const stripped = code(ROUTE);
  // One claim of ANALYZE_BATCH_SIZE per request, still saved before returning —
  // the timeout fix must not have turned the loop into one long call.
  assert.match(stripped, /claimKeywordsForAnalysis\(\s*id,\s*pipelineId,\s*ANALYZE_BATCH_SIZE/);
  assert.match(stripped, /applyClassification\(/);
});

test("a refused batch still releases its claim rather than stranding the rows", () => {
  // The rows must go back to unclassified so a retry picks them up; writing a
  // verdict here is what stranded 40 keywords permanently once before.
  assert.match(code(ROUTE), /releaseStaleClaims\(id,\s*pipelineId,\s*0\)/);
});
