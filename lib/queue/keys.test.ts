import { test } from "node:test";
import assert from "node:assert/strict";

import {
  assertWorkspaceId,
  assertKeySegment,
  KeyScopeError,
  REDIS_NAMESPACE,
  QUEUE_PREFIX,
  qualifiedQueueName,
  workspaceNamespace,
  queueName,
  jobId,
  rateLimitKey,
  cacheKey,
  lockKey,
  workspaceFingerprint,
  workspaceStoragePrefix,
  workspaceStorageKey,
} from "./keys";

// Two real UUIDs, differing only in the last nibble, so a test that passed by
// comparing prefixes would fail.
const WS_A = "11111111-1111-4111-8111-111111111111";
const WS_B = "11111111-1111-4111-8111-111111111112";

// ── tenancy invariant 6: every key carries the workspace ────────────────────

test("EVERY key builder puts the workspace id in the key", () => {
  const keys = [
    workspaceNamespace(WS_A),
    jobId("retention.sweep", WS_A, "k1"),
    rateLimitKey(WS_A, "anthropic_call", 0),
    cacheKey(WS_A, "facts", "abc"),
    lockKey(WS_A, "crawl"),
    workspaceStoragePrefix(WS_A),
    workspaceStorageKey(WS_A, "images", "hero.png"),
  ];

  for (const key of keys) {
    assert.ok(key.includes(WS_A), `"${key}" does not carry the workspace id`);
  }
});

test("two workspaces NEVER produce the same key for the same logical thing", () => {
  const pairs: [string, string][] = [
    [workspaceNamespace(WS_A), workspaceNamespace(WS_B)],
    [jobId("retention.sweep", WS_A, "same-key"), jobId("retention.sweep", WS_B, "same-key")],
    [rateLimitKey(WS_A, "anthropic_call", 1000), rateLimitKey(WS_B, "anthropic_call", 1000)],
    [cacheKey(WS_A, "facts", "same"), cacheKey(WS_B, "facts", "same")],
    [lockKey(WS_A, "crawl"), lockKey(WS_B, "crawl")],
    [workspaceStoragePrefix(WS_A), workspaceStoragePrefix(WS_B)],
  ];

  for (const [a, b] of pairs) {
    assert.notEqual(a, b, `two workspaces share the key "${a}"`);
  }
});

test("the SAME jobKey for two workspaces is two different job ids", () => {
  // This is the property the cron depends on: `retention-2026-09-07` is the
  // same string for every Workspace, and each must still get its own job.
  assert.notEqual(
    jobId("retention.sweep", WS_A, "retention-2026-09-07"),
    jobId("retention.sweep", WS_B, "retention-2026-09-07"),
  );
});

// ── the workspace id is validated, not trusted ──────────────────────────────

test("a workspace id that is not a UUID is REFUSED, not sanitised", () => {
  const rejected = [
    "",
    "*",
    "not-a-uuid",
    // The key-injection case: a `:` would let this id climb into a sibling
    // namespace, because `:` is the delimiter.
    "1111:1111-1111-4111-8111-111111111111",
    `${WS_A}:extra`,
    `${WS_A} `,
    " " + WS_A,
    WS_A.toUpperCase() + "x",
    "../../etc/passwd",
  ];

  for (const bad of rejected) {
    assert.throws(() => assertWorkspaceId(bad), KeyScopeError, `"${bad}" should be refused`);
  }
});

test("the refusal message does NOT echo the value it refused", () => {
  // A refusal that quotes its input is a reflection primitive for free, and
  // these builders are reachable from paths carrying untrusted values.
  const marker = "REFLECTED_MARKER_12345";
  try {
    assertWorkspaceId(marker);
    assert.fail("expected a refusal");
  } catch (err) {
    assert.ok(err instanceof Error);
    assert.equal(err.message.includes(marker), false, "the refusal echoed its input");
  }
});

test("a valid UUID is returned unchanged — the check is not vacuous", () => {
  assert.equal(assertWorkspaceId(WS_A), WS_A);
  // Uppercase is accepted (UUIDs are case-insensitive) and NOT rewritten:
  // silently lowercasing a tenant identifier would make two ids one key.
  const upper = WS_A.toUpperCase();
  assert.equal(assertWorkspaceId(upper), upper);
});

test("a key SEGMENT cannot contain the delimiter or escape its namespace", () => {
  for (const bad of ["", "a:b", "a/b", "..", "-leading", "a".repeat(129), "a b"]) {
    assert.throws(() => assertKeySegment(bad, "test"), KeyScopeError, `"${bad}" should be refused`);
  }
  for (const good of ["retention.sweep", "anthropic_call", "k1", "a-b.c_d", "a".repeat(128)]) {
    assert.equal(assertKeySegment(good, "test"), good);
  }
});

test("a rate-limit window must be a non-negative integer", () => {
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => rateLimitKey(WS_A, "anthropic_call", bad), KeyScopeError);
  }
});

// ── the namespace ───────────────────────────────────────────────────────────

test("every key WE build sits under the application namespace", () => {
  // A Redis instance is far likelier to be shared between environments than a
  // Mongo database is, and there is no Redis equivalent of the db-name guard.
  //
  // `queueName` is NOT in this list: BullMQ builds its own keys and takes the
  // namespace as a `prefix` option instead — see the two tests below.
  for (const key of [
    workspaceNamespace(WS_A),
    rateLimitKey(WS_A, "anthropic_call", 0),
    cacheKey(WS_A, "facts", "x"),
    lockKey(WS_A, "crawl"),
  ]) {
    assert.ok(key.startsWith(`${REDIS_NAMESPACE}:`), `"${key}" is outside the namespace`);
  }
});

test("A QUEUE NAME CONTAINS NO `:` — BULLMQ REFUSES ONE THAT DOES", () => {
  // THIS IS A REGRESSION TEST FOR A REAL CRASH. `queueName` returned
  // `adpilot_shopify:q:<jobType>`, and BullMQ's `QueueBase` constructor throws
  // `Queue name cannot contain :` — because `:` is the delimiter of every key
  // it builds, so a queue named `a:b` would produce keys indistinguishable from
  // queue `a`'s `b`-typed keys. The worker connected to Mongo and then died on
  // its first `new Worker(...)`.
  //
  // Asserted here rather than only in the queue module because this is a
  // property of the STRING, and checking it needs no Redis — which is exactly
  // why the original bug survived every test in the suite.
  for (const jobType of ["retention.sweep", "shop.redact", "connection.verify"]) {
    const name = queueName(jobType);
    assert.equal(name.includes(":"), false, `queue name "${name}" contains a colon`);
    assert.equal(name, jobType, "the queue name should be the bare job type");
  }
});

test("the namespace moved to BullMQ's `prefix`, and it has no `:` either", () => {
  // The namespace was not dropped when it left the name. BullMQ builds
  // `<prefix>:<queue>:<type>`, and its own flow-child-key parser splits on the
  // first colon to recover the prefix — so a prefix carrying one would make
  // that parse wrong.
  assert.equal(QUEUE_PREFIX, REDIS_NAMESPACE);
  assert.equal(QUEUE_PREFIX.includes(":"), false);

  // And the qualified form — display only — is what an operator will see.
  assert.equal(qualifiedQueueName("retention.sweep"), `${REDIS_NAMESPACE}:retention.sweep`);
});

test("an invalid job type is still refused as a queue name", () => {
  // Dropping the prefix must not have dropped the validation with it.
  for (const bad of ["", "a:b", "a/b", "..", "a b"]) {
    assert.throws(() => queueName(bad), KeyScopeError, `"${bad}" should be refused`);
  }
});

// ── fingerprints ────────────────────────────────────────────────────────────

test("IDENTICAL FACTS IN TWO WORKSPACES PRODUCE DIFFERENT FINGERPRINTS", () => {
  // Spec §3.6.3's own example: "Two Workspaces with coincidentally identical
  // facts must not share a cached answer." The workspace id is HASHED IN, not
  // prefixed on the output, so a cache addressed by the digest alone is still
  // isolated.
  const facts = ["ecommerce", "handmade candles", "INR"];
  assert.notEqual(workspaceFingerprint(WS_A, facts), workspaceFingerprint(WS_B, facts));
});

test("a fingerprint is stable for the same workspace and facts", () => {
  const facts = ["a", "b"];
  assert.equal(workspaceFingerprint(WS_A, facts), workspaceFingerprint(WS_A, facts));
});

test("fingerprint parts are length-prefixed, so concatenation cannot collide", () => {
  // Without length prefixing, ["ab","c"] and ["a","bc"] hash the same — a
  // trivial collision over user-controlled strings.
  assert.notEqual(
    workspaceFingerprint(WS_A, ["ab", "c"]),
    workspaceFingerprint(WS_A, ["a", "bc"]),
  );
  assert.notEqual(workspaceFingerprint(WS_A, ["a", ""]), workspaceFingerprint(WS_A, ["", "a"]));
});

test("a fingerprint cannot be built without a valid workspace id", () => {
  assert.throws(() => workspaceFingerprint("global", ["a"]), KeyScopeError);
});

// ── storage ─────────────────────────────────────────────────────────────────

test("the S3 prefix is adpilot-shopify/workspaces/{workspaceId}/ (spec §3.6.3)", () => {
  // THE `adpilot-shopify/` SEGMENT IS A SAFETY BOUNDARY, not decoration: the
  // configured bucket is shared with another application's live data, and a
  // bucket is one flat key space. Its own tests are in
  // lib/storage/s3-scope.test.ts; this asserts the shape the key builders emit.
  assert.equal(workspaceStoragePrefix(WS_A), `adpilot-shopify/workspaces/${WS_A}/`);
  assert.equal(
    workspaceStorageKey(WS_A, "images", "a.png"),
    `adpilot-shopify/workspaces/${WS_A}/images/a.png`,
  );
});

test("a storage key cannot traverse out of its workspace prefix", () => {
  for (const bad of ["..", "../other", "/etc", "a/b"]) {
    assert.throws(() => workspaceStorageKey(WS_A, bad), KeyScopeError, `"${bad}" should be refused`);
  }
  assert.throws(() => workspaceStorageKey(WS_A), KeyScopeError);
});

// ── the relaunch job key, BUILT AND VALIDATED rather than described ──────────

/**
 * Exactly how `POST …/relaunch` builds its idempotency key.
 *
 * DUPLICATED HERE ON PURPOSE, as a literal template. The route is a Next.js
 * route module — importing it into a unit test drags in `next/server`, the auth
 * config and five repositories — so the template is restated and pinned by a
 * source scan in `relaunch-safety.test.ts`. That scan is what keeps the two in
 * step; THIS test is what proves the shape is legal, and the difference between
 * the two mattered: the first version of the key used `:` as its separator, a
 * scan asserted that exact string, and every Confirm relaunch threw
 * `KeyScopeError` and reached the browser as a 500. A test that only reads a
 * string cannot catch a string that is wrong.
 */
function relaunchJobKey(pipelineId: string, googleCampaignId: string): string {
  return `${pipelineId}.relaunch.${googleCampaignId}`;
}

const PIPELINE = "b181b8c1-6cca-4aa5-ad0b-886e506f64bc";
const WORKSPACE = "0c0127cf-2d0d-4d5b-ad90-a4f8cadd2c92";

test("THE RELAUNCH JOB KEY IS A LEGAL KEY SEGMENT", () => {
  // The regression, as the real call the route makes rather than as a string
  // someone read. `assertKeySegment` throws on `:` because `:` is the delimiter
  // every key in this project is joined on.
  const key = relaunchJobKey(PIPELINE, "24253987127");
  assert.doesNotThrow(() => assertKeySegment(key, "job key"));
  assert.ok(!key.includes(":"));
});

test("and it survives being built into a real job id", () => {
  const id = jobId("campaign.launch", WORKSPACE, relaunchJobKey(PIPELINE, "24253987127"));
  assert.equal(
    id,
    `campaign.launch:${WORKSPACE}:${PIPELINE}.relaunch.24253987127`,
  );
  // Three segments, so BullMQ and this project's own key readers agree on where
  // the boundaries are. A key with a colon in it would have produced five.
  assert.equal(id.split(":").length, 3);
});

test("A COLON-SEPARATED KEY IS STILL REFUSED — the guard was right", () => {
  // Pinned so nobody "fixes" the throw by loosening the segment rule: a
  // caller-supplied discriminator carrying the delimiter is how one workspace's
  // key climbs into a sibling namespace.
  assert.throws(
    () => assertKeySegment(`${PIPELINE}:relaunch:24253987127`, "job key"),
    KeyScopeError,
  );
});

test("a later relaunch of a DIFFERENT campaign is a different job", () => {
  // The reason the key carries the replaced id at all: keying on the pipeline
  // alone would make the second relaunch collide with the first one's spent
  // `JobRun` row and silently do nothing.
  assert.notEqual(
    relaunchJobKey(PIPELINE, "24253987127"),
    relaunchJobKey(PIPELINE, "24253987999"),
  );
  // …and a double-clicked Confirm on the SAME campaign is one job.
  assert.equal(
    relaunchJobKey(PIPELINE, "24253987127"),
    relaunchJobKey(PIPELINE, "24253987127"),
  );
});

test("the relaunch key is distinct from a first launch's, which is the pipeline id", () => {
  assert.notEqual(relaunchJobKey(PIPELINE, "24253987127"), PIPELINE);
  assert.doesNotThrow(() => assertKeySegment(PIPELINE, "job key"));
});
