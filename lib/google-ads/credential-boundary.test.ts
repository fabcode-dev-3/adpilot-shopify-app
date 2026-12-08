import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { classifyGoogleError, UNKNOWN_GOOGLE_ERROR } from "./error-details";
import * as credentials from "./credentials";
import { repoRel, readSourceText } from "../testing/source-scan";

// ─────────────────────────────────────────────────────────────────────────────
// THE CREDENTIAL BOUNDARY, ASSERTED STRUCTURALLY.
//
// The properties this file checks cannot be proved by exercising a function —
// "no route logs a token" is a statement about the whole source tree, so it is
// checked against the source tree. A static scan is a real test here, not a
// substitute for one: it fails the moment someone adds the import it forbids.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".next" || entry === ".git") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full);
  }
  return out;
}

/**
 * COMMENTS ARE STRIPPED BEFORE SCANNING, and the reason is a bug this very file
 * hit on its first run: the "no logging" test failed against
 * lib/google-ads/oauth.ts because that file's header EXPLAINS why it must not
 * log, using the words `console.error(response)` in prose. The scanner matched
 * the explanation.
 *
 * `google-adsPilot/CLAUDE.md` records the identical mistake in its own import
 * tracer — "Strip comments before tracing imports" — where a comment mentioning
 * a module made the tracer report it as reachable. Same lesson, second project.
 */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

function sourceFiles(): { path: string; rel: string; text: string }[] {
  return walk(REPO_ROOT).map((path) => ({
    path,
    rel: repoRel(REPO_ROOT, path),
    text: stripComments(readSourceText(path)),
  }));
}

const NON_TEST = () => sourceFiles().filter((f) => !/\.test\.tsx?$/.test(f.rel));

// ── who may decrypt ─────────────────────────────────────────────────────────

test("ONLY the credential boundary decrypts a stored credential", () => {
  // `lib/crypto/envelope.ts` defines it; each platform has EXACTLY ONE consumer.
  // Anything else calling it means a plaintext token exists in a file that has
  // no business holding one.
  //
  // `lib/meta-ads/credentials.ts` was added in Step 6a, and THIS TEST IS WHY
  // THE LIST IS EXPLICIT RATHER THAN A DIRECTORY PATTERN: it failed the moment
  // the Meta boundary was written, which is exactly the review prompt it exists
  // to produce. A new name here is a deliberate decision that a second module
  // may hold plaintext credential material — never something that slides in.
  //
  // `lib/shopify/credentials.ts` JOINED THE LIST IN SHOPIFY PHASE 2, AND THE
  // TIMING IS THE POINT. Phase 1 shipped that module able only to ENCRYPT,
  // because there was no Shopify API caller and a decrypt function with zero
  // callers is dead code handing out plaintext credential material. The product
  // sync is that caller, so the decrypt and its first use arrived together —
  // and this line is the deliberate decision this test exists to produce.
  const allowed = new Set([
    "lib/crypto/envelope.ts",
    "lib/google-ads/credentials.ts",
    "lib/meta-ads/credentials.ts",
    "lib/shopify/credentials.ts",
  ]);

  const offenders = NON_TEST()
    .filter((f) => /\bdecryptCredential\s*\(/.test(f.text))
    .map((f) => f.rel)
    .filter((rel) => !allowed.has(rel));

  assert.deepEqual(
    offenders,
    [],
    `these files decrypt a credential but are outside the boundary: ${offenders.join(", ")}`,
  );
});

test("no ROUTE or COMPONENT imports the envelope module at all", () => {
  const offenders = NON_TEST()
    .filter((f) => f.rel.startsWith("app/") || f.rel.startsWith("components/"))
    .filter((f) => /from ["'].*crypto\/envelope["']/.test(f.text))
    .map((f) => f.rel);

  assert.deepEqual(offenders, [], `routes/components importing envelope: ${offenders.join(", ")}`);
});

test("the boundary exposes NO getter that returns a refresh token", () => {
  // An exported getter is how a token ends up in a log line or a queue payload
  // six months later. The callback shape is what prevents it.
  const exported = Object.keys(credentials);
  for (const name of exported) {
    assert.equal(
      /^(get|read|load|fetch)?.*(RefreshToken|Plaintext|Decrypted)$/.test(name) &&
        !name.startsWith("encrypt"),
      false,
      `credentials.ts exports "${name}", which reads like a token getter`,
    );
  }
  assert.equal(exported.includes("getRefreshToken"), false);
  assert.equal(exported.includes("decryptGoogleRefreshToken"), false);
  // The intended surface IS present, so this test is not vacuous.
  assert.ok(exported.includes("withGoogleAccessToken"));
  assert.ok(exported.includes("revokeGoogleCredentialAtProvider"));
});

// ── what may be logged ──────────────────────────────────────────────────────

test("NOTHING LOGS A TOKEN, A CODE, A SECRET OR A VERIFIER", () => {
  // Matches a console call whose arguments mention a credential-ish identifier.
  const dangerous =
    /console\.(log|info|warn|error|debug)\([^)]*\b(refreshToken|accessToken|access_token|refresh_token|codeVerifier|code_verifier|clientSecret|client_secret|developerToken|developer_token|ciphertext|plaintext|TOKEN_ENCRYPTION_KEYS)\b/;

  const offenders = NON_TEST()
    .filter((f) => dangerous.test(f.text))
    .map((f) => f.rel);

  assert.deepEqual(offenders, [], `these files log credential material: ${offenders.join(", ")}`);
});

test("the OAuth transport module logs nothing at all", () => {
  // Its request bodies carry the client secret and its responses carry refresh
  // tokens. One well-meaning console.error there would put both in a log
  // aggregator forever, so the rule is zero logging in that file.
  const oauth = NON_TEST().find((f) => f.rel === "lib/google-ads/oauth.ts");
  assert.ok(oauth, "lib/google-ads/oauth.ts not found");
  assert.equal(
    /console\./.test(oauth.text),
    false,
    "lib/google-ads/oauth.ts must not log — it handles secrets and tokens",
  );
});

test("no route logs the OAuth `state` or a raw provider payload", () => {
  const offenders = NON_TEST()
    .filter((f) => f.rel.startsWith("app/"))
    .filter((f) =>
      /console\.[a-z]+\([^)]*\b(state|body|payload|response)\b\s*[,)]/.test(f.text),
    )
    .map((f) => f.rel);

  assert.deepEqual(offenders, [], `these routes log a raw value: ${offenders.join(", ")}`);
});

// ── what may be returned ────────────────────────────────────────────────────

/**
 * The text of every `NextResponse.json(...)` argument in a file, extracted by
 * balancing parentheses.
 *
 * This is the precise surface that matters. Two cruder versions of the test
 * below were wrong in opposite directions: the first flagged any file that
 * NAMED an envelope field (six false positives — presence checks and quoted
 * discriminators), the second still flagged the callback, where the field is an
 * object KEY in a repository WRITE. Writing an envelope to the database is the
 * correct thing to do with it; putting one in a response is not. So the test
 * asks about responses.
 */
function responseBodies(text: string): string[] {
  const bodies: string[] = [];
  const marker = "NextResponse.json(";
  let index = text.indexOf(marker);

  while (index !== -1) {
    let depth = 0;
    let end = index + marker.length - 1;
    for (let i = index + marker.length - 1; i < text.length; i += 1) {
      if (text[i] === "(") depth += 1;
      else if (text[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    bodies.push(text.slice(index + marker.length, end));
    index = text.indexOf(marker, end);
  }

  return bodies;
}

test("NO ENVELOPE FIELD APPEARS INSIDE ANY ROUTE RESPONSE BODY", () => {
  const ENVELOPE_FIELDS = ["refreshTokenEnc", "merchantRefreshTokenEnc", "accessTokenEnc"];
  const CREDENTIAL_WORDS = [
    ...ENVELOPE_FIELDS,
    "ciphertext",
    "codeVerifier",
    "refreshToken",
    "accessToken",
    "clientSecret",
    "developerToken",
  ];

  const offenders: string[] = [];

  for (const file of NON_TEST().filter((f) => f.rel.startsWith("app/"))) {
    for (const body of responseBodies(file.text)) {
      for (const word of CREDENTIAL_WORDS) {
        // A `Boolean(x.refreshTokenEnc)` inside a response reports PRESENCE and
        // is allowed — it is a boolean, not a fragment of the secret.
        const stripped = body.replace(/Boolean\([^)]*\)/g, "PRESENCE");
        if (new RegExp(`\\b${word}\\b`).test(stripped)) {
          offenders.push(`${file.rel}: "${word}" inside a NextResponse.json body`);
        }
      }
    }
  }

  assert.deepEqual(offenders, [], offenders.join("; "));
});

test("the response-body scanner actually finds bodies, so the test above is not vacuous", () => {
  // A scanner that silently found nothing would make the previous test pass for
  // the wrong reason. This asserts it extracts real content from a real route.
  const callback = NON_TEST().find((f) => f.rel.endsWith("connections/google/verify/route.ts"));
  assert.ok(callback, "verify route not found");
  const bodies = responseBodies(callback.text);
  assert.ok(bodies.length >= 2, `expected several response bodies, found ${bodies.length}`);
  assert.ok(
    bodies.some((b) => /connection/.test(b)),
    "expected a response body mentioning `connection`",
  );
});

test("a response body containing an envelope WOULD be caught — the scanner is proven hostile", () => {
  // Verifies the detector against a deliberately bad sample, so a future
  // regression in the scanner cannot make the real test silently permissive.
  const sample = `
    return NextResponse.json({ ok: true, refreshTokenEnc: conn.refreshTokenEnc });
  `;
  const bodies = responseBodies(sample);
  assert.equal(bodies.length, 1);
  assert.match(bodies[0], /refreshTokenEnc/);
});

test("the allow-list projection is the ONLY thing routes hand a connection to", () => {
  // Positive form of the rule above: every route that returns a connection does
  // it through toPublicGoogleConnection, never by serializing the document.
  const routesReturningConnections = NON_TEST().filter(
    (f) => f.rel.startsWith("app/api/") && /connection:/.test(f.text),
  );

  assert.ok(routesReturningConnections.length > 0, "expected some routes to return a connection");

  for (const file of routesReturningConnections) {
    assert.match(
      file.text,
      /toPublicGoogleConnection|toPublicMetaConnection|toPublicWorkspace/,
      `${file.rel} returns a connection without an allow-list projection`,
    );
    assert.equal(
      /serializeDoc\s*\(/.test(file.text),
      false,
      `${file.rel} uses serializeDoc on a connection — use toPublic*Connection`,
    );
  }
});

test("no route or component reads process.env for a Google credential directly", () => {
  // The app-level config has ONE reader (`loadGoogleOAuthApp`), so a missing
  // variable produces one message naming what is missing rather than five.
  const offenders = NON_TEST()
    .filter((f) => f.rel.startsWith("app/") || f.rel.startsWith("components/"))
    .filter((f) =>
      /process\.env\.(GOOGLE_OAUTH_CLIENT_SECRET|GOOGLE_ADS_DEVELOPER_TOKEN|TOKEN_ENCRYPTION_KEYS)/.test(
        f.text,
      ),
    )
    .map((f) => f.rel);

  assert.deepEqual(offenders, [], `direct secret env reads: ${offenders.join(", ")}`);
});

test("no component (client bundle) imports the credential boundary or the OAuth transport", () => {
  const offenders = NON_TEST()
    .filter((f) => f.rel.startsWith("components/"))
    .filter((f) => /from ["'].*google-ads\/(credentials|oauth|accounts)["']/.test(f.text))
    .map((f) => f.rel);

  assert.deepEqual(offenders, [], `components importing server-only modules: ${offenders.join(", ")}`);
});

// ── the classifier never echoes a payload ───────────────────────────────────

test("classifyGoogleError NEVER echoes the provider's own text", () => {
  const hostile = {
    reason: "TOTALLY_UNSEEN_REASON",
    message: "SECRET_LEAK_MARKER refresh_token=1//abcdef",
    error_description: "ANOTHER_LEAK_MARKER",
    metadata: { service: "LEAK_3", activation_url: "https://leak.example/LEAK_4" },
  };

  const classified = classifyGoogleError(hostile);
  const blob = JSON.stringify(classified);

  for (const marker of [
    "SECRET_LEAK_MARKER",
    "ANOTHER_LEAK_MARKER",
    "LEAK_3",
    "LEAK_4",
    "1//abcdef",
    "TOTALLY_UNSEEN_REASON",
  ]) {
    assert.equal(blob.includes(marker), false, `classifier leaked "${marker}"`);
  }
});

test("an UNSEEN reason is named `unknown`, never diagnosed", () => {
  const classified = classifyGoogleError({ reason: "SOME_NEW_GOOGLE_REASON" });
  assert.equal(classified.code, "unknown");
  assert.equal(classified.requiresReconnect, false);
  assert.match(classified.message, /Nothing about this account has been/i);
});

test("the classifier maps the codes it does know, and each carries reconnect advice", () => {
  const expectations: [string, string, boolean][] = [
    ["invalid_grant", "invalid_grant", true],
    ["insufficient_scope", "insufficient_scope", true],
    ["UNAUTHENTICATED", "unauthenticated", true],
    ["PERMISSION_DENIED", "permission_denied", true],
    ["SERVICE_DISABLED", "service_disabled", false],
    ["RESOURCE_EXHAUSTED", "rate_limited", false],
    ["NETWORK", "network", false],
  ];
  for (const [input, code, reconnect] of expectations) {
    const classified = classifyGoogleError({ code: input });
    assert.equal(classified.code, code, `${input} → ${classified.code}`);
    assert.equal(classified.requiresReconnect, reconnect, `${input} reconnect flag`);
  }
});

test("the library's own masking TypeError degrades to `unknown` rather than raw JS noise", () => {
  // `google-adsPilot/CLAUDE.md` records service.js reading
  // `error.metadata.internalRepr.get(...)` without an optional chain, which
  // replaces Google's actionable message with an opaque TypeError.
  const masked = new TypeError("Cannot read properties of undefined (reading 'get')");
  const classified = classifyGoogleError(masked);
  assert.equal(classified.code, "unknown");
  assert.equal(classified.message, UNKNOWN_GOOGLE_ERROR.message);
});

test("null, undefined and junk all classify as unknown without throwing", () => {
  for (const input of [null, undefined, 0, "", [], {}]) {
    const classified = classifyGoogleError(input);
    assert.equal(classified.code, "unknown");
  }
});

test("the SERVICE_DISABLED message does not carry a project number or activation URL", () => {
  // Those come from the provider payload, and this project does not pass
  // provider payloads to users. The code goes in the server log; an operator
  // looks it up.
  const classified = classifyGoogleError({ reason: "SERVICE_DISABLED" });
  assert.equal(classified.code, "service_disabled");
  assert.equal(/https?:\/\//.test(classified.message), false);
  assert.equal(/projects\//.test(classified.message), false);
  assert.equal(/\d{6,}/.test(classified.message), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// The same double-classification defect, on the Google side. Present since
// lib/google-ads/api.ts was written in Step 5; found in Step 6a.
// ─────────────────────────────────────────────────────────────────────────────

test("AN ALREADY-CLASSIFIED GOOGLE ERROR IS RETURNED UNCHANGED", () => {
  // `sendRequest` classifies a Google error body and throws a
  // `GoogleAdsRequestError` carrying the verdict; `withGoogleAccessToken`'s
  // catch re-classified the wrapper, which has no `code`/`reason`/`status`, so
  // the answer became `unknown` — and `unknown` has `requiresReconnect: false`,
  // so a revoked refresh token never degraded the connection to `error` from an
  // ordinary Ads API call.
  const verdict = classifyGoogleError({ code: "invalid_grant" });
  assert.equal(verdict.code, "invalid_grant");
  assert.equal(verdict.requiresReconnect, true);

  const wrapper = Object.assign(new Error(verdict.message), {
    name: "GoogleAdsRequestError",
    classified: verdict,
    httpStatus: 401,
  });

  const unwrapped = classifyGoogleError(wrapper);
  assert.equal(unwrapped.code, "invalid_grant", "the verdict was discarded");
  assert.equal(unwrapped.requiresReconnect, true);
});

test("a malformed `classified` field is ignored on the Google side too", () => {
  for (const hostile of [
    { classified: "invalid_grant" },
    { classified: {} },
    { classified: { code: 190, message: "x", requiresReconnect: true } },
  ]) {
    assert.equal(classifyGoogleError(hostile).code, "unknown", JSON.stringify(hostile));
  }
});
