import { test } from "node:test";
import assert from "node:assert/strict";

import { withReconnectingDeadline } from "./rate-limit-redis";
import { consumeRateLimit, type RateLimitStore } from "./rate-limit";

// The shared ioredis client never fails a command (`maxRetriesPerRequest:
// null`), so a dead or stale socket is modelled here as a promise that never
// settles — exactly what the Assistant's rate-limit check waited on until the
// platform killed the function.
const never = () => new Promise<number>(() => undefined);

test("A HEALTHY STORE ANSWERS ON THE FIRST ATTEMPT, WITH NO RECONNECT", async () => {
  let reconnects = 0;
  const used = await withReconnectingDeadline(async () => 3, () => reconnects++, 50);
  assert.equal(used, 3);
  assert.equal(reconnects, 0);
});

test("A STALE SOCKET IS RECONNECTED ONCE AND THE SECOND ATTEMPT'S ANSWER IS USED", async () => {
  let attempts = 0;
  let reconnects = 0;
  const used = await withReconnectingDeadline(
    () => (++attempts === 1 ? never() : Promise.resolve(7)),
    () => reconnects++,
    50,
  );
  assert.equal(used, 7);
  assert.equal(attempts, 2);
  assert.equal(reconnects, 1);
});

test("A STORE THAT NEVER ANSWERS THROWS WITHIN TWO DEADLINES INSTEAD OF HANGING", async () => {
  const started = Date.now();
  await assert.rejects(withReconnectingDeadline(never, () => undefined, 30), /did not answer in time/);
  assert.ok(Date.now() - started < 1_000);
});

test("A NON-TIMEOUT FAILURE PROPAGATES AT ONCE — NO RECONNECT, NO SECOND ATTEMPT", async () => {
  let attempts = 0;
  let reconnects = 0;
  await assert.rejects(
    withReconnectingDeadline(
      () => {
        attempts++;
        return Promise.reject(new Error("rate-limit increment failed"));
      },
      () => reconnects++,
      50,
    ),
    /increment failed/,
  );
  assert.equal(attempts, 1);
  assert.equal(reconnects, 0);
});

test("A HUNG STORE BECOMES THE FAIL-CLOSED store_unavailable VERDICT, NOT A HANG", async () => {
  const hung: RateLimitStore = { increment: () => withReconnectingDeadline(never, () => undefined, 30) };
  const verdict = await consumeRateLimit(hung, { workspaceId: "0b7e4c1a-3f2d-4e5a-9c8b-1a2b3c4d5e6f", resource: "anthropic_call" });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.allowed === false && verdict.reason, "store_unavailable");
});
