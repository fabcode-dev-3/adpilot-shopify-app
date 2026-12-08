import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { HEARTBEAT_INTERVAL_MS, HEARTBEAT_TTL_MS, isHeartbeatFresh, readWorkerStatus } from "./heartbeat";
import { workerHeartbeatKey } from "./keys";

const REPO_ROOT = join(import.meta.dirname, "..", "..");

test("a heartbeat is fresh up to the TTL and stale after it", () => {
  const now = 1_000_000;
  assert.equal(isHeartbeatFresh(now, now), true);
  assert.equal(isHeartbeatFresh(now - HEARTBEAT_TTL_MS, now), true);
  assert.equal(isHeartbeatFresh(now - HEARTBEAT_TTL_MS - 1, now), false);
  assert.equal(isHeartbeatFresh(null, now), false);
  assert.equal(isHeartbeatFresh(Number.NaN, now), false);
});

test("the TTL survives several missed beats, so one slow write never flips the banner", () => {
  assert.ok(HEARTBEAT_TTL_MS >= 3 * HEARTBEAT_INTERVAL_MS);
});

test("the heartbeat key is this app's namespace and names no tenant", () => {
  assert.equal(workerHeartbeatKey(), "adpilot_shopify:worker:heartbeat");
});

test("with no REDIS_URL the status is 'queue_not_configured', without touching Redis", async () => {
  const saved = process.env.REDIS_URL;
  delete process.env.REDIS_URL;
  try {
    assert.deepEqual(await readWorkerStatus(), { state: "queue_not_configured" });
  } finally {
    if (saved !== undefined) process.env.REDIS_URL = saved;
  }
});

test("the worker writes the heartbeat on an interval and clears it on shutdown", () => {
  const worker = readFileSync(join(REPO_ROOT, "scripts/worker.ts"), "utf8");
  assert.match(worker, /setInterval\(\(\) => void writeHeartbeat\(\), HEARTBEAT_INTERVAL_MS\)/);
  assert.match(worker, /clearInterval\(heartbeat\)/);
  assert.match(worker, /await clearHeartbeat\(\)/);
  // The drain is bounded below Render's maxShutdownDelaySeconds (render.yaml).
  const drain = /DRAIN_TIMEOUT_MS = (\d+)_(\d+)/.exec(worker);
  assert.ok(drain);
  const render = readFileSync(join(REPO_ROOT, "render.yaml"), "utf8");
  const max = /maxShutdownDelaySeconds:\s*(\d+)/.exec(render);
  assert.ok(max);
  assert.ok(Number(drain[1] + drain[2]) < Number(max[1]) * 1000);
});
