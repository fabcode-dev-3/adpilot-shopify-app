import { test } from "node:test";
import assert from "node:assert/strict";

import {
  claimJobRun,
  MemoryClaimStore,
  periodicJobKey,
  STALE_CLAIM_MS,
  JOB_TIMEOUT_MS,
  PLATFORM_FUNCTION_TIMEOUT_MS,
  WORKSPACE_MAX_IN_FLIGHT,
} from "./claims";
import { JOB_TYPE_VALUES } from "./job-types";
import { assertKeySegment } from "./keys";

const WS_A = "33333333-3333-4333-8333-333333333331";
const WS_B = "33333333-3333-4333-8333-333333333332";
const T0 = new Date("2026-09-07T12:00:00.000Z");

function at(msFromT0: number): Date {
  return new Date(T0.getTime() + msFromT0);
}

// ── the stale threshold's RELATIONSHIP to the timeouts ──────────────────────

test("STALE_CLAIM_MS EXCEEDS EVERY JOB TIMEOUT AND THE PLATFORM'S", () => {
  // Spec §3.6.1 / CLAUDE.md: "a stale threshold ABOVE the platform's function
  // timeout so a claim can only be reclaimed from a worker that is provably
  // gone." That is a relationship between three numbers which will be edited
  // independently, so it is asserted rather than left in a comment. Get it
  // backwards and two workers run the same destructive cascade concurrently.
  const longestJob = Math.max(...Object.values(JOB_TIMEOUT_MS));

  assert.ok(
    STALE_CLAIM_MS > longestJob,
    `STALE_CLAIM_MS (${STALE_CLAIM_MS}) must exceed the longest job timeout (${longestJob})`,
  );
  assert.ok(
    STALE_CLAIM_MS > PLATFORM_FUNCTION_TIMEOUT_MS,
    `STALE_CLAIM_MS (${STALE_CLAIM_MS}) must exceed the platform function timeout ` +
      `(${PLATFORM_FUNCTION_TIMEOUT_MS})`,
  );
});

test("every job type has a timeout, and none is absurdly long", () => {
  for (const jobType of JOB_TYPE_VALUES) {
    const timeout = JOB_TIMEOUT_MS[jobType];
    assert.ok(typeof timeout === "number" && timeout > 0, `${jobType} has no timeout`);
    assert.ok(timeout < STALE_CLAIM_MS, `${jobType}'s timeout is not below the stale threshold`);
  }
});

// ── the claim is a claim ────────────────────────────────────────────────────

test("TWO CONCURRENT CLAIMS: ONE WINS, THE OTHER IS TOLD IT IS HELD", () => {
  // The property `google-adsPilot`'s crawl route learned from a live incident:
  // a `findOne` then `updateOne` lets BOTH callers pass the check, and a
  // destructive crawl ran twice and deleted a pipeline's products.
  const store = new MemoryClaimStore();

  return Promise.all([
    claimJobRun(store, {
      workspaceId: WS_A,
      jobType: "retention.sweep",
      jobKey: "k",
      claimToken: "worker-1",
      now: T0,
    }),
    claimJobRun(store, {
      workspaceId: WS_A,
      jobType: "retention.sweep",
      jobKey: "k",
      claimToken: "worker-2",
      now: T0,
    }),
  ]).then(([first, second]) => {
    const winners = [first, second].filter((r) => r.ok);
    const losers = [first, second].filter((r) => !r.ok);
    assert.equal(winners.length, 1, "exactly one claim must win");
    assert.equal(losers.length, 1);
    assert.equal(losers[0].ok === false && losers[0].code, "held");
  });
});

test("a SUCCEEDED run is never claimed again — the idempotency guarantee", async () => {
  const store = new MemoryClaimStore();
  const first = await claimJobRun(store, {
    workspaceId: WS_A,
    jobType: "shop.redact",
    jobKey: "k",
    claimToken: "w1",
    now: T0,
  });
  assert.ok(first.ok);

  await store.settle({
    workspaceId: WS_A,
    jobType: "shop.redact",
    jobKey: "k",
    claimToken: "w1",
    status: "succeeded",
    now: T0,
  });

  // Even long after the stale window, a succeeded run stays succeeded.
  const again = await claimJobRun(store, {
    workspaceId: WS_A,
    jobType: "shop.redact",
    jobKey: "k",
    claimToken: "w2",
    now: at(STALE_CLAIM_MS * 10),
  });
  assert.equal(again.ok, false);
  assert.equal(again.ok === false && again.code, "already_succeeded");
});

test("a REFUSED run is not re-run — a refusal is terminal", async () => {
  const store = new MemoryClaimStore();
  const first = await claimJobRun(store, {
    workspaceId: WS_A,
    jobType: "connection.verify",
    jobKey: "k",
    claimToken: "w1",
    now: T0,
  });
  assert.ok(first.ok);
  await store.settle({
    workspaceId: WS_A,
    jobType: "connection.verify",
    jobKey: "k",
    claimToken: "w1",
    status: "refused",
    now: T0,
  });

  const again = await claimJobRun(store, {
    workspaceId: WS_A,
    jobType: "connection.verify",
    jobKey: "k",
    claimToken: "w2",
    now: at(1000),
  });
  assert.equal(again.ok === false && again.code, "already_settled");
});

test("a FAILED run CAN be reclaimed, and the attempt count advances", async () => {
  const store = new MemoryClaimStore();
  const first = await claimJobRun(store, {
    workspaceId: WS_A,
    jobType: "retention.sweep",
    jobKey: "k",
    claimToken: "w1",
    now: T0,
  });
  assert.ok(first.ok && first.attempt === 1);

  await store.release({
    workspaceId: WS_A,
    jobType: "retention.sweep",
    jobKey: "k",
    claimToken: "w1",
    now: T0,
  });

  const retry = await claimJobRun(store, {
    workspaceId: WS_A,
    jobType: "retention.sweep",
    jobKey: "k",
    claimToken: "w2",
    now: at(1000),
  });
  assert.ok(retry.ok);
  assert.equal(retry.ok && retry.attempt, 2);
});

// ── the stale branch ────────────────────────────────────────────────────────

test("A LIVE CLAIM CANNOT BE STOLEN before the stale threshold", async () => {
  const store = new MemoryClaimStore();
  await claimJobRun(store, {
    workspaceId: WS_A,
    jobType: "shop.redact",
    jobKey: "k",
    claimToken: "w1",
    now: T0,
  });

  // One millisecond short of the threshold.
  const tooEarly = await claimJobRun(store, {
    workspaceId: WS_A,
    jobType: "shop.redact",
    jobKey: "k",
    claimToken: "w2",
    now: at(STALE_CLAIM_MS - 1),
  });
  assert.equal(tooEarly.ok === false && tooEarly.code, "held");
});

test("A STALE CLAIM IS RECLAIMED — without this, one crash wedges the work forever", async () => {
  // The reference's `claimedAt` bug: an interrupted batch left rows claimed and
  // unclaimable, so the pending count never reached zero and the completion
  // block never ran.
  const store = new MemoryClaimStore();
  await claimJobRun(store, {
    workspaceId: WS_A,
    jobType: "retention.sweep",
    jobKey: "k",
    claimToken: "dead-worker",
    now: T0,
  });

  const reclaimed = await claimJobRun(store, {
    workspaceId: WS_A,
    jobType: "retention.sweep",
    jobKey: "k",
    claimToken: "live-worker",
    now: at(STALE_CLAIM_MS + 1),
  });
  assert.ok(reclaimed.ok);
  assert.equal(reclaimed.ok && reclaimed.reclaimedStale, true);
});

test("A TAKEN-OVER WORKER CANNOT SETTLE THE RUN FROM UNDER ITS SUCCESSOR", async () => {
  // Otherwise the successor's real work looks like a duplicate, and for a
  // destructive job the actual outcome goes unrecorded.
  const store = new MemoryClaimStore();
  await claimJobRun(store, {
    workspaceId: WS_A,
    jobType: "shop.redact",
    jobKey: "k",
    claimToken: "dead-worker",
    now: T0,
  });
  await claimJobRun(store, {
    workspaceId: WS_A,
    jobType: "shop.redact",
    jobKey: "k",
    claimToken: "live-worker",
    now: at(STALE_CLAIM_MS + 1),
  });

  const stolen = await store.settle({
    workspaceId: WS_A,
    jobType: "shop.redact",
    jobKey: "k",
    claimToken: "dead-worker",
    status: "succeeded",
    now: at(STALE_CLAIM_MS + 2),
  });
  assert.equal(stolen, false, "the dead worker settled a claim it no longer owns");
  assert.equal(store.statusOf(WS_A, "shop.redact", "k"), "claimed");

  // And the real owner can.
  const settled = await store.settle({
    workspaceId: WS_A,
    jobType: "shop.redact",
    jobKey: "k",
    claimToken: "live-worker",
    status: "succeeded",
    now: at(STALE_CLAIM_MS + 3),
  });
  assert.equal(settled, true);
});

// ── TENANCY: the claim is per workspace ─────────────────────────────────────

test("TWO WORKSPACES WITH THE SAME jobKey EACH GET THEIR OWN CLAIM", async () => {
  // The exact case the cron produces: `retention-2026-09-07` is the same string
  // for every Workspace. A claim keyed without `workspaceId` would let the
  // first Workspace's sweep block every other Workspace's — presenting as
  // "retention silently stopped running for most tenants".
  const store = new MemoryClaimStore();

  const a = await claimJobRun(store, {
    workspaceId: WS_A,
    jobType: "retention.sweep",
    jobKey: "retention-2026-09-07",
    claimToken: "w1",
    now: T0,
  });
  const b = await claimJobRun(store, {
    workspaceId: WS_B,
    jobType: "retention.sweep",
    jobKey: "retention-2026-09-07",
    claimToken: "w2",
    now: T0,
  });

  assert.ok(a.ok, "workspace A should claim");
  assert.ok(b.ok, "workspace B must not be blocked by workspace A");
  assert.notEqual(a.ok && a.runId, b.ok && b.runId);
});

test("one workspace's settled run does not settle another's", async () => {
  const store = new MemoryClaimStore();
  await claimJobRun(store, {
    workspaceId: WS_A,
    jobType: "retention.sweep",
    jobKey: "k",
    claimToken: "w1",
    now: T0,
  });
  await claimJobRun(store, {
    workspaceId: WS_B,
    jobType: "retention.sweep",
    jobKey: "k",
    claimToken: "w1",
    now: T0,
  });

  await store.settle({
    workspaceId: WS_A,
    jobType: "retention.sweep",
    jobKey: "k",
    claimToken: "w1",
    status: "succeeded",
    now: T0,
  });

  assert.equal(store.statusOf(WS_A, "retention.sweep", "k"), "succeeded");
  assert.equal(store.statusOf(WS_B, "retention.sweep", "k"), "claimed");
});

// ── the fairness cap ────────────────────────────────────────────────────────

test("ONE WORKSPACE CANNOT HOLD MORE THAN ITS IN-FLIGHT CAP", async () => {
  const store = new MemoryClaimStore();

  for (let i = 0; i < WORKSPACE_MAX_IN_FLIGHT; i += 1) {
    const claimed = await claimJobRun(store, {
      workspaceId: WS_A,
      jobType: "retention.sweep",
      jobKey: `k${i}`,
      claimToken: `w${i}`,
      now: T0,
    });
    assert.ok(claimed.ok, `claim ${i} should succeed`);
  }

  const over = await claimJobRun(store, {
    workspaceId: WS_A,
    jobType: "retention.sweep",
    jobKey: "k-over",
    claimToken: "w-over",
    now: T0,
  });
  assert.equal(over.ok, false);
  assert.equal(over.ok === false && over.code, "workspace_busy");
  assert.equal(over.ok === false && over.code === "workspace_busy" && over.inFlight, WORKSPACE_MAX_IN_FLIGHT);
});

test("A BUSY WORKSPACE DOES NOT BLOCK ANOTHER — the isolation the cap exists for", async () => {
  const store = new MemoryClaimStore();

  for (let i = 0; i < WORKSPACE_MAX_IN_FLIGHT + 3; i += 1) {
    await claimJobRun(store, {
      workspaceId: WS_A,
      jobType: "retention.sweep",
      jobKey: `k${i}`,
      claimToken: `w${i}`,
      now: T0,
    });
  }

  const other = await claimJobRun(store, {
    workspaceId: WS_B,
    jobType: "retention.sweep",
    jobKey: "k0",
    claimToken: "wB",
    now: T0,
  });
  assert.ok(other.ok, "workspace B must be unaffected by workspace A being at its cap");
});

test("a stale claim does not count towards the cap", async () => {
  const store = new MemoryClaimStore();
  for (let i = 0; i < WORKSPACE_MAX_IN_FLIGHT; i += 1) {
    await claimJobRun(store, {
      workspaceId: WS_A,
      jobType: "retention.sweep",
      jobKey: `k${i}`,
      claimToken: `w${i}`,
      now: T0,
    });
  }

  // A dead worker's claims must not lock a Workspace out permanently.
  const later = await claimJobRun(store, {
    workspaceId: WS_A,
    jobType: "retention.sweep",
    jobKey: "k-new",
    claimToken: "w-new",
    now: at(STALE_CLAIM_MS + 1),
  });
  assert.ok(later.ok);
});

// ── the idempotency key ─────────────────────────────────────────────────────

test("periodicJobKey is STABLE within its bucket and changes between buckets", () => {
  // A timestamped key would make every cron delivery unique, which is the
  // opposite of an idempotency key.
  const morning = new Date("2026-09-07T06:00:00.000Z");
  const evening = new Date("2026-09-07T23:59:59.000Z");
  const nextDay = new Date("2026-09-08T00:00:01.000Z");

  assert.equal(periodicJobKey("retention", morning, "day"), periodicJobKey("retention", evening, "day"));
  assert.notEqual(periodicJobKey("retention", evening, "day"), periodicJobKey("retention", nextDay, "day"));

  assert.notEqual(periodicJobKey("retention", morning, "hour"), periodicJobKey("retention", evening, "hour"));
});

test("periodicJobKey always produces a usable key segment", () => {
  // It must never contain `:`, which is the key delimiter.
  for (const granularity of ["day", "hour"] as const) {
    const key = periodicJobKey("retention", T0, granularity);
    assert.equal(assertKeySegment(key, "job key"), key);
    assert.equal(key.includes(":"), false, key);
  }
});
