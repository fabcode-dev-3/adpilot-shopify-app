import { test } from "node:test";
import assert from "node:assert/strict";

import { classifyMetaError, UNKNOWN_META_ERROR } from "./error-details";
import { CONNECTION_ERROR_CODE_VALUES } from "../domain/vocabulary";

// ── the payload never escapes ───────────────────────────────────────────────

test("THE CLASSIFIER NEVER ECHOES META'S OWN TEXT", () => {
  // A Graph error carries `message`, `error_user_msg`, `error_user_title`,
  // `fbtrace_id` and often an echo of the request — which for a campaign
  // mutate is the merchant's own targeting and budget.
  const hostile = {
    error: {
      message: "SECRET_LEAK_MARKER access_token=EAABwzLix",
      type: "OAuthException",
      code: 190,
      error_subcode: 463,
      error_user_title: "ANOTHER_LEAK_MARKER",
      error_user_msg: "THIRD_LEAK_MARKER",
      fbtrace_id: "TRACE_LEAK_MARKER",
      // A request echo, which is the worst of it.
      request: { targeting: { interests: ["LEAK_INTEREST"] }, daily_budget: 999 },
    },
  };

  const blob = JSON.stringify(classifyMetaError(hostile));

  for (const marker of [
    "SECRET_LEAK_MARKER",
    "ANOTHER_LEAK_MARKER",
    "THIRD_LEAK_MARKER",
    "TRACE_LEAK_MARKER",
    "LEAK_INTEREST",
    "EAABwzLix",
    "999",
  ]) {
    assert.equal(blob.includes(marker), false, `classifier leaked "${marker}"`);
  }
});

test("every classification's code is in the CLOSED set", () => {
  const inputs: unknown[] = [
    { error: { code: 190, error_subcode: 463 } },
    { error: { code: 200 } },
    { error: { code: 17 } },
    { error: { code: 368 } },
    { error: { code: 2635 } },
    { error: { code: 1487390 } },
    { error: { type: "OAuthException", code: 99999 } },
    { status: 401 },
    { status: 429 },
    null,
    undefined,
    "junk",
    42,
    [],
    {},
    new Error("boom"),
  ];

  for (const input of inputs) {
    const classified = classifyMetaError(input);
    assert.ok(
      (CONNECTION_ERROR_CODE_VALUES as readonly string[]).includes(classified.code),
      `"${classified.code}" is not in the closed set`,
    );
    assert.ok(classified.message.length > 20, "every classification needs a sentence");
  }
});

// ── the subcode is the useful part ──────────────────────────────────────────

test("EACH `190` SUBCODE GETS ITS OWN SENTENCE", () => {
  // Four different causes a merchant can recognise. Collapsing them all to
  // "reconnect" loses the only piece of information that says why.
  const messages = new Map<number, string>();
  for (const subcode of [458, 459, 460, 463, 464, 467]) {
    const classified = classifyMetaError({ error: { code: 190, error_subcode: subcode } });
    assert.equal(classified.code, "invalid_grant", String(subcode));
    assert.equal(classified.requiresReconnect, true, String(subcode));
    assert.equal(classified.retryable, false, String(subcode));
    messages.set(subcode, classified.message);
  }

  assert.equal(new Set(messages.values()).size, messages.size, "two subcodes share a sentence");
  assert.match(messages.get(458) ?? "", /access was removed/i);
  assert.match(messages.get(460) ?? "", /password changed/i);
  assert.match(messages.get(463) ?? "", /expired/i);
  assert.match(messages.get(463) ?? "", /60 days/);
});

test("the subcode wins over the top-level code, being more specific", () => {
  const generic = classifyMetaError({ error: { code: 190 } });
  const specific = classifyMetaError({ error: { code: 190, error_subcode: 460 } });
  assert.notEqual(generic.message, specific.message);
});

// ── retryable and requiresReconnect are INDEPENDENT ────────────────────────

test("A RATE LIMIT IS RETRYABLE AND NEEDS NO RECONNECT", () => {
  // The distinction that stops a throttle being reported to a merchant as a
  // broken connection.
  for (const code of [4, 17, 32, 341]) {
    const classified = classifyMetaError({ error: { code } });
    assert.equal(classified.code, "rate_limited", String(code));
    assert.equal(classified.requiresReconnect, false, String(code));
    assert.equal(classified.retryable, true, String(code));
    assert.match(classified.message, /nothing was changed/i);
  }
});

test("A BLOCKED ACCOUNT NEEDS NEITHER — it is not retryable and not our problem", () => {
  const classified = classifyMetaError({ error: { code: 368 } });
  assert.equal(classified.code, "account_suspended");
  assert.equal(classified.requiresReconnect, false);
  assert.equal(classified.retryable, false);
  assert.match(classified.message, /resolved there/i);
});

test("a permission error asks for a reconnect and is not retryable", () => {
  const classified = classifyMetaError({ error: { code: 200 } });
  assert.equal(classified.code, "permission_denied");
  assert.equal(classified.requiresReconnect, true);
  assert.equal(classified.retryable, false);
  // NAMES THE PAGE TOO. The measured failure was a Page permission (#200 /
  // 1487194) on an ad account the user fully managed — "check the ad account"
  // alone sent them to the wrong object.
  assert.match(classified.message, /ad account, or on the Facebook Page the ad runs from/);
  assert.match(classified.message, /Reconnect/);
});

test("a sunset API version blames OUR configuration, not the account", () => {
  const classified = classifyMetaError({ error: { code: 2635 } });
  assert.equal(classified.code, "service_disabled");
  assert.match(classified.message, /our configuration/i);
  assert.match(classified.message, /nothing about it has been concluded/i);
});

// ── an unseen code is NAMED, never diagnosed ────────────────────────────────

test("AN UNMAPPED CODE IS `unknown` AND CONCLUDES NOTHING", () => {
  const classified = classifyMetaError({ error: { code: 987654 } });
  assert.equal(classified.code, "unknown");
  assert.equal(classified.requiresReconnect, false);
  assert.match(classified.message, /does not recognise/i);
  assert.match(classified.message, /nothing about your account has been concluded/i);
});

test("an unmapped code WITH `OAuthException` is NOT read as a dead token", () => {
  // `OAuthException` is Meta's error TYPE for most Graph refusals — including a
  // plain parameter error (#100). Reading it as a dead token is what reported a
  // too-low budget as `invalid_grant` and marked a working connection broken.
  const classified = classifyMetaError({ error: { type: "OAuthException", code: 99999 } });
  assert.notEqual(classified.code, "invalid_grant");
  assert.equal(classified.requiresReconnect, false);
});

test("THE 2026-09-24 LAUNCH: #100/1885272 is BUDGET_TOO_LOW, never a reconnect", () => {
  // The exact Graph error the ad set create returned, replayed validate-only.
  const classified = classifyMetaError({
    status: 400,
    error: { type: "OAuthException", code: 100, error_subcode: 1885272, message: "Invalid parameter" },
  });
  assert.equal(classified.code, "budget_too_low");
  assert.equal(classified.requiresReconnect, false);
  assert.equal(classified.retryable, false);
  assert.match(classified.message, /daily budget/i);
  assert.match(classified.message, /not duplicated/i);
});

test("THE 2026-12-11 LAUNCH: #100/1885183 is APP_IN_DEVELOPMENT — names the Meta app mode, never a reconnect", () => {
  // The exact Graph error a validate-only ad creative returned for a Page post while the Meta app
  // was in Development mode. The campaign validated; only the creative was refused.
  const classified = classifyMetaError({
    status: 400,
    error: {
      type: "OAuthException",
      code: 100,
      error_subcode: 1885183,
      message: "Invalid parameter",
      error_user_title: "Ads creative post was created by an app that is in development mode",
      error_user_msg: "LEAK_MARKER_USER_MSG It must be in public to create this ad.",
    },
  });
  assert.equal(classified.code, "app_in_development");
  assert.equal(classified.requiresReconnect, false);
  assert.equal(classified.retryable, false);
  assert.match(classified.message, /Development mode/);
  assert.match(classified.message, /switch App Mode to Live/);
  assert.match(classified.message, /connection and ad settings are fine/);
  // Our sentence only — Meta's own text never escapes.
  assert.doesNotMatch(JSON.stringify(classified), /LEAK_MARKER/);
});

test("app_in_development reads back from its STORED code, and a retry is pointless (terminal)", async () => {
  const { describeMetaFailureCode } = await import("./error-details");
  const { PLATFORM_FAILURE_CLASSIFICATION } = await import("../queue/retry");
  assert.match(describeMetaFailureCode("app_in_development"), /App Mode to Live/);
  assert.equal(PLATFORM_FAILURE_CLASSIFICATION.app_in_development, "terminal");
});

test("a #100 parameter error is INVALID_REQUEST, not an auth failure", () => {
  const classified = classifyMetaError({ error: { type: "OAuthException", code: 100, error_subcode: 12345 } });
  assert.equal(classified.code, "invalid_request");
  assert.equal(classified.requiresReconnect, false);
});

test("#190 is still a dead token — the reconnect path is unchanged", () => {
  const classified = classifyMetaError({ error: { type: "OAuthException", code: 190 } });
  assert.equal(classified.code, "invalid_grant");
  assert.equal(classified.requiresReconnect, true);
});

test("HTTP status is the last resort, for the two unambiguous classes only", () => {
  assert.equal(classifyMetaError({ status: 401 }).code, "unauthenticated");
  assert.equal(classifyMetaError({ status: 403 }).code, "unauthenticated");
  assert.equal(classifyMetaError({ status: 429 }).code, "rate_limited");
  // A 500 is NOT interpreted — it says nothing about the credential.
  assert.equal(classifyMetaError({ status: 500 }).code, "unknown");
});

test("codes serialized as strings still classify — Graph does both", () => {
  assert.equal(classifyMetaError({ error: { code: "190", error_subcode: "463" } }).code, "invalid_grant");
});

test("a network failure is `network` and retryable, not a dead credential", () => {
  const aborted = new Error("timed out");
  aborted.name = "AbortError";
  const classified = classifyMetaError(aborted);
  assert.equal(classified.code, "network");
  assert.equal(classified.retryable, true);
  assert.equal(classified.requiresReconnect, false);
  assert.match(classified.message, /could not be reached/i);
});

test("null, undefined and junk all classify as unknown without throwing", () => {
  for (const input of [null, undefined, 0, "", [], {}, true]) {
    assert.doesNotThrow(() => classifyMetaError(input));
    assert.equal(classifyMetaError(input).code, "unknown");
  }
  assert.equal(classifyMetaError({}).message, UNKNOWN_META_ERROR.message);
});

test("no message anywhere carries a Facebook URL or a trace id shape", () => {
  // Those come from provider payloads, and this project does not pass those to
  // users. Same rule as the Google SERVICE_DISABLED message.
  for (const input of [
    { error: { code: 190, error_subcode: 463 } },
    { error: { code: 200 } },
    { error: { code: 368 } },
    { error: { code: 17 } },
    {},
  ]) {
    const message = classifyMetaError(input).message;
    assert.equal(/https?:\/\//.test(message), false, message);
    assert.equal(/fbtrace/i.test(message), false, message);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// The double-classification defect, found by a live Graph call in Step 6a.
// ─────────────────────────────────────────────────────────────────────────────

test("AN ALREADY-CLASSIFIED ERROR IS RETURNED UNCHANGED, NOT RE-CLASSIFIED", () => {
  // The transport classifies a Graph body and throws a wrapper carrying the
  // verdict; the credential boundary's catch then classified THE WRAPPER, which
  // has no `code`/`subcode`/`type` — so the right answer was computed and
  // discarded for `unknown`. `unknown` has `requiresReconnect: false`, which
  // meant a revoked token never degraded the connection from an ordinary API
  // call. Found live: the ad-account picker reported `unknown` for a token Meta
  // had plainly rejected.
  const verdict = classifyMetaError({
    error: { code: 190, error_subcode: 463, type: "OAuthException" },
  });
  assert.equal(verdict.code, "invalid_grant");
  assert.equal(verdict.requiresReconnect, true);

  // Wrapped the way the transport wraps it.
  const wrapper = Object.assign(new Error(verdict.message), {
    name: "MetaGraphError",
    classified: verdict,
    httpStatus: 400,
  });

  const unwrapped = classifyMetaError(wrapper);
  assert.equal(unwrapped.code, "invalid_grant", "the verdict was discarded");
  assert.equal(unwrapped.requiresReconnect, true, "the connection would not degrade");
  assert.deepEqual(unwrapped, verdict);
});

test("the unwrap is duck-typed, so it survives serialization", () => {
  // A verdict that travelled through a job payload or a structured log is no
  // longer the original class, and must still be recognised.
  const plain = {
    classified: {
      code: "rate_limited",
      message: "x".repeat(40),
      requiresReconnect: false,
      retryable: true,
    },
  };
  assert.equal(classifyMetaError(plain).code, "rate_limited");
});

test("A MALFORMED `classified` FIELD IS IGNORED, NOT TRUSTED", () => {
  // Otherwise any object with a `classified` key could dictate the verdict —
  // including something built from a provider payload.
  for (const hostile of [
    { classified: "invalid_grant" },
    { classified: null },
    { classified: {} },
    { classified: { code: "invalid_grant" } },
    { classified: { code: 190, message: "x", requiresReconnect: true, retryable: false } },
    { classified: { code: "invalid_grant", message: "x", requiresReconnect: "yes", retryable: false } },
  ]) {
    assert.equal(classifyMetaError(hostile).code, "unknown", JSON.stringify(hostile));
  }
});
