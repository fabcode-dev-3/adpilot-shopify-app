import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ANALYZE_CTA_IDLE,
  ANALYZE_CTA_RUNNING,
  ETA_FLOOR_MS,
  analysisProgress,
  analyzeCtaLabel,
  describeAnalysisEstimate,
  describeAnalysisProgress,
  formatEta,
} from "./analysis-progress";
import { ANALYZE_BATCH_SIZE } from "./analyze-batch";
import { estimateAnalysis } from "./manual-keywords";

// ── formatting a duration ────────────────────────────────────────────────────

test("a run about to finish says so rather than counting down the last seconds", () => {
  // A visible 9, 8, 7 invites watching the screen instead of leaving it.
  assert.equal(formatEta(0), "< 10 sec");
  assert.equal(formatEta(ETA_FLOOR_MS - 1), "< 10 sec");
});

test("seconds below a minute, minutes and seconds above it", () => {
  assert.equal(formatEta(30_000), "~30 sec");
  assert.equal(formatEta(59_000), "~59 sec");
  assert.equal(formatEta(60_000), "~1 min");
  assert.equal(formatEta(90_000), "~1 min 30 sec");
  assert.equal(formatEta(600_000), "~10 min");
});

test("a nonsense duration renders as nothing, not as NaN", () => {
  assert.equal(formatEta(Number.NaN), "");
  assert.equal(formatEta(-1), "");
  assert.equal(formatEta(Number.POSITIVE_INFINITY), "");
});

// ── the projection ───────────────────────────────────────────────────────────

test("NO ETA before the first batch lands, because there is nothing to measure", () => {
  // With `done: 0` the fraction is zero and the projection is infinite. Showing
  // "∞", or a made-up number, would both be worse than showing the count alone.
  const p = analysisProgress({ done: 0, total: 200, elapsedMs: 5_000 });
  assert.equal(p.remainingMs, null);
  assert.equal(p.etaLabel, null);
  assert.equal(p.fraction, 0);
});

test("the projection is the run's OWN pace, not a per-keyword constant", () => {
  // 40 of 200 in 60s → 160 left at the same pace → 240s.
  const p = analysisProgress({ done: 40, total: 200, elapsedMs: 60_000 });
  assert.equal(p.remainingMs, 240_000);
  assert.equal(p.etaLabel, "~4 min");
});

test("a finished run projects nothing rather than zero", () => {
  // "We don't know" and "no time left" are different, and only one of them
  // should print a countdown.
  const p = analysisProgress({ done: 200, total: 200, elapsedMs: 300_000 });
  assert.equal(p.remainingMs, null);
  assert.equal(p.etaLabel, null);
});

test("counts are clamped, because they are read from a response this does not control", () => {
  // A `done` above `total` would otherwise project a NEGATIVE remaining time.
  const over = analysisProgress({ done: 500, total: 200, elapsedMs: 10_000 });
  assert.equal(over.done, 200);
  assert.equal(over.remainingMs, null);

  const under = analysisProgress({ done: -5, total: 200, elapsedMs: 10_000 });
  assert.equal(under.done, 0);
});

test("an empty run is not a division by zero", () => {
  const p = analysisProgress({ done: 0, total: 0, elapsedMs: 1_000 });
  assert.equal(p.fraction, 0);
  assert.equal(p.remainingMs, null);
  assert.equal(p.batchesLeft, 0);
});

// ── batches ──────────────────────────────────────────────────────────────────

test("batches left are counted at the route's OWN batch size", () => {
  // Pinned to the constant rather than to 40, so a change to the claim size
  // cannot leave the progress line quietly describing the old one.
  assert.equal(analysisProgress({ done: 0, total: ANALYZE_BATCH_SIZE, elapsedMs: 0 }).batchesLeft, 1);
  assert.equal(
    analysisProgress({ done: 0, total: ANALYZE_BATCH_SIZE * 3, elapsedMs: 0 }).batchesLeft,
    3,
  );
  // A partial batch still needs a request, so it rounds UP.
  assert.equal(
    analysisProgress({ done: 0, total: ANALYZE_BATCH_SIZE + 1, elapsedMs: 0 }).batchesLeft,
    2,
  );
});

test("batches left falls as the run proceeds, and never below zero", () => {
  const p = analysisProgress({ done: 200, total: 200, elapsedMs: 1_000 });
  assert.equal(p.batchesLeft, 0);
});

// ── the sentence ─────────────────────────────────────────────────────────────

test("the progress line carries the count, the batches and the ETA", () => {
  const line = describeAnalysisProgress(
    analysisProgress({ done: 40, total: 200, elapsedMs: 60_000 }),
  );
  assert.match(line, /40 of 200 classified/);
  assert.match(line, /4 batches left/);
  assert.match(line, /~4 min remaining/);
});

test("before the first batch it shows the count WITHOUT a fabricated ETA", () => {
  const line = describeAnalysisProgress(
    analysisProgress({ done: 0, total: 200, elapsedMs: 3_000 }),
  );
  assert.match(line, /0 of 200 classified/);
  assert.doesNotMatch(line, /remaining/);
});

test("large counts are grouped, so 1200 does not read as 12 hundred-something", () => {
  const line = describeAnalysisProgress(
    analysisProgress({ done: 1_200, total: 5_000, elapsedMs: 60_000 }),
  );
  assert.match(line, /1,200 of 5,000 classified/);
});

test("one batch left is singular", () => {
  const line = describeAnalysisProgress(
    analysisProgress({ done: 200, total: 210, elapsedMs: 60_000 }),
  );
  assert.match(line, /1 batch left/);
});

// ── the up-front estimate, which is a different thing ───────────────────────

test("the UP-FRONT estimate is a range from a rate, not a measurement", () => {
  // Shown before anything runs, when there is no pace to measure yet. Ported
  // verbatim from the reference, and pinned to its own documented examples.
  assert.equal(estimateAnalysis(50)?.label, "~1 min");
  assert.equal(estimateAnalysis(250)?.label, "2–4 min");
  // Below one keyword there is nothing to estimate, and null says so.
  assert.equal(estimateAnalysis(0), null);
  assert.equal(estimateAnalysis(-1), null);
});

test("the up-front estimate never promises less than a minute", () => {
  // Rounded, not floored: a 51-second run is "~1 min", not "0 min".
  assert.equal(estimateAnalysis(1)?.lowMinutes, 1);
});

// ── the button, and the sentence beside it ──────────────────────────────────

test("the CTA changes while a run is in flight", () => {
  // A button still reading "Analyze Keywords" mid-run is a button a merchant
  // presses again, which is the reported symptom.
  assert.equal(analyzeCtaLabel(false), ANALYZE_CTA_IDLE);
  assert.equal(analyzeCtaLabel(true), ANALYZE_CTA_RUNNING);
  assert.notEqual(ANALYZE_CTA_IDLE, ANALYZE_CTA_RUNNING);
  assert.match(ANALYZE_CTA_RUNNING, /analyzing/i);
});

test("the up-front sentence quotes the range, the count, and calls itself a guide", () => {
  const line = describeAnalysisEstimate(278);
  assert.ok(line);
  assert.match(line, /Usually about/);
  assert.match(line, /278 keywords/);
  assert.match(line, /a rough upper guide, not a deadline/);
  // And says the figure will be replaced by a measured one, so a merchant does
  // not read the range as a promise.
  assert.match(line, /recalculated from measured speed/);
});

test("the up-front sentence is singular for one keyword and absent for none", () => {
  assert.match(String(describeAnalysisEstimate(1)), /1 keyword —/);
  assert.equal(describeAnalysisEstimate(0), null);
});

test("the up-front count carries a thousands separator", () => {
  assert.match(String(describeAnalysisEstimate(2500)), /2,500 keywords/);
});

// ── the progress line a merchant reads while it runs ───────────────────────

test("progress reads as a count that moves, not a spinner", () => {
  // The reported symptom was a page that looked frozen. Before any batch lands
  // there is no measured pace, so the line states the count alone rather than
  // projecting from a zero fraction.
  const start = describeAnalysisProgress(
    analysisProgress({ done: 0, total: 278, elapsedMs: 0 }),
  );
  assert.match(start, /0 of 278 classified/);
  assert.match(start, /7 batches left/);
  assert.ok(!/remaining/.test(start), "no ETA before the first batch lands");

  const midway = describeAnalysisProgress(
    analysisProgress({ done: 200, total: 278, elapsedMs: 50_000 }),
  );
  assert.match(midway, /200 of 278 classified/);
  assert.match(midway, /2 batches left/);
  assert.match(midway, /remaining/);
});
