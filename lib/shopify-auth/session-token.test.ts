import { test } from "node:test";
import assert from "node:assert/strict";
import { bearerToken, verifySessionToken } from "./session-token";
import { TEST_APP, signSessionToken } from "./test-helpers";

const app = { apiKey: TEST_APP.apiKey, apiSecret: TEST_APP.apiSecret };

test("a valid token yields the shop from dest, the staff sub and the session id", () => {
  const r = verifySessionToken(signSessionToken(), app);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.session.shop, "demo-shop.myshopify.com");
  assert.equal(r.session.staffUserId, "42");
  assert.equal(r.session.sessionId, "sid-1");
});

test("missing and malformed tokens are refused", () => {
  assert.deepEqual(verifySessionToken(null, app), { ok: false, reason: "missing" });
  assert.deepEqual(verifySessionToken("a.b", app), { ok: false, reason: "malformed" });
  assert.deepEqual(verifySessionToken("a..c", app), { ok: false, reason: "malformed" });
  assert.deepEqual(verifySessionToken("a!.b.c", app), { ok: false, reason: "malformed" });
});

test("a token signed with another secret is refused", () => {
  const r = verifySessionToken(signSessionToken({}, { secret: "someone-elses-secret" }), app);
  assert.deepEqual(r, { ok: false, reason: "bad_signature" });
});

test("alg none and other algorithms are refused", () => {
  assert.deepEqual(verifySessionToken(signSessionToken({}, { header: { alg: "none" } }), app), {
    ok: false,
    reason: "bad_algorithm",
  });
  assert.deepEqual(verifySessionToken(signSessionToken({}, { header: { alg: "HS512" } }), app), {
    ok: false,
    reason: "bad_algorithm",
  });
});

test("a tampered payload fails the signature", () => {
  const [h, , s] = signSessionToken().split(".");
  const forged = Buffer.from(JSON.stringify({ dest: "https://victim.myshopify.com" })).toString("base64url");
  assert.deepEqual(verifySessionToken(`${h}.${forged}.${s}`, app), { ok: false, reason: "bad_signature" });
});

test("exp and nbf are enforced with a 10 second tolerance", () => {
  const now = new Date("2026-12-04T12:00:00Z");
  const nowS = Math.floor(now.getTime() / 1000);
  assert.equal(verifySessionToken(signSessionToken({ exp: nowS - 5 }, { now }), app, now).ok, true);
  assert.deepEqual(verifySessionToken(signSessionToken({ exp: nowS - 11 }, { now }), app, now), {
    ok: false,
    reason: "expired",
  });
  assert.deepEqual(verifySessionToken(signSessionToken({ nbf: nowS + 11 }, { now }), app, now), {
    ok: false,
    reason: "not_yet_valid",
  });
  assert.deepEqual(verifySessionToken(signSessionToken({ exp: "soon" }, { now }), app, now), {
    ok: false,
    reason: "expired",
  });
});

test("a token for another app (aud) is refused", () => {
  assert.deepEqual(verifySessionToken(signSessionToken({ aud: "other-app" }), app), {
    ok: false,
    reason: "wrong_audience",
  });
});

test("iss and dest must name the same host, and it must be a myshopify.com shop", () => {
  assert.deepEqual(verifySessionToken(signSessionToken({ iss: "https://other-shop.myshopify.com/admin" }), app), {
    ok: false,
    reason: "iss_dest_mismatch",
  });
  assert.deepEqual(
    verifySessionToken(signSessionToken({ iss: "https://evil.example.com/admin", dest: "https://evil.example.com" }), app),
    { ok: false, reason: "dest_not_shop" },
  );
  assert.deepEqual(verifySessionToken(signSessionToken({ dest: "not a url" }), app), {
    ok: false,
    reason: "bad_dest_or_iss",
  });
});

test("no failure result contains the token", () => {
  const token = signSessionToken({ aud: "other-app" });
  const r = verifySessionToken(token, app);
  assert.equal(JSON.stringify(r).includes(token.split(".")[1]), false);
});

test("an absent sub reads as null, never as a made-up id", () => {
  const r = verifySessionToken(signSessionToken({ sub: undefined, sid: "" }), app);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.session.staffUserId, null);
    assert.equal(r.session.sessionId, null);
  }
});

test("bearerToken reads only a well-formed Bearer header", () => {
  assert.equal(bearerToken("Bearer abc.def.ghi"), "abc.def.ghi");
  assert.equal(bearerToken("bearer abc"), "abc");
  assert.equal(bearerToken("Basic abc"), null);
  assert.equal(bearerToken("Bearer a b"), null);
  assert.equal(bearerToken(null), null);
});
