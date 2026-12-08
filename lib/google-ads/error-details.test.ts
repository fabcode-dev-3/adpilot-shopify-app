import { test } from "node:test";
import assert from "node:assert/strict";

import { classifyGoogleError, UNKNOWN_GOOGLE_ERROR } from "./error-details";
import { CONNECTION_ERROR_CODE_VALUES } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// THE REAL DEFECT — found by running the account picker against a real
// developer token: every real Google error is `{ error: {...} }`, and
// `extractReason` never opened that envelope. `e.reason` / `e.errors` were
// checked against the WRAPPER, which has neither, so every real failure fell
// through to `unknown` no matter what Google actually said.
// ─────────────────────────────────────────────────────────────────────────────

test("THE WRAPPED `{ error: {...} } ` ENVELOPE IS UNWRAPPED — the actual bug", () => {
  // This is exactly the shape `response.json()` returns from a real Google Ads
  // REST error, and exactly what both `sendRequest` and the account picker
  // pass to the classifier.
  const wrapped = { error: { code: 403, message: "…", status: "PERMISSION_DENIED" } };
  assert.equal(classifyGoogleError(wrapped).code, "permission_denied");

  // Before the fix this produced `unknown`: `e.reason` / `e.errors` /
  // `e.status` were all read off the OUTER envelope, which has none of them.
  assert.notEqual(classifyGoogleError(wrapped).code, "unknown");
});

test("an already-unwrapped error object still classifies (unaffected)", () => {
  assert.equal(classifyGoogleError({ status: "PERMISSION_DENIED" }).code, "permission_denied");
});

test("google.rpc.ErrorInfo `reason` nested in `details[]`, inside the envelope", () => {
  const wrapped = {
    error: {
      code: 403,
      status: "PERMISSION_DENIED",
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "invalid_grant" }],
    },
  };
  // The more specific `details[].reason` wins over the generic `status`.
  assert.equal(classifyGoogleError(wrapped).code, "invalid_grant");
});

test("a GoogleAdsFailure detail's `errors[].errorCode` is read, nested in `details[]`", () => {
  // The real shape of an Ads-specific failure: an rpc.Status whose `details[]`
  // carries a `GoogleAdsFailure` with its own `errors[]` array — not a bare
  // `reason` field, and not `errors` directly on `error`.
  const wrapped = {
    error: {
      code: 403,
      message: "The caller does not have permission",
      status: "PERMISSION_DENIED",
      details: [
        {
          "@type": "type.googleapis.com/google.ads.googleads.v21.errors.GoogleAdsFailure",
          errors: [{ errorCode: { authorizationError: "USER_PERMISSION_DENIED" } }],
        },
      ],
    },
  };
  assert.equal(classifyGoogleError(wrapped).code, "permission_denied");
});

test("an `errors[].errorCode` array already unwrapped (a caller that pre-extracted) still works", () => {
  assert.equal(
    classifyGoogleError({ errors: [{ errorCode: { authorizationError: "USER_PERMISSION_DENIED" } }] })
      .code,
    "permission_denied",
  );
});

test("the bare RPC status name is a last resort when there is no `details[]` at all", () => {
  assert.equal(classifyGoogleError({ error: { code: 429, status: "RESOURCE_EXHAUSTED" } }).code, "rate_limited");
});

test("`details[].reason` wins over the outer `status` when both are present", () => {
  const wrapped = {
    error: {
      status: "PERMISSION_DENIED",
      details: [{ reason: "SERVICE_DISABLED" }],
    },
  };
  assert.equal(classifyGoogleError(wrapped).code, "service_disabled");
});

// ── every classification's code is in the closed set, and nothing throws ────

test("every classification's code is in the CLOSED set", () => {
  const inputs: unknown[] = [
    { error: { status: "PERMISSION_DENIED" } },
    { error: { status: "UNAUTHENTICATED" } },
    { error: { status: "RESOURCE_EXHAUSTED" } },
    { error: { code: 400, status: "INVALID_ARGUMENT" } },
    { error: { details: [{ errors: [{ errorCode: { authorizationError: "DEVELOPER_TOKEN_NOT_APPROVED" } }] }] } },
    { code: "NETWORK" },
    { code: "invalid_grant" },
    null,
    undefined,
    "junk",
    42,
    [],
    {},
    new Error("boom"),
  ];

  for (const input of inputs) {
    const classified = classifyGoogleError(input);
    assert.ok(
      (CONNECTION_ERROR_CODE_VALUES as readonly string[]).includes(classified.code),
      `"${classified.code}" is not in the closed set`,
    );
    assert.ok(classified.message.length > 10, "every classification needs a sentence");
  }
});

// ── an unrecognised reason is named, never diagnosed ────────────────────────

test("AN UNRECOGNISED REASON IS `unknown` AND CONCLUDES NOTHING", () => {
  // `DEVELOPER_TOKEN_NOT_APPROVED` is real and reachable now, but it is not in
  // our closed set — an unseen reason must not be guessed at.
  const classified = classifyGoogleError({
    error: {
      status: "PERMISSION_DENIED",
      details: [{ errors: [{ errorCode: { authorizationError: "DEVELOPER_TOKEN_NOT_APPROVED" } }] }],
    },
  });
  // `details[].errors[].errorCode` wins over the outer `status`, and the
  // specific reason is unrecognised — so this must stay `unknown`, not fall
  // back to matching the outer status.
  assert.equal(classified.code, "unknown");
  assert.deepEqual(classified, UNKNOWN_GOOGLE_ERROR);
});

test("null, undefined and junk all classify as unknown without throwing", () => {
  for (const input of [null, undefined, 0, "", [], {}, true, { error: null }, { error: "x" }]) {
    assert.doesNotThrow(() => classifyGoogleError(input));
    assert.equal(classifyGoogleError(input).code, "unknown");
  }
});

// ── the TypeError masking case still degrades honestly ──────────────────────

test("the upstream library's masking TypeError still degrades to unknown", () => {
  const err = new TypeError("Cannot read properties of undefined (reading 'get')");
  assert.equal(classifyGoogleError(err).code, "unknown");
});

test("a TypeError that is not the masking bug is still unknown, not thrown", () => {
  assert.doesNotThrow(() => classifyGoogleError(new TypeError("something else entirely")));
});

// ── the already-classified passthrough, unaffected by the envelope fix ──────

test("AN ALREADY-CLASSIFIED ERROR IS RETURNED UNCHANGED, NOT RE-CLASSIFIED", () => {
  const verdict = classifyGoogleError({ error: { status: "PERMISSION_DENIED" } });
  assert.equal(verdict.code, "permission_denied");

  const wrapper = Object.assign(new Error(verdict.message), {
    name: "GoogleAdsRequestError",
    classified: verdict,
  });

  assert.deepEqual(classifyGoogleError(wrapper), verdict);
});

// ── never a raw payload ──────────────────────────────────────────────────────

test("no message anywhere echoes an unrecognised detail's own text", () => {
  const classified = classifyGoogleError({
    error: {
      status: "SOME_FUTURE_STATUS_LEAK_MARKER",
      message: "MESSAGE_LEAK_MARKER",
      details: [{ errors: [{ errorCode: { someError: "CODE_LEAK_MARKER" } }] }],
    },
  });
  const blob = JSON.stringify(classified);
  for (const marker of ["SOME_FUTURE_STATUS_LEAK_MARKER", "MESSAGE_LEAK_MARKER", "CODE_LEAK_MARKER"]) {
    assert.equal(blob.includes(marker), false, `classifier leaked "${marker}"`);
  }
});

test("a token issued to a different OAuth client is a RECONNECT, not 'try again shortly'", () => {
  // Google answers `unauthorized_client` when a refresh token is presented by a
  // client other than the one that issued it (the client was replaced/deleted).
  const classified = classifyGoogleError({ code: "unauthorized_client" });
  assert.equal(classified.requiresReconnect, true);
  assert.notEqual(classified.code, "unknown");
  assert.match(classified.message, /Reconnect/);
});
