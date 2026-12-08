import { test } from "node:test";
import assert from "node:assert/strict";

import {
  fanOutToWorkspaces,
  summarizeFanOut,
  defaultClassify,
  MAX_REPORTED_FAILURES,
  type FanOutStepResult,
} from "./fan-out";

const WS = (n: number) => `66666666-6666-4666-8666-${String(n).padStart(12, "0")}`;

// ── the requirement, stated by §3.6.2 ───────────────────────────────────────

test("ONE WORKSPACE'S FAILURE DOES NOT STOP THE RUN", async () => {
  // §3.6.2: "One Workspace's dead token, API outage or bad data must not stop
  // the run." And `Promise.all` — the obvious way to write this loop — REJECTS
  // ON THE FIRST FAILURE and abandons the rest, which is exactly the forbidden
  // behaviour and looks entirely innocent.
  const touched: string[] = [];

  const report = await fanOutToWorkspaces([WS(1), WS(2), WS(3)], async (workspaceId) => {
    touched.push(workspaceId);
    if (workspaceId === WS(2)) throw new TypeError("boom");
    return { outcome: "enqueued", jobId: "j" };
  });

  assert.deepEqual(touched, [WS(1), WS(2), WS(3)], "every workspace must be attempted");
  assert.equal(report.total, 3);
  assert.equal(report.enqueued, 2);
  assert.equal(report.failed, 1);
  assert.deepEqual(report.failures, [{ workspaceId: WS(2), reason: "TypeError" }]);
});

test("a failure in the FIRST workspace does not stop the rest", async () => {
  const report = await fanOutToWorkspaces([WS(1), WS(2), WS(3)], async (workspaceId) => {
    if (workspaceId === WS(1)) throw new Error("first one is broken");
    return { outcome: "enqueued", jobId: "j" };
  });
  assert.equal(report.enqueued, 2);
  assert.equal(report.failed, 1);
});

test("EVERY workspace failing still produces a complete report", async () => {
  const report = await fanOutToWorkspaces([WS(1), WS(2), WS(3)], async () => {
    throw new Error("everything is broken");
  });
  assert.equal(report.total, 3);
  assert.equal(report.failed, 3);
  assert.equal(report.enqueued, 0);
});

test("outcomes are counted separately: enqueued, deduplicated, skipped, failed", async () => {
  const outcomes: Record<string, FanOutStepResult> = {
    [WS(1)]: { outcome: "enqueued", jobId: "a" },
    [WS(2)]: { outcome: "deduplicated" },
    [WS(3)]: { outcome: "skipped", reason: "restored" },
  };

  const report = await fanOutToWorkspaces(
    [WS(1), WS(2), WS(3), WS(4)],
    async (workspaceId) => {
      const outcome = outcomes[workspaceId];
      if (!outcome) throw new RangeError("no plan for this workspace");
      return outcome;
    },
  );

  assert.equal(report.enqueued, 1);
  assert.equal(report.deduplicated, 1);
  assert.equal(report.skipped, 1);
  assert.equal(report.failed, 1);
  assert.match(summarizeFanOut(report), /4 workspace\(s\)/);
});

// ── what a failure record may contain ───────────────────────────────────────

test("THE DEFAULT CLASSIFIER NEVER PROPAGATES AN ERROR MESSAGE", async () => {
  // A fan-out report is logged and audited. An arbitrary `err.message` is how a
  // connection string, a query or a token ends up in both.
  const secret = "rediss://default:SUPERSECRET@host:6379";
  const report = await fanOutToWorkspaces([WS(1)], async () => {
    throw new Error(`connect ECONNREFUSED ${secret}`);
  });

  const blob = JSON.stringify(report);
  assert.equal(blob.includes("SUPERSECRET"), false, "the report leaked an error message");
  assert.equal(blob.includes("rediss://"), false);
  assert.equal(blob.includes("ECONNREFUSED"), false);
  assert.deepEqual(report.failures, [{ workspaceId: WS(1), reason: "Error" }]);
});

test("defaultClassify returns a class NAME, and refuses a hostile one", () => {
  assert.equal(defaultClassify(new TypeError("x")), "TypeError");
  assert.equal(defaultClassify("a bare string"), "unknown");
  assert.equal(defaultClassify(null), "unknown");
  assert.equal(defaultClassify(undefined), "unknown");

  // A crafted `name` must not become the reason.
  const hostile = new Error("x");
  hostile.name = "Leak: rediss://default:pw@host";
  assert.equal(defaultClassify(hostile), "unknown");
});

test("a custom classifier is used when one is supplied", async () => {
  const report = await fanOutToWorkspaces(
    [WS(1)],
    async () => {
      throw new Error("x");
    },
    { classify: () => "invalid_grant" },
  );
  assert.deepEqual(report.failures, [{ workspaceId: WS(1), reason: "invalid_grant" }]);
});

test("the failure list is CAPPED and says when it was truncated", async () => {
  // One broken deployment must not produce a 10,000-entry log line, and the
  // count must never be misread as the whole list.
  const ids = Array.from({ length: MAX_REPORTED_FAILURES + 10 }, (_, i) => WS(i + 1));
  const report = await fanOutToWorkspaces(ids, async () => {
    throw new Error("x");
  });

  assert.equal(report.failed, ids.length, "the COUNT is complete");
  assert.equal(report.failures.length, MAX_REPORTED_FAILURES, "the LIST is capped");
  assert.equal(report.failuresTruncated, true);
});

test("a broken onFailure handler does not abort the run either", async () => {
  const report = await fanOutToWorkspaces(
    [WS(1), WS(2)],
    async () => {
      throw new Error("x");
    },
    {
      onFailure: () => {
        throw new Error("the failure handler is broken too");
      },
    },
  );
  assert.equal(report.failed, 2, "both workspaces must still be attempted and counted");
});

test("onFailure is called once per failure, with the classified reason", async () => {
  const seen: string[] = [];
  await fanOutToWorkspaces(
    [WS(1), WS(2), WS(3)],
    async (workspaceId) => {
      if (workspaceId === WS(2)) return { outcome: "enqueued", jobId: "j" };
      throw new RangeError("x");
    },
    { onFailure: (failure) => seen.push(`${failure.workspaceId}:${failure.reason}`) },
  );
  assert.deepEqual(seen, [`${WS(1)}:RangeError`, `${WS(3)}:RangeError`]);
});

// ── shape ───────────────────────────────────────────────────────────────────

test("an empty fan-out is a valid, zeroed report rather than an error", async () => {
  const report = await fanOutToWorkspaces([], async () => ({ outcome: "enqueued", jobId: "j" }));
  assert.equal(report.total, 0);
  assert.equal(report.failed, 0);
  assert.equal(report.failures.length, 0);
});

test("bounded concurrency still visits every workspace exactly once", async () => {
  const ids = Array.from({ length: 20 }, (_, i) => WS(i + 1));
  const seen = new Set<string>();
  let duplicates = 0;

  const report = await fanOutToWorkspaces(
    ids,
    async (workspaceId) => {
      if (seen.has(workspaceId)) duplicates += 1;
      seen.add(workspaceId);
      await new Promise((resolve) => setTimeout(resolve, 1));
      return { outcome: "enqueued", jobId: "j" };
    },
    { concurrency: 5 },
  );

  assert.equal(seen.size, ids.length);
  assert.equal(duplicates, 0, "a workspace was processed twice");
  assert.equal(report.enqueued, ids.length);
});

test("concurrency is clamped rather than trusted", async () => {
  for (const concurrency of [0, -1, 1000]) {
    const report = await fanOutToWorkspaces([WS(1), WS(2)], async () => ({
      outcome: "enqueued",
      jobId: "j",
    }), { concurrency });
    assert.equal(report.enqueued, 2, `concurrency ${concurrency}`);
  }
});
