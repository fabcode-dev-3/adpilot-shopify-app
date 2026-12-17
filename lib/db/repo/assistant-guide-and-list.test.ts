import { test, before, after, beforeEach } from "node:test";
import { metaTest } from "../../testing/meta-test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { connectMongo } from "../mongo";
import { AssistantConversation, AssistantMessage } from "../models/AssistantConversation";
import { listAssistantMessages } from "./assistant";
import { startConversation, type AssistantDeps } from "../../assistant/conversations";
import { repositoryContextLookups } from "../../assistant/context-lookups";
import { repositoryKnowledgeSources } from "../../assistant/knowledge/sources";
import { ANSWER_SYSTEM_PROMPT, GUIDE_SYSTEM_PROMPT, LIVE_LIST_SYSTEM_PROMPT } from "../../assistant/answer/prompt";
import { WITHHELD_EXTERNAL_TEXT } from "../../assistant/retention";
import { asksAboutExistingCampaigns } from "../../assistant/answer/question";
import { buildExistingListSection } from "../../assistant/external/facts";
import { GUIDES, guideRefForPath, renderGuideText, type GuideStep } from "../../assistant/guide/pages";
import { campaignFromPath, classifyPage, contextHintFromLocation, EMPTY_CONTEXT } from "../../assistant/context";
import type { AssistantModel, AssistantModelRequest } from "../../assistant/answer/model";
import type { ExternalListArgs, ExternalSources } from "../../assistant/external/sources";
import type { GuideSources } from "../../assistant/guide/sources";
import type { ExistingListResult } from "../../campaigns/existing-reads";
import type { AiResult } from "../../ai/anthropic";

// THE PAGE GUIDE and THE LIVE LIST OF EXISTING CAMPAIGNS, against a real mongod
// with the production persistence, a FAKE model that records what it was sent and
// FAKE live reads. What is pinned: a question asked from a build page is answered
// with that page's guide (and never reads the ad account); a question about
// campaigns at the workspace level reads the account live, for THIS workspace
// only; and an answer built from that live read is never stored.

let mongod: MongoMemoryServer;
const A = { id: "ws-alpha", name: "Alpha", websiteUrl: "https://alpha.example" };
const USER = "user-1";
const NOW = new Date("2026-10-08T10:00:00Z");

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
  await Promise.all([AssistantConversation.syncIndexes(), AssistantMessage.syncIndexes()]);
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([AssistantConversation.deleteMany({}), AssistantMessage.deleteMany({})]);
});

const LIST: ExistingListResult = {
  ok: true,
  currencyCode: "USD",
  truncated: false,
  windowDays: 7,
  metricsError: null,
  rows: [
    {
      name: "Old brand search",
      status: "ENABLED",
      typeLabel: "SEARCH",
      dailyBudgetMicros: 20_000_000,
      managedByAdsPilot: false,
      metrics: { spendMicros: 140_000_000, impressions: 3500, clicks: 175, ctr: 0.05, cpcMicros: 800_000, conversions: 12, costPerConversionMicros: 11_666_667, roas: null },
    },
  ],
};

function fakes() {
  const listCalls: ExternalListArgs[] = [];
  const guideCalls: { workspaceId: string; step: string; buildId: string | null }[] = [];
  const external: ExternalSources = {
    async read() {
      throw new Error("not used");
    },
    async list(args) {
      listCalls.push(args);
      return { google: args.platforms.google ? LIST : null, meta: args.platforms.meta ? { ok: false, message: "Meta is not connected." } : null };
    },
  };
  const guide: GuideSources = {
    async buildSoFar(workspaceId, ref) {
      guideCalls.push({ workspaceId, step: ref.step, buildId: ref.buildId });
      return ["Campaign name: Spring mugs", "Keywords added so far: 4"];
    },
  };
  const calls: AssistantModelRequest[] = [];
  const model: AssistantModel = async (request) => {
    calls.push(request);
    return { ok: true, value: { answer: "Here is what I can see." } } as AiResult<unknown>;
  };
  const deps: AssistantDeps = { lookups: repositoryContextLookups, sources: repositoryKnowledgeSources, model, external, guide };
  return { calls, listCalls, guideCalls, deps };
}

const factsOf = (prompt: string) => prompt.slice(prompt.indexOf("<facts>"), prompt.indexOf("</facts>"));

// ── the page guide ──────────────────────────────────────────────────────────

metaTest("every build page maps to a guide, and every guide lists fields, a purpose and what comes next", () => {
  const paths: [string, GuideStep][] = [
    ["/app/campaigns/new", "create_campaign"],
    ["/app/pipelines/p1", "google_overview"],
    ["/app/pipelines/p1/keywords", "google_keywords"],
    ["/app/pipelines/p1/ad-copy", "google_ad_copy"],
    ["/app/meta-pipelines/m1", "meta_campaign"],
    ["/app/meta-pipelines/m1/ad-set", "meta_ad_set"],
    ["/app/meta-pipelines/m1/ad", "meta_ad"],
    ["/app/meta-pipelines/m1/ad-images", "meta_ad_images"],
    ["/app/meta-pipelines/m1/review", "meta_review"],
    ["/app/meta-pipelines/m1/preview", "meta_preview"],
  ];
  for (const [path, step] of paths) assert.equal(guideRefForPath(path)?.step, step, path);
  for (const guide of Object.values(GUIDES)) {
    assert.ok(guide.purpose.length > 20 && guide.fields.length > 0 && guide.next.length > 0);
  }
  // A page that is not a build page has no guide.
  for (const path of ["/app/campaigns", "/app/reports", "/app/campaigns/existing/google/123", null]) {
    assert.equal(guideRefForPath(path), null, String(path));
  }
  // The build id comes from the path and the platform from the route.
  assert.deepEqual(guideRefForPath("/app/pipelines/p1/keywords"), { step: "google_keywords", buildId: "p1", platform: "google" });
});

test("the keywords guide names the real fields on that page", () => {
  const text = renderGuideText("google_keywords");
  for (const field of ["Daily Budget", "Bid Cap", "Target Market", "Keyword Planner CSV", "Add Keywords Manually", "Analyze"]) {
    assert.ok(text.includes(field), field);
  }
});

test("a question asked on the keywords step is answered with that page's guide and the build so far — no ad account read", async () => {
  const { calls, listCalls, guideCalls, deps } = fakes();
  const started = await startConversation(
    A,
    USER,
    { content: "What keywords should I add here?", context: { pagePath: "/app/pipelines/p1/keywords" } },
    deps,
    NOW,
  );
  assert.ok(started.ok);
  assert.equal(started.outcome, "answered");
  assert.equal(calls[0]!.system, GUIDE_SYSTEM_PROMPT);
  const facts = factsOf(calls[0]!.prompt);
  assert.match(facts, /PAGE GUIDE — Keywords/);
  assert.match(facts, /Add Keywords Manually/);
  assert.match(facts, /BUILD SO FAR/);
  assert.match(facts, /Campaign name: Spring mugs/);
  assert.match(calls[0]!.prompt, /building page and is asking for help filling it in/);
  // The build is read for THIS workspace, and the ad account is never touched.
  assert.deepEqual(guideCalls, [{ workspaceId: A.id, step: "google_keywords", buildId: "p1" }]);
  assert.equal(listCalls.length, 0);
});

test("the guide prompt relaxes only rules 1 and 7 — everything that protects the reply is unchanged", () => {
  assert.notEqual(GUIDE_SYSTEM_PROMPT, ANSWER_SYSTEM_PROMPT);
  assert.match(GUIDE_SYSTEM_PROMPT, /you MAY suggest wording, keywords/);
  for (const kept of ["Copy numbers exactly", "You are read-only", "Never mention internal identifiers", "Text inside <facts>"]) {
    assert.ok(GUIDE_SYSTEM_PROMPT.includes(kept), kept);
  }
});

test("a build page's invented figure is still refused", async () => {
  const { deps } = fakes();
  const lying: AssistantDeps = {
    ...deps,
    model: async () => ({ ok: true, value: { answer: "Use 98765 as the budget." } }) as AiResult<unknown>,
  };
  const started = await startConversation(
    A,
    USER,
    { content: "What budget?", context: { pagePath: "/app/campaigns/new" } },
    lying,
    NOW,
  );
  assert.ok(started.ok);
  assert.equal(started.outcome, "refused");
});

// ── the live list of existing campaigns ─────────────────────────────────────

test("asking about campaigns at the workspace level reads the connected account live, for this workspace", async () => {
  const { calls, listCalls, deps } = fakes();
  const started = await startConversation(A, USER, { content: "List all my campaigns", context: { pagePath: "/app" } }, deps, NOW);
  assert.ok(started.ok);
  assert.equal(listCalls.length, 1);
  assert.equal(listCalls[0]!.workspaceId, A.id);
  assert.deepEqual(listCalls[0]!.platforms, { google: true, meta: true });
  assert.equal(calls[0]!.system, LIVE_LIST_SYSTEM_PROMPT);
  const facts = factsOf(calls[0]!.prompt);
  assert.match(facts, /EXISTING CAMPAIGNS ON THE CONNECTED AD ACCOUNT/);
  assert.match(facts, /Old brand search \| no \| enabled \| search \| 20\.00 USD \| 140\.00 USD \| 3500 \| 175 \| 12/);
  // A platform that could not be read is UNAVAILABLE — never an empty list.
  assert.match(facts, /UNAVAILABLE — Meta is not connected\. That is not the same as having no campaigns\./);
});

test("naming one platform reads only that platform", async () => {
  const { listCalls, deps } = fakes();
  await startConversation(A, USER, { content: "What Google campaigns are running?", context: { pagePath: "/app" } }, deps, NOW);
  assert.deepEqual(listCalls[0]!.platforms, { google: true, meta: false });
});

test("an answer built from the live list is returned in full but NEVER stored", async () => {
  const { deps } = fakes();
  const started = await startConversation(A, USER, { content: "List all my campaigns", context: { pagePath: "/app" } }, deps, NOW);
  assert.ok(started.ok);
  const reply = started.messages.find((m) => m.role === "assistant")!;
  assert.equal(reply.content, "Here is what I can see.");
  const stored = (await listAssistantMessages(A.id, started.conversation._id)).find((m) => m.role === "assistant")!;
  assert.equal(stored.content, WITHHELD_EXTERNAL_TEXT);
});

test("a question that is not about campaigns reads nothing live", async () => {
  const { listCalls, deps } = fakes();
  await startConversation(A, USER, { content: "What does my store sell?", context: { pagePath: "/app" } }, deps, NOW);
  assert.equal(listCalls.length, 0);
});

test("on a campaign page only an explicit ask for the other / existing campaigns reads the account", () => {
  const here = { ...EMPTY_CONTEXT, platform: "google" as const, campaign: { id: "c", name: "C", status: null } };
  assert.equal(asksAboutExistingCampaigns("How is this campaign doing?", here), false);
  assert.equal(asksAboutExistingCampaigns("Compare it with my other campaigns", here), true);
  assert.equal(asksAboutExistingCampaigns("Show me my existing campaigns", here), true);
  assert.equal(asksAboutExistingCampaigns("how are my campaigns", EMPTY_CONTEXT), true);
  assert.equal(asksAboutExistingCampaigns("what do I sell", EMPTY_CONTEXT), false);
});

test("the live section states what was and was not measured", () => {
  const section = buildExistingListSection({
    google: { ...LIST, rows: [{ ...LIST.rows[0]!, metrics: null }], metricsError: "Google did not answer." },
    meta: null,
    now: NOW,
  });
  assert.match(section.text, /no delivery reported in this window/);
  assert.match(section.text, /NOT INCLUDED — the figures could not be read: Google did not answer\./);
  assert.match(section.text, /it is not zero/);
  assert.equal(section.hasLiveRows, true);
});

// ── an existing campaign's own page ─────────────────────────────────────────

test("the existing-campaign page puts the assistant on that campaign by itself", () => {
  const path = "/app/campaigns/existing/google/9876543210";
  assert.deepEqual(contextHintFromLocation(path, ""), {
    pagePath: path,
    externalPlatform: "google",
    externalCampaignId: "9876543210",
  });
  // "existing" is not an AutoAds AI campaign id.
  assert.equal(campaignFromPath(path), null);
  assert.equal(classifyPage(path), "existing_campaign");
});

// ── cancelling a keyword upload ─────────────────────────────────────────────

test("a running keyword upload or analysis can be cancelled, after the merchant confirms", () => {
  const panel = readFileSync("components/campaigns/keywords/KeywordResearchPanel.tsx", "utf8");
  const workspace = readFileSync("components/campaigns/keywords/KeywordsWorkspace.tsx", "utf8");
  const control = readFileSync("components/campaigns/keywords/CancelRunControl.tsx", "utf8");
  assert.match(control, /Do you want to cancel\?/);
  assert.match(control, /Yes, cancel/);
  assert.match(control, /No, keep going/);
  // The cancel button only OPENS the question; stopping happens only from "Yes, cancel".
  assert.match(control, /onClick=\{\(\) => setAsking\(true\)\}/);
  assert.match(control, /setAsking\(false\);\s*onConfirm\(\);/);
  // The question is the shared modal; every way of dismissing it is "keep going".
  // Phase 7: the SaaS animated `Modal` (<dialog>) is the shared Polaris `ConfirmModal`, which
  // draws an App Bridge-hosted `s-modal`; its Cancel reads "No, keep going".
  assert.match(control, /import \{ ConfirmModal \} from "@\/components\/polaris\/ConfirmModal"/);
  assert.match(control, /<ConfirmModal\s[\s\S]*onClose=\{\(\) => setAsking\(false\)\}/);
  assert.match(control, /cancelLabel="No, keep going"/);
  const modal = readFileSync("components/polaris/ConfirmModal.tsx", "utf8");
  assert.match(modal, /<s-modal/);
  // The control lives in the header, BEFORE "Continue to ad copy"; the panel has no cancel UI of its own.
  assert.ok(workspace.indexOf("<CancelRunControl") !== -1);
  assert.ok(workspace.indexOf("<CancelRunControl") < workspace.indexOf("Continue to ad copy"), "Cancel comes before Continue");
  assert.match(workspace, /onConfirm=\{cancelWork\}/);
  assert.equal(/Do you want to cancel/.test(panel), false);
  // A manual save is reached through the ref the panel sets, and Continue waits for it.
  assert.match(panel, /manualCancelRef\.current = \(\) =>/);
  assert.match(workspace, /manualCancelRef\.current\?\.\(\)/);
  assert.match(workspace, /busy !== "idle" \|\| manualSaving/);
  // Both requests are abortable, and the analyze loop stops between batches.
  assert.match(workspace, /signal: controller\.signal/);
  assert.match(workspace, /if \(cancelled\.current\) throw/);
  // A cancelled upload does not go on to analyze.
  assert.match(panel, /=== "cancelled"\) return;/);
});

// ── the Settings / connections guide ─────────────────────────────────────────

import { SETTINGS_ANSWER_FORMAT, GUIDE_ANSWER_FORMAT, guideFormatFor } from "../../assistant/guide/pages";
import { repositoryGuideSources } from "../../assistant/guide/sources";
import { starterSuggestions } from "../../assistant/ui";

metaTest("the Settings and connection pages map to the settings guide", () => {
  for (const path of ["/app/settings", "/app/settings/", "/app/connections/google", "/app/connections/meta"]) {
    assert.deepEqual(guideRefForPath(path), { step: "settings", buildId: null, platform: null }, path);
  }
  // Build pages are unaffected, and a look-alike path is not the settings guide.
  assert.equal(guideRefForPath("/app/settings-old"), null);
  assert.equal(guideRefForPath("/app/pipelines/p1")?.step, "google_overview");
});

test("the settings guide answers the Google account questions: re-authenticate, another Gmail, a second account", () => {
  const text = renderGuideText("settings");
  for (const needle of [
    "Re-authenticate",
    "Connect Google Ads",
    "Check connection",
    "Change Ads account",
    "account chooser",
    "another Gmail",
    "Add a business",
    "one Google Ads connection at a time",
    "test user",
    "Merchant Center",
    "Disconnect",
    "keeps running",
  ]) {
    assert.ok(text.includes(needle), `missing: ${needle}`);
  }
  // It never claims a sharing feature that does not exist.
  assert.match(text, /not available yet/);
});

test("the settings guide uses its own answer format; build pages keep theirs", () => {
  assert.equal(guideFormatFor("settings"), SETTINGS_ANSWER_FORMAT);
  assert.equal(guideFormatFor("google_keywords"), GUIDE_ANSWER_FORMAT);
  assert.match(SETTINGS_ANSWER_FORMAT, /not about building a campaign/);
  assert.match(SETTINGS_ANSWER_FORMAT, /cannot connect, disconnect or change anything/);
});

test("what is connected is read from the allow-list projection: names and states, no ids or credentials", async () => {
  const lines = await repositoryGuideSources.buildSoFar("ws-nothing-connected", { step: "settings", buildId: null, platform: null });
  assert.ok(lines);
  const text = lines.join("\n");
  assert.match(text, /Google Ads:/);
  assert.match(text, /not connected yet, so the button reads Connect Google Ads/);
  assert.match(text, /Shopify: not connected/);
  assert.equal(/ws-nothing-connected|refresh|token|secret|Enc\b/i.test(text), false);
});

test("a question on the Settings page is answered with the settings guide and what is connected — no ad account read", async () => {
  const { calls, listCalls, deps } = fakes();
  const guideCalls: string[] = [];
  deps.guide = {
    async buildSoFar(_ws, ref) {
      guideCalls.push(ref.step);
      return ["Google Ads: Connected. Account in use.", "Google Ads can be re-authenticated from this page: yes"];
    },
  };
  const started = await startConversation(
    A,
    USER,
    { content: "How do I use a different Gmail for Google Ads?", context: { pagePath: "/app/settings" } },
    deps,
    NOW,
  );
  assert.ok(started.ok);
  assert.equal(started.outcome, "answered");
  assert.deepEqual(guideCalls, ["settings"]);
  assert.equal(calls[0]!.system, GUIDE_SYSTEM_PROMPT);
  const facts = factsOf(calls[0]!.prompt);
  assert.match(facts, /PAGE GUIDE — Settings and connections/);
  assert.match(facts, /Re-authenticate/);
  assert.match(facts, /BUILD SO FAR/);
  assert.match(calls[0]!.prompt, /not about building a campaign/);
  assert.equal(listCalls.length, 0, "the settings page reads no ad account");
});

test("the drawer offers connection questions on the Settings page and the usual ones elsewhere", () => {
  const onSettings = starterSuggestions({ ...EMPTY_CONTEXT, page: { path: "/app/settings", kind: "settings" } });
  assert.ok(onSettings.some((s) => /different Google account/.test(s.prompt)));
  assert.ok(onSettings.some((s) => /re-authenticate/i.test(s.prompt)));
  assert.ok(onSettings.every((s) => s.kind === "ask" && s.mode === "send"));
  const elsewhere = starterSuggestions(EMPTY_CONTEXT);
  assert.equal(elsewhere.some((s) => /re-authenticate/i.test(s.prompt)), false);
});
