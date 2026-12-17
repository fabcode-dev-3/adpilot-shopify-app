import { test } from "node:test";
import { metaTest } from "../testing/meta-test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dynamicSuggestions } from "./suggest";
import { readSourceText } from "../testing/source-scan";
import { EMPTY_CONTEXT, type AssistantContext } from "./context";
import type { AssistantKnowledge } from "./knowledge/types";

const NA = { status: "not_in_scope", reason: "x" } as const;

function workspaceKnowledge(over: {
  google?: string;
  meta?: string;
  gCampaigns?: { id: string; name: string; status: string }[];
  mCampaigns?: { id: string; name: string; status: string }[];
  gBuilds?: { id: string; name: string; stage: string; lastErrorCode: string | null }[];
}): AssistantKnowledge {
  return {
    scope: "workspace",
    retrievedAt: "2026-11-19T00:00:00Z",
    workspace: { status: "ok", data: { id: "w", name: "W", websiteUrl: "https://w.test", connections: { google: over.google ?? "connected", meta: over.meta ?? "connected", shopify: "absent" } } },
    store: NA,
    google: { status: "ok", data: { campaigns: (over.gCampaigns ?? []) as never, builds: (over.gBuilds ?? []) as never } },
    meta: { status: "ok", data: { campaigns: (over.mCampaigns ?? []) as never, builds: [] } },
    shopify: NA,
  } as unknown as AssistantKnowledge;
}

const prompts = (k: AssistantKnowledge, c: AssistantContext = EMPTY_CONTEXT) => dynamicSuggestions(k, c).map((s) => s.label);

test("nothing connected: the questions are about getting started", () => {
  const labels = prompts(workspaceKnowledge({ google: "absent", meta: "absent" }));
  assert.ok(labels.includes("How do I get started?"));
  assert.ok(!labels.includes("Google vs Meta"));
});

metaTest("Google vs Meta appears only when both platforms have campaigns", () => {
  const both = prompts(workspaceKnowledge({ gCampaigns: [{ id: "1", name: "A", status: "enabled" }], mCampaigns: [{ id: "2", name: "B", status: "paused" }] }));
  assert.ok(both.includes("Google vs Meta"));
  const one = prompts(workspaceKnowledge({ gCampaigns: [{ id: "1", name: "A", status: "enabled" }] }));
  assert.ok(!one.includes("Google vs Meta"));
  assert.ok(one.includes("How is Google Ads doing?"));
});

test("a failed launch is named in the first suggestion", () => {
  const k = workspaceKnowledge({ gBuilds: [{ id: "b", name: "Shopify Dev", stage: "launch_failed", lastErrorCode: "platform" }], gCampaigns: [{ id: "1", name: "A", status: "enabled" }] });
  assert.equal(dynamicSuggestions(k, EMPTY_CONTEXT)[0].label, "Why did “Shopify Dev” fail?");
});

test("a removed campaign offers a relaunch question, a paused one asks why", () => {
  const labels = prompts(workspaceKnowledge({ gCampaigns: [{ id: "1", name: "Old", status: "removed" }, { id: "2", name: "Idle", status: "paused" }] }));
  assert.ok(labels.includes("Which campaigns were deleted?") || labels.includes("Can I relaunch my deleted campaign?"));
  assert.ok(labels.some((l) => /paused/.test(l)));
});

metaTest("no knowledge, or a section that could not be read, falls back to the fixed list and never invents a finding", () => {
  assert.ok(dynamicSuggestions(null, EMPTY_CONTEXT).length >= 4);
  const unreadable = { ...workspaceKnowledge({}), google: { status: "unavailable", reason: "r" }, meta: { status: "unavailable", reason: "r" } } as unknown as AssistantKnowledge;
  const labels = prompts(unreadable);
  assert.ok(!labels.some((l) => /fail|deleted|paused/i.test(l)));
});

test("never more than four questions, and no duplicates", () => {
  const k = workspaceKnowledge({
    gCampaigns: [{ id: "1", name: "A", status: "removed" }, { id: "2", name: "B", status: "paused" }],
    mCampaigns: [{ id: "3", name: "C", status: "enabled" }],
    gBuilds: [{ id: "b", name: "D", stage: "launch_failed", lastErrorCode: "x" }, { id: "c", name: "E", stage: "draft", lastErrorCode: null }],
  });
  const out = dynamicSuggestions(k, EMPTY_CONTEXT).filter((s) => s.kind === "ask");
  assert.ok(out.length <= 4);
  assert.equal(new Set(out.map((s) => s.prompt)).size, out.length);
});

// Phase 9: re-pointed — the knowledge route is `app/api/assistant/knowledge` (S3), and the
// drawer's state and logic live in the assistant page's `AssistantWorkspace`. Same assertions.
test("it is wired to the knowledge route and the drawer, and writes nothing", () => {
  assert.match(readSourceText("app/api/assistant/knowledge/route.ts"), /suggestions: dynamicSuggestions\(/);
  const drawer = readSourceText("components/assistant/AssistantWorkspace.tsx");
  assert.match(drawer, /setDynamicSuggestions\(body\.suggestions/);
  assert.match(drawer, /followUps\(context, messages, pinned !== null, dynamicSuggestions\)/);
  assert.doesNotMatch(readFileSync("lib/assistant/suggest.ts", "utf8"), /fetch\(|await |process\.env/);
});
