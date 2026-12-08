import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

import { checkCronAuth, MIN_CRON_SECRET_LENGTH } from "./cron-auth";

const GOOD_SECRET = "a".repeat(MIN_CRON_SECRET_LENGTH + 8);

function withSecret(value: string | undefined): void {
  if (value === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = value;
}

afterEach(() => withSecret(undefined));

// ── THE REFERENCE'S BUG, ASSERTED AS FIXED ──────────────────────────────────

test("AN UNSET CRON_SECRET REFUSES EVERY REQUEST — it does not fall back", () => {
  // `google-adsPilot` compares `auth !== \`Bearer ${process.env.CRON_SECRET}\``.
  // With the variable unset that template is the literal "Bearer undefined", so
  // ANYONE SENDING THAT HEADER AUTHENTICATES. A misconfigured deployment ships
  // an open endpoint that enumerates every Workspace.
  withSecret(undefined);

  for (const header of [
    "Bearer undefined",
    "Bearer ",
    "Bearer null",
    null,
    "",
    "Bearer anything",
  ]) {
    const result = checkCronAuth(header);
    assert.equal(result.ok, false, `header ${JSON.stringify(header)} must be refused`);
    assert.equal(result.ok === false && result.code, "not_configured");
    // 503, not 401: the caller's credential is not the problem, and answering
    // 401 sends an operator hunting for a wrong secret instead of a missing one.
    assert.equal(result.ok === false && result.status, 503);
  }
});

test("an empty CRON_SECRET is treated as unset", () => {
  withSecret("");
  const result = checkCronAuth("Bearer ");
  assert.equal(result.ok === false && result.code, "not_configured");
});

test("a short CRON_SECRET is refused rather than accepted as a placeholder", () => {
  withSecret("changeme");
  const result = checkCronAuth("Bearer changeme");
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, "secret_too_short");
  assert.equal(result.ok === false && result.status, 503);
});

// ── the happy path and the refusals ─────────────────────────────────────────

test("the correct bearer token is accepted — the check is not vacuous", () => {
  withSecret(GOOD_SECRET);
  assert.deepEqual(checkCronAuth(`Bearer ${GOOD_SECRET}`), { ok: true });
});

test("everything else is refused with ONE indistinguishable message", () => {
  withSecret(GOOD_SECRET);

  const rejected = [
    null,
    "",
    GOOD_SECRET, // no scheme
    `bearer ${GOOD_SECRET}`, // wrong case on the scheme
    `Bearer  ${GOOD_SECRET}`, // extra space
    `Bearer ${GOOD_SECRET} `, // trailing space
    `Bearer ${GOOD_SECRET}x`, // longer
    `Bearer ${GOOD_SECRET.slice(0, -1)}`, // shorter
    `Bearer ${"b".repeat(GOOD_SECRET.length)}`, // same length, wrong value
    `Basic ${GOOD_SECRET}`,
    "Bearer undefined",
  ];

  const messages = new Set<string>();
  for (const header of rejected) {
    const result = checkCronAuth(header);
    assert.equal(result.ok, false, `header ${JSON.stringify(header)} must be refused`);
    assert.equal(result.ok === false && result.status, 401);
    if (result.ok === false) messages.add(result.message);
  }

  // A caller that could tell a missing header from a wrong secret could probe
  // the shape of the credential.
  assert.equal(messages.size, 1, `expected one message, got ${[...messages].join(" | ")}`);
  assert.equal([...messages][0], "Unauthorized.");
});

test("the refusal never echoes the presented token or the expected secret", () => {
  withSecret(GOOD_SECRET);
  const presented = "Bearer PRESENTED_MARKER_VALUE";
  const result = checkCronAuth(presented);
  assert.equal(result.ok, false);
  const blob = JSON.stringify(result);
  assert.equal(blob.includes("PRESENTED_MARKER"), false);
  assert.equal(blob.includes(GOOD_SECRET), false);
});

test("a length mismatch does not throw — timingSafeEqual would", () => {
  // `crypto.timingSafeEqual` THROWS on differing lengths, which would be both a
  // timing signal and an unhandled exception in a route.
  withSecret(GOOD_SECRET);
  for (const header of ["B", "Bearer", "x".repeat(5_000)]) {
    assert.doesNotThrow(() => checkCronAuth(header));
    assert.equal(checkCronAuth(header).ok, false);
  }
});

test("the minimum length is high enough to catch a placeholder", () => {
  assert.ok(MIN_CRON_SECRET_LENGTH >= 24);
});
