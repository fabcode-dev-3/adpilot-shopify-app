import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import { GET, HEAD } from "../../app/api/health/route";
import { readSourceText } from "../testing/source-scan";

const ROOT = join(import.meta.dirname, "..", "..");
const SRC = readSourceText(join(ROOT, "app", "api", "health", "route.ts"));
const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");

test("GET answers 200 { ok: true } and is never cacheable", async () => {
  const res = GET();
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("HEAD answers 200 with no body and is never cacheable", async () => {
  const res = HEAD();
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "");
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("THE UNAUTHENTICATED ROUTE CAN NEVER BECOME A DOOR: no imports, no request, no environment", () => {
  // It is the one API route that deliberately skips authentication, so it must answer from a constant:
  // nothing it could read (a session, the database, Redis, an env var, a header) and nothing it could leak.
  assert.doesNotMatch(CODE, /^\s*import\s/m, "no imports — nothing to reach the database, Redis or a session");
  assert.doesNotMatch(CODE, /process\.env/);
  assert.doesNotMatch(CODE, /\brequest\b|\bheaders\(|\bcookies\(/);
  assert.match(CODE, /export const dynamic = "force-dynamic"/);
});
