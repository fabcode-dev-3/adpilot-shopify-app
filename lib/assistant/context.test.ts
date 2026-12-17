import { test } from "node:test";
import { metaTest } from "../testing/meta-test";
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  campaignFromPath,
  classifyPage,
  contextHintFromLocation,
  contextHintSchema,
  describeContext,
  EMPTY_CONTEXT,
  normalisePagePath,
  type AssistantContext,
} from "./context";
import { repoRel, readSourceText } from "../testing/source-scan";

// The pure half of the assistant's context: what the browser may claim, how a
// page path is accepted, and how the drawer derives a hint from the URL.

const WS = "ws-alpha";

// ── the hint schema ─────────────────────────────────────────────────────────

test("the hint schema accepts the documented fields and REFUSES an unknown key", () => {
  assert.ok(contextHintSchema.safeParse({ platform: "meta", campaignId: "c-1", adSetId: "s-1", adId: "a-1", pagePath: "/x" }).success);
  // `workspaceId` is the classic smuggled field: the workspace comes from the URL, never the body.
  assert.equal(contextHintSchema.safeParse({ workspaceId: "ws-beta" }).success, false);
  assert.equal(contextHintSchema.safeParse({ platform: "tiktok" }).success, false);
});

test("an id that is not one of our id shapes is refused, not sanitised", () => {
  for (const bad of ["", "a b", "../x", "{$ne:null}", "x".repeat(65), "c-1\n"]) {
    assert.equal(contextHintSchema.safeParse({ campaignId: bad }).success, false, `accepted ${JSON.stringify(bad)}`);
  }
});

// ── the page path ───────────────────────────────────────────────────────────

test("a page path inside THIS workspace is accepted, its query and fragment dropped", () => {
  assert.deepEqual(normalisePagePath(WS, `/app/campaigns/c-1/stats?days=7#top`), {
    ok: true,
    path: `/app/campaigns/c-1/stats`,
  });
  assert.deepEqual(normalisePagePath(WS, `/app`), { ok: true, path: `/app` });
  assert.deepEqual(normalisePagePath(WS, `/app/`), { ok: true, path: `/app` });
});

// Adapted in Phase 3 (S3): pages live under `/app` and the workspace comes from the
// session, so a path can no longer NAME another workspace. What the SaaS test proved —
// only in-app paths are accepted, and a prefix-sharing path is not mistaken for one —
// is kept, against the new root. The SaaS URL shape is refused outright.
test("a path outside the app — or one merely sharing its prefix — is refused", () => {
  assert.equal(normalisePagePath(WS, `/workspaces/${WS}/campaigns`).ok, false);
  // `/apps` and `/app-2` start with `/app`; a bare startsWith would have let them through.
  assert.equal(normalisePagePath(WS, "/apps/campaigns").ok, false);
  assert.equal(normalisePagePath(WS, "/app-2/campaigns").ok, false);
  assert.equal(normalisePagePath(WS, "/dashboard").ok, false);
});

test("traversal, scheme, protocol-relative, backslash and control characters are refused", () => {
  for (const bad of [
    `/app/../ws-beta`,
    `/app/./x`,
    `//evil.example/workspaces/${WS}`,
    `https://evil.example/workspaces/${WS}`,
    `/app//x`,
    `/workspaces/${WS}\\x`,
    `/app/x\u0000`,
    "",
    `/app/${"x".repeat(600)}`,
  ]) {
    assert.equal(normalisePagePath(WS, bad).ok, false, `accepted ${JSON.stringify(bad)}`);
  }
});

metaTest("pages are classified, and Google and Meta campaign pages are told apart", () => {
  assert.equal(classifyPage(`/app`), "dashboard");
  assert.equal(classifyPage(`/app/campaigns`), "campaigns");
  assert.equal(classifyPage(`/app/campaigns/c-1/stats`), "campaign_stats");
  assert.equal(classifyPage(`/app/meta-campaigns/c-1/stats`), "meta_campaign_stats");
  assert.equal(classifyPage(`/app/somewhere-new`), "other");
});

// ── the drawer's hint from the URL ──────────────────────────────────────────

test("a Google campaign page yields a Google campaign hint; ?adGroupId and ?adId attach", () => {
  assert.deepEqual(contextHintFromLocation(`/app/campaigns/c-1/stats`, "?adGroupId=g-1&adId=a-1"), {
    pagePath: `/app/campaigns/c-1/stats`,
    platform: "google",
    campaignId: "c-1",
    adGroupId: "g-1",
    adId: "a-1",
  });
});

metaTest("a Meta campaign page yields a Meta hint; ?adSetId attaches and ?adGroupId is NOT carried over", () => {
  assert.deepEqual(contextHintFromLocation(`/app/meta-campaigns/m-1/stats`, "?adSetId=s-1&adGroupId=g-1"), {
    pagePath: `/app/meta-campaigns/m-1/stats`,
    platform: "meta",
    campaignId: "m-1",
    adSetId: "s-1",
  });
});

test("a non-campaign page yields ONLY the page — no campaign is invented", () => {
  assert.deepEqual(contextHintFromLocation(`/app/reports`, "?campaignId=c-1"), {
    pagePath: `/app/reports`,
  });
  assert.equal(campaignFromPath(`/app/campaigns/new`), null);
});

// ── the context line ────────────────────────────────────────────────────────

test("the context line names the platform, campaign and ad set; no context reads as the whole business", () => {
  const context: AssistantContext = {
    ...EMPTY_CONTEXT,
    platform: "meta",
    campaign: { id: "m-1", name: "Autumn sale", status: "active" },
    adSet: { id: "s-1", name: "India 25-44" },
  };
  assert.equal(describeContext(context), "Meta campaign “Autumn sale” · ad set “India 25-44”");
  assert.equal(describeContext(EMPTY_CONTEXT), "This business as a whole");
});

// ── the read-only boundary, statically ──────────────────────────────────────

const ROOT = join(import.meta.dirname, "..", "..");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

const ASSISTANT_SOURCES = [
  ...walk(join(ROOT, "lib/assistant")),
  // Phase 9: re-pointed — the SaaS `app/api/workspaces/[id]/assistant` routes are `app/api/assistant` (S3).
  ...walk(join(ROOT, "app/api/assistant")),
  ...walk(join(ROOT, "components/assistant")),
].filter((f) => /\.tsx?$/.test(f) && !f.endsWith(".test.ts"));

test("no assistant module reaches a platform API, the queue or a credential; ONE module reaches the model", () => {
  const imports = (f: string) => [...readSourceText(f).matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
  const forbidden = /(google-ads\/api|meta-ads\/api|meta-ads\/graph|credentials|lib\/queue|\/queue\/)/;
  const offenders = ASSISTANT_SOURCES.filter((f) => imports(f).some((spec) => forbidden.test(spec))).map((f) => repoRel(ROOT, f));
  assert.deepEqual(offenders, [], "the assistant is read-only");

  // The model is reached through the project's one metered door, from one file.
  // `grounding.ts` may import the failure TYPE only.
  const modelImporters = ASSISTANT_SOURCES.filter((f) =>
    [...readSourceText(f).matchAll(/^import\s+(?!type\b)[^;]*from\s+["']([^"']+)["']/gm)].some((m) => /\/ai\/|anthropic/.test(m[1])),
  ).map((f) => repoRel(ROOT, f));
  assert.deepEqual(modelImporters, ["lib/assistant/answer/model.ts"]);
});

// Phase 9: the SaaS door was `authorizeAssistant(id)` (NextAuth session + URL workspace id).
// Here the door is `requireWorkspace(request)` (CLAUDE.md §3: the verified Shopify session,
// then the workspace), and it must be the FIRST statement — before `ctx.params`, before the
// body is parsed — followed at once by the early return. Stricter than the SaaS check, which
// skipped over `await ctx.params`.
test("every assistant route handler authorizes through `requireWorkspace(request)` before anything else", () => {
  const routes = ASSISTANT_SOURCES.filter((f) => f.endsWith("route.ts"));
  assert.equal(routes.length, 6);
  for (const file of routes) {
    const text = readSourceText(file);
    const handlers = [...text.matchAll(/export async function (GET|POST|PATCH|PUT|DELETE)\b[^{]*\{([\s\S]*?)\n\}/g)];
    assert.ok(handlers.length > 0, `${repoRel(ROOT, file)} exports no handler`);
    for (const [, verb, bodyText] of handlers) {
      const firstAwaitCall = /await\s+([A-Za-z]+)\(/.exec(bodyText);
      assert.equal(firstAwaitCall?.[1], "requireWorkspace", `${repoRel(ROOT, file)} ${verb} does not authorize first`);
      assert.match(
        bodyText,
        /^\s*const auth = await requireWorkspace\(request\);\s*if \(auth instanceof Response\) return auth;/,
        `${repoRel(ROOT, file)} ${verb}: the session check is not the first statement`,
      );
    }
  }
});
