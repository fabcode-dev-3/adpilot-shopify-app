import { test } from "node:test";
import assert from "node:assert/strict";

import {
  parseIpv4,
  blockedIpv4Reason,
  blockedIpv6Reason,
  blockedIpReason,
  describeIpBlockReason,
  CLOUD_METADATA_IPV4,
} from "./ip";

test("THE CLOUD METADATA ENDPOINT is blocked, and named specifically", () => {
  // The single most important entry. Named rather than folded into link-local
  // so the refusal message can say what it refused.
  assert.equal(blockedIpv4Reason(CLOUD_METADATA_IPV4), "cloud_metadata");
  assert.equal(blockedIpv4Reason("169.254.169.254"), "cloud_metadata");
});

test("loopback, private, link-local, CGNAT, multicast, reserved are all blocked", () => {
  const cases: [string, string][] = [
    ["127.0.0.1", "loopback"],
    ["127.1.2.3", "loopback"],
    ["0.0.0.0", "unspecified"],
    ["10.0.0.1", "private"],
    ["10.255.255.255", "private"],
    ["172.16.0.1", "private"],
    ["172.31.255.255", "private"],
    ["192.168.1.1", "private"],
    ["169.254.1.1", "link_local"],
    ["100.64.0.1", "cgnat"],
    ["100.127.255.255", "cgnat"],
    ["192.0.2.1", "reserved"],
    ["198.18.0.1", "reserved"],
    ["198.51.100.1", "reserved"],
    ["203.0.113.1", "reserved"],
    ["224.0.0.1", "multicast"],
    ["239.255.255.255", "multicast"],
    ["240.0.0.1", "reserved"],
    ["255.255.255.255", "reserved"],
  ];
  for (const [ip, reason] of cases) {
    assert.equal(blockedIpv4Reason(ip), reason, `${ip} should be ${reason}`);
  }
});

test("ordinary public IPv4 addresses are allowed — the guard is not a blanket refusal", () => {
  for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.15.0.1", "172.32.0.1", "100.63.255.255", "100.128.0.1", "11.0.0.1"]) {
    assert.equal(blockedIpv4Reason(ip), null, `${ip} should be allowed`);
  }
});

test("172.16/12 and 100.64/10 boundaries are exact, in both directions", () => {
  // Off-by-one here means either blocking a customer's real host or allowing an
  // internal one, so the edges are asserted rather than assumed.
  assert.equal(blockedIpv4Reason("172.15.255.255"), null);
  assert.equal(blockedIpv4Reason("172.16.0.0"), "private");
  assert.equal(blockedIpv4Reason("172.31.255.255"), "private");
  assert.equal(blockedIpv4Reason("172.32.0.0"), null);

  assert.equal(blockedIpv4Reason("100.63.255.255"), null);
  assert.equal(blockedIpv4Reason("100.64.0.0"), "cgnat");
  assert.equal(blockedIpv4Reason("100.127.255.255"), "cgnat");
  assert.equal(blockedIpv4Reason("100.128.0.0"), null);
});

test("LEADING ZEROS are refused, because two parsers disagree about them", () => {
  // 0177.0.0.1 is octal 127.0.0.1 to some resolvers and decimal 177 to others.
  // A value whose meaning depends on the parser must never reach a fetch.
  assert.equal(parseIpv4("0177.0.0.1"), null);
  assert.equal(blockedIpv4Reason("0177.0.0.1"), "unparseable");
  assert.equal(blockedIpv4Reason("010.0.0.1"), "unparseable");
  assert.equal(blockedIpv4Reason("127.00.0.1"), "unparseable");
  // A bare zero octet is legitimate and must still parse.
  assert.deepEqual(parseIpv4("10.0.0.1"), [10, 0, 0, 1]);
});

test("malformed IPv4 is refused rather than guessed at", () => {
  for (const ip of ["", "1.2.3", "1.2.3.4.5", "256.1.1.1", "1.2.3.999", "a.b.c.d", "1.2.3.-1", "1.2.3.", "::1"]) {
    assert.equal(blockedIpv4Reason(ip), "unparseable", `${ip} should be unparseable`);
  }
});

test("IPv6 loopback, link-local, unique-local, multicast and unspecified are blocked", () => {
  const cases: [string, string][] = [
    ["::1", "loopback"],
    ["::", "unspecified"],
    ["fe80::1", "link_local"],
    ["FE80::1", "link_local"],
    ["fea0::1", "link_local"],
    ["feb0::1", "link_local"],
    ["fc00::1", "unique_local"],
    ["fd00::1", "unique_local"],
    ["ff02::1", "multicast"],
    ["2001:db8::1", "reserved"],
    ["[::1]", "loopback"],
  ];
  for (const [ip, reason] of cases) {
    assert.equal(blockedIpv6Reason(ip), reason, `${ip} should be ${reason}`);
  }
});

test("AN IPv4-MAPPED IPv6 ADDRESS IS CLASSIFIED BY ITS EMBEDDED IPv4", () => {
  // ::ffff:127.0.0.1 reaches loopback exactly as 127.0.0.1 does. Treating the
  // mapped form as "some IPv6 address" is a real bypass.
  assert.equal(blockedIpv6Reason("::ffff:127.0.0.1"), "loopback");
  assert.equal(blockedIpv6Reason("::ffff:169.254.169.254"), "cloud_metadata");
  assert.equal(blockedIpv6Reason("::ffff:10.0.0.1"), "private");
  // A public address in mapped form is still refused as a shape we will not
  // reason about further — mapped addresses have no business in a website URL.
  assert.equal(blockedIpv6Reason("::ffff:8.8.8.8"), "ipv4_mapped");
});

test("ordinary public IPv6 is allowed", () => {
  for (const ip of ["2606:4700:4700::1111", "2001:4860:4860::8888"]) {
    assert.equal(blockedIpv6Reason(ip), null, `${ip} should be allowed`);
  }
});

test("blockedIpReason dispatches on family", () => {
  assert.equal(blockedIpReason("127.0.0.1", 4), "loopback");
  assert.equal(blockedIpReason("::1", 6), "loopback");
  assert.equal(blockedIpReason("8.8.8.8", 4), null);
});

test("every reason has a human description — a refusal with no explanation is the state we are removing", () => {
  const reasons = [
    "loopback", "private", "link_local", "cgnat", "unspecified", "broadcast",
    "multicast", "reserved", "cloud_metadata", "unique_local", "ipv4_mapped",
    "unparseable",
  ] as const;
  for (const reason of reasons) {
    const text = describeIpBlockReason(reason);
    assert.ok(text.length > 0, `${reason} has no description`);
  }
});
