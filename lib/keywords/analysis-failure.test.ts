import assert from "node:assert/strict";
import { test } from "node:test";

import { analysisStalledFailure, readAnalysisFailure } from "./analysis-failure";

// The exact shape the analyze route answers a refused batch with, and the exact
// sentence `lib/queue/cost.ts` builds. Copied rather than imported so a change
// to either is a failing test rather than a silently-agreeing one.
const COST_CEILING_MESSAGE =
  "This workspace has reached its daily usage ceiling of $5.00 (estimated, from a " +
  "configured price list — not a bill). The request was refused rather than run: " +
  "nothing was changed, no partial result was produced, and work already in progress " +
  "is unaffected. The daily ceiling resets at the start of the next day (UTC).";

const COST_CEILING_BODY = {
  error: COST_CEILING_MESSAGE,
  code: "cost_ceiling",
  retryable: false,
};

// ── the reported case ───────────────────────────────────────────────────────

test("a cost ceiling is named as a usage limit, not a generic failure", () => {
  const failure = readAnalysisFailure({ status: 402, body: COST_CEILING_BODY });

  assert.equal(failure.code, "cost_ceiling");
  assert.equal(failure.title, "Daily usage limit reached");
  assert.notEqual(failure.title, "That did not work");
});

test("the server's own financial sentence is passed through VERBATIM", () => {
  const failure = readAnalysisFailure({ status: 402, body: COST_CEILING_BODY });

  // The figure, the reset window and the "not a bill" qualifier are the cost
  // ledger's to word. Restating any of it here would be a second copy.
  assert.equal(failure.message, COST_CEILING_MESSAGE);
  const notes = failure.notes.join(" ");
  assert.ok(!notes.includes("$5.00"), "the amount must not be restated");
  assert.ok(!notes.includes("UTC"), "the reset window must not be restated");
});

test("a cost ceiling states the one fact the server's sentence cannot: it is not Google Ads", () => {
  const failure = readAnalysisFailure({ status: 402, body: COST_CEILING_BODY });
  const notes = failure.notes.join(" ");

  assert.match(notes, /not a problem with Google Ads/i);
  assert.match(notes, /nothing is wrong with your ad account/i);
});

test("the banner carries every fact the merchant needs, across message and notes", () => {
  const failure = readAnalysisFailure({ status: 402, body: COST_CEILING_BODY });
  const shown = `${failure.message} ${failure.notes.join(" ")}`;

  assert.match(shown, /daily usage ceiling of \$5\.00/i);
  assert.match(shown, /refused rather than run/i);
  assert.match(shown, /no partial result was produced/i);
  assert.match(shown, /work already in progress is unaffected/i);
  assert.match(shown, /resets at the start of the next day \(UTC\)/i);
  assert.match(shown, /not a problem with Google Ads/i);
});

// ── retryable = false must not invite a retry ───────────────────────────────

test("retryable:false offers no retry action and says a retry would not help", () => {
  const failure = readAnalysisFailure({ status: 402, body: COST_CEILING_BODY });

  assert.equal(failure.retryable, false);
  assert.equal(failure.canRetry, false);
  assert.match(failure.notes.join(" "), /same answer/i);
});

test("a configuration refusal is non-retryable too", () => {
  const failure = readAnalysisFailure({
    status: 503,
    body: { error: "No API key is configured.", code: "not_configured", retryable: false },
  });

  assert.equal(failure.canRetry, false);
  assert.equal(failure.title, "The keyword analyzer is not set up");
});

// ── retryable failures keep a retry ─────────────────────────────────────────

test("a transient network failure keeps a retry action", () => {
  const failure = readAnalysisFailure({
    status: 503,
    body: { error: "The AI service could not be reached.", code: "network", retryable: true },
  });

  assert.equal(failure.canRetry, true);
  assert.ok(
    !failure.notes.some((note) => /same answer/i.test(note)),
    "a retryable failure must not say a retry is pointless",
  );
});

test("a local rate limit is retryable and named as such", () => {
  const failure = readAnalysisFailure({
    status: 503,
    body: { error: "Too many requests.", code: "rate_limited_locally", retryable: true },
  });

  assert.equal(failure.canRetry, true);
  assert.equal(failure.title, "Too many analysis requests just now");
});

// ── partial work is never reported as lost ──────────────────────────────────

test("completed batches are reported as kept when the run had classified some", () => {
  const failure = readAnalysisFailure({
    status: 402,
    body: COST_CEILING_BODY,
    classified: 120,
  });

  const notes = failure.notes.join(" ");
  assert.match(notes, /120 keywords already classified in this run are saved/i);
  assert.match(notes, /continues from where it stopped/i);
});

test("a first-batch refusal does NOT claim work that does not exist", () => {
  const failure = readAnalysisFailure({ status: 402, body: COST_CEILING_BODY, classified: 0 });

  assert.ok(
    !failure.notes.some((note) => /already classified/i.test(note)),
    "nothing was classified, so nothing may be described as saved",
  );
});

test("the kept-work line is singular for one keyword", () => {
  const failure = readAnalysisFailure({ status: 402, body: COST_CEILING_BODY, classified: 1 });
  assert.match(failure.notes.join(" "), /1 keyword already classified/i);
});

// ── a body this app cannot read ─────────────────────────────────────────────

test("a crashed route answering with no JSON still produces a usable message", () => {
  const failure = readAnalysisFailure({ status: 500, body: null });

  assert.equal(failure.code, "unknown");
  assert.match(failure.message, /HTTP 500/);
  // A 5xx may clear on its own, so a retry is worth offering.
  assert.equal(failure.canRetry, true);
});

test("a gateway timeout says the completed batches are saved", () => {
  const failure = readAnalysisFailure({ status: 504, body: null });
  assert.match(failure.message, /timed out on the server/i);
  assert.match(failure.message, /Completed batches are saved/i);
});

test("a 4xx with no body is not treated as retryable", () => {
  const failure = readAnalysisFailure({ status: 404, body: null });
  assert.equal(failure.canRetry, false);
});

test("an unrecognised code degrades to unknown rather than being trusted", () => {
  const failure = readAnalysisFailure({
    status: 503,
    body: { error: "Something else.", code: "teapot", retryable: true },
  });

  assert.equal(failure.code, "unknown");
  // The server's sentence and its retry judgement are still honoured.
  assert.equal(failure.message, "Something else.");
  assert.equal(failure.canRetry, true);
});

// ── the loop's own ceiling ──────────────────────────────────────────────────

test("a stalled run is retryable and reports what it had already done", () => {
  const failure = analysisStalledFailure(80);

  assert.equal(failure.canRetry, true);
  assert.match(failure.message, /stopped before it finished/i);
  assert.match(failure.notes.join(" "), /80 keywords already classified/i);
});
