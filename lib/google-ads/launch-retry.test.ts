import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { launchJobKey, reconnectedSinceFailure } from "./launch-retry";
import { assertKeySegment } from "../queue/keys";

test("a first launch keys on the pipeline id", () => {
  assert.equal(launchJobKey("p1", "launch_pending", null), "p1");
  assert.equal(launchJobKey("p1", "ready", new Date()), "p1");
});

test("a retry after a failure gets a fresh, valid key — and a double click on the same failure shares it", () => {
  const failedAt = new Date("2026-11-05T10:00:00Z");
  const a = launchJobKey("p1", "launch_failed", failedAt);
  assert.equal(a, launchJobKey("p1", "launch_failed", new Date(failedAt)));
  assert.notEqual(a, "p1");
  assert.notEqual(a, launchJobKey("p1", "launch_failed", new Date("2026-11-05T11:00:00Z")));
  assert.doesNotThrow(() => assertKeySegment(a, "jobKey"));
});

test("a failure is stale only when Google was re-authorized after it", () => {
  const failed = new Date("2026-11-05T10:00:00Z");
  assert.equal(reconnectedSinceFailure(failed, new Date("2026-11-05T11:00:00Z")), true);
  assert.equal(reconnectedSinceFailure(failed, new Date("2026-11-05T09:00:00Z")), false);
  assert.equal(reconnectedSinceFailure(null, new Date()), false);
  assert.equal(reconnectedSinceFailure(failed, null), false);
});

test("the launch route retries with a fresh key and replaces the finished job; the modal offers the retry", () => {
  const route = readFileSync("app/api/pipelines/[pipelineId]/launch/route.ts", "utf8"); // Phase 7: re-pointed (S3)
  assert.match(route, /launchJobKey\(pipelineId, pipeline\.stage, pipeline\.lastErrorAt\)/);
  assert.match(route, /replaceFinished: true/);
  const modal = readFileSync("components/campaigns/LaunchReviewModal.tsx", "utf8");
  assert.match(modal, /state === "failed" && \(summary\?\.blockers \?\? 0\) === 0/);
});

test("the worker logs which refusal or platform stage stopped a launch, as codes only", () => {
  const handler = readFileSync("lib/queue/handlers/campaign-launch.ts", "utf8");
  assert.match(handler, /\[launch\] refused pipeline=/);
  assert.match(handler, /\[launch\] platform failure pipeline=/);
  assert.doesNotMatch(handler, /console\.\w+\([^)]*(token|secret|payload)/i);
});
