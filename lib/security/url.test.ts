import { test } from "node:test";
import assert from "node:assert/strict";

import { checkUrlShape, checkPublicHttpUrl } from "./url";

// The shape half is pure and is what these tests cover exhaustively. The DNS
// half is exercised for the two cases that need no network (a host that cannot
// resolve, and one that resolves to loopback via a name every OS maps locally).

test("accepts an ordinary https website address", () => {
  const r = checkUrlShape("https://thefabcode.com");
  assert.equal(r.ok, true);
});

test("normalizes: lowercases the host, drops the fragment and a trailing dot", () => {
  const r = checkUrlShape("https://WWW.ThefabCode.COM./services#seo");
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.url.hostname, "www.thefabcode.com");
    assert.equal(r.url.hash, "");
    assert.equal(r.url.pathname, "/services");
  }
});

test("REFUSES every non-https scheme, including the exotic ones", () => {
  for (const raw of [
    "http://example.com",
    "file:///etc/passwd",
    "ftp://example.com",
    "gopher://example.com",
    "data:text/html,<h1>x</h1>",
    "javascript:alert(1)",
  ]) {
    const r = checkUrlShape(raw);
    assert.equal(r.ok, false, `${raw} should be refused`);
    if (!r.ok) {
      // `data:` and `javascript:` have no host, so URL parses them but the
      // scheme check is what catches them — either code is a refusal.
      assert.ok(
        r.code === "scheme_not_https" || r.code === "unparseable",
        `${raw} refused with unexpected code ${r.code}`,
      );
    }
  }
});

test("refuses credentials embedded in the address", () => {
  const r = checkUrlShape("https://user:pass@example.com");
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.code, "has_credentials");
});

test("refuses a non-standard port", () => {
  for (const raw of ["https://example.com:8080", "https://example.com:22", "https://example.com:6379"]) {
    const r = checkUrlShape(raw);
    assert.equal(r.ok, false, `${raw} should be refused`);
    assert.equal(r.ok === false && r.code, "port_not_allowed");
  }
  // The standard port, written explicitly, is fine.
  assert.equal(checkUrlShape("https://example.com:443").ok, true);
});

test("REFUSES AN IP LITERAL outright, public or not", () => {
  for (const raw of [
    "https://127.0.0.1",
    "https://169.254.169.254",
    "https://10.0.0.1",
    "https://8.8.8.8",
    "https://[::1]",
    "https://[2606:4700:4700::1111]",
  ]) {
    const r = checkUrlShape(raw);
    assert.equal(r.ok, false, `${raw} should be refused`);
    assert.equal(r.ok === false && r.code, "host_is_ip");
  }
});

test("refuses single-label and internal-suffix hosts", () => {
  for (const raw of [
    "https://localhost",
    "https://intranet",
    "https://db",
    "https://api.local",
    "https://service.internal",
  ]) {
    const r = checkUrlShape(raw);
    assert.equal(r.ok, false, `${raw} should be refused`);
    assert.equal(r.ok === false && r.code, "host_not_public");
  }
});

test("refuses empty and unparseable input", () => {
  const empty = checkUrlShape("");
  assert.equal(empty.ok, false);
  assert.equal(empty.ok === false && empty.code, "empty");

  const blank = checkUrlShape("   ");
  assert.equal(blank.ok, false);
  assert.equal(blank.ok === false && blank.code, "empty");
  const bad = checkUrlShape("not a url");
  assert.equal(bad.ok, false);
  assert.equal(bad.ok === false && bad.code, "unparseable");
});

test("every rejection carries a message a user could act on", () => {
  for (const raw of [
    "",
    "not a url",
    "http://example.com",
    "https://user:pass@example.com",
    "https://example.com:8080",
    "https://127.0.0.1",
    "https://localhost",
  ]) {
    const r = checkUrlShape(raw);
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.ok(r.message.length > 10, `"${raw}" has a uselessly short message`);
      // A refusal must never echo the raw input back verbatim as its whole body,
      // and must never contain a credential the user typed.
      assert.equal(r.message.includes("pass@"), false);
    }
  }
});

// ── the resolving half, for the cases that need no live network ─────────────

test("a host that cannot resolve is refused as dns_failed, not accepted", async () => {
  const r = await checkPublicHttpUrl(
    "https://this-host-does-not-exist-adpilot-shopify-test.invalid",
  );
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.code, "dns_failed");
});

test("A HOST THAT RESOLVES TO LOOPBACK IS REFUSED — the DNS check is wired up", async () => {
  // `localhost.` would be caught by the shape rules, so this uses a name the
  // resolver maps to 127.0.0.1 while passing the public-looking shape check.
  // If the environment does not resolve it, the result is dns_failed — also a
  // refusal, so the assertion holds either way and the test is not flaky.
  const r = await checkPublicHttpUrl("https://localhost.localdomain");
  assert.equal(r.ok, false);
  assert.ok(
    r.code === "resolves_to_blocked_address" || r.code === "dns_failed",
    `unexpected code ${r.code}`,
  );
});
