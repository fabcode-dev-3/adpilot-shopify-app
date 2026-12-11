import { test } from "node:test";
import assert from "node:assert/strict";

import { confirmUnreachable, HEALTH_PATH, probeServer } from "./reachability";

const response = (status: number) => ({ ok: status >= 200 && status < 300, status }) as Response;

test("a 2xx from the app is reachable", async () => {
  const fake = (async () => response(200)) as unknown as typeof fetch;
  assert.equal(await probeServer(fake), true);
});

test("the probe asks the health path, never cached, with a timeout", async () => {
  let seen: { input: unknown; init: RequestInit | undefined } | null = null;
  const fake = (async (input: unknown, init?: RequestInit) => {
    seen = { input, init };
    return response(200);
  }) as unknown as typeof fetch;
  await probeServer(fake);
  assert.equal(seen!.input, HEALTH_PATH);
  assert.equal(seen!.init?.cache, "no-store");
  assert.ok(seen!.init?.signal instanceof AbortSignal, "a hung request must not wait forever");
});

test("A TUNNEL THAT ANSWERS 5xx WITH THE LOCAL SERVER DOWN IS UNREACHABLE — something answering is not enough", async () => {
  for (const status of [502, 503, 504, 530]) {
    const fake = (async () => response(status)) as unknown as typeof fetch;
    assert.equal(await probeServer(fake), false, String(status));
  }
});

test("DNS failure, refused connection and timeout are all just 'unreachable' (never thrown)", async () => {
  const dns = (async () => {
    throw new TypeError("fetch failed");
  }) as unknown as typeof fetch;
  assert.equal(await probeServer(dns), false);
  const timeout = (async () => {
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  }) as unknown as typeof fetch;
  assert.equal(await probeServer(timeout), false);
});

test("ONE FAILED PROBE IS NOT AN OUTAGE: a success on the retry means reachable", async () => {
  const results = [false, true];
  const sleeps: number[] = [];
  const down = await confirmUnreachable(
    async () => results.shift()!,
    async (ms) => void sleeps.push(ms),
    1500,
  );
  assert.equal(down, false);
  assert.deepEqual(sleeps, [1500], "it waited once between the two probes");
});

test("two failed probes, a pause apart, confirm the outage", async () => {
  const sleeps: number[] = [];
  const down = await confirmUnreachable(
    async () => false,
    async (ms) => void sleeps.push(ms),
    2000,
  );
  assert.equal(down, true);
  assert.deepEqual(sleeps, [2000]);
});

test("a healthy server costs ONE probe and no waiting", async () => {
  let probes = 0;
  const sleeps: number[] = [];
  const down = await confirmUnreachable(
    async () => (probes++, true),
    async (ms) => void sleeps.push(ms),
  );
  assert.equal(down, false);
  assert.equal(probes, 1);
  assert.deepEqual(sleeps, []);
});
