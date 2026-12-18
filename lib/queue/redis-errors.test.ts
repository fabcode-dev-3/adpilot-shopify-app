import test from "node:test";
import assert from "node:assert/strict";
import { describeRedisError, reportWorkerRedisError } from "./redis";

function dnsError(): Error {
  const err = new Error("getaddrinfo ENOTFOUND refined-stag-00000.example-redis.test") as Error & {
    code: string;
    hostname: string;
  };
  err.code = "ENOTFOUND";
  err.hostname = "refined-stag-00000.example-redis.test";
  return err;
}

test("a failed DNS lookup is recognised from its code", () => {
  assert.deepEqual(describeRedisError(dnsError()), { name: "Error", code: "ENOTFOUND", dns: true });
});

test("a refused connection is not a DNS problem", () => {
  const err = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  assert.equal(describeRedisError(err).dns, false);
});

test("an unknown value still describes safely", () => {
  assert.deepEqual(describeRedisError("boom"), { name: "unknown", code: "none", dns: false });
});

test("THE LOGGED LINE NEVER CONTAINS THE HOST NAME OR THE ERROR MESSAGE, and repeats are throttled", () => {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    reportWorkerRedisError(dnsError());
    reportWorkerRedisError(dnsError());
    reportWorkerRedisError(dnsError());
  } finally {
    console.error = original;
  }
  assert.equal(lines.length, 1, "three errors in a row must produce one line");
  assert.match(lines[0], /code=ENOTFOUND/);
  assert.doesNotMatch(lines[0], /refined-stag|example-redis|getaddrinfo/);
  assert.match(lines[0], /internet connection, DNS or VPN/);
});
