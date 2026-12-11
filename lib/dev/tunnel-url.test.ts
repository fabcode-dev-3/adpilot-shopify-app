import { test } from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_TUNNEL_PORT, parseDevTunnel } from "./tunnel-url";

const good = (url: string, port?: string) => {
  const r = parseDevTunnel(url, port);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.ok ? r.tunnel : (null as never);
};
const bad = (url: string | undefined, port?: string) => {
  const r = parseDevTunnel(url, port);
  assert.equal(r.ok, false, `expected a refusal for ${url}`);
  return r.ok ? "" : r.reason;
};

test("a stable https hostname becomes the exact --tunnel-url value, default port 3456", () => {
  const t = good("https://dev-adpilot.example.com");
  assert.equal(t.flagValue, `https://dev-adpilot.example.com:${DEFAULT_TUNNEL_PORT}`);
  assert.equal(good("https://Dev-AdPilot.Example.com/", "4000").flagValue, "https://dev-adpilot.example.com:4000");
});

test("THE QUICK-TUNNEL ADDRESS THAT CAUSED THE PROBLEM IS REFUSED, with the reason", () => {
  assert.match(bad("https://plenty-subscriber-elections-blink.trycloudflare.com"), /temporary quick-tunnel address/);
  for (const host of ["a.loca.lt", "b.lhr.life", "c.localhost.run", "d.serveo.net"]) {
    assert.match(bad(`https://${host}`), /temporary quick-tunnel/, host);
  }
});

test("missing, malformed and non-https values are refused", () => {
  assert.match(bad(undefined), /not set/);
  assert.match(bad("   "), /not set/);
  assert.match(bad("not a url"), /not a valid address/);
  assert.match(bad("http://dev.example.com"), /https/);
});

test("only a bare hostname is accepted: no credentials, path, query, fragment, port, localhost or IP", () => {
  assert.match(bad("https://user:pw@dev.example.com"), /username or password/);
  assert.match(bad("https://dev.example.com/admin"), /just the address/);
  assert.match(bad("https://dev.example.com/?a=1"), /just the address/);
  assert.match(bad("https://dev.example.com/#x"), /just the address/);
  assert.match(bad("https://dev.example.com:8443"), /Leave the port out/);
  assert.match(bad("https://localhost"), /public hostname/);
  assert.match(bad("https://127.0.0.1"), /public hostname/);
  assert.match(bad("https://[::1]"), /public hostname/);
});

test("the local port must be a sane number and must not be the Next.js dev port", () => {
  assert.match(bad("https://dev.example.com", "3000"), /Next\.js dev server/);
  assert.match(bad("https://dev.example.com", "80"), /between 1024 and 65535/);
  assert.match(bad("https://dev.example.com", "70000"), /between 1024 and 65535/);
  assert.match(bad("https://dev.example.com", "abc"), /whole number/);
  assert.match(bad("https://dev.example.com", "3456.5"), /whole number/);
  assert.equal(good("https://dev.example.com", "  ").port, DEFAULT_TUNNEL_PORT, "blank means the default");
});
