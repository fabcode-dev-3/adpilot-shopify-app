import { test } from "node:test";
import { metaTest } from "../testing/meta-test";
import assert from "node:assert/strict";

import { resolveAssistantContext, type AssistantContextLookups } from "./resolve-context";

// Context resolution against an in-memory, TWO-WORKSPACE world. The fake
// lookups implement the same contract as the repository — `{ _id, workspaceId }`
// and `campaignId` below the campaign — so these tests pin the RULES; the
// real-mongod test in lib/db/repo/assistant.test.ts pins the queries.

const A = "ws-alpha";
const B = "ws-beta";

interface Row {
  workspaceId: string;
  id: string;
  name: string;
  campaignId?: string;
  parentId?: string;
  status?: string;
}

const rows = {
  googleCampaigns: [
    { workspaceId: A, id: "g-camp-a", name: "Search — shoes", status: "active" },
    { workspaceId: A, id: "g-camp-a2", name: "Search — socks", status: "paused" },
    { workspaceId: B, id: "g-camp-b", name: "Plumbing leads", status: "active" },
  ] as Row[],
  googleAdGroups: [
    { workspaceId: A, id: "g-ag-a", campaignId: "g-camp-a", name: "Running shoes" },
    { workspaceId: A, id: "g-ag-a2", campaignId: "g-camp-a2", name: "Wool socks" },
    { workspaceId: B, id: "g-ag-b", campaignId: "g-camp-b", name: "Emergency" },
  ] as Row[],
  googleAds: [
    { workspaceId: A, id: "g-ad-a", campaignId: "g-camp-a", parentId: "g-ag-a", name: "Ad 111" },
    { workspaceId: B, id: "g-ad-b", campaignId: "g-camp-b", parentId: "g-ag-b", name: "Ad 999" },
  ] as Row[],
  metaCampaigns: [
    { workspaceId: A, id: "m-camp-a", name: "Autumn sale", status: "paused" },
    { workspaceId: B, id: "m-camp-b", name: "Other business", status: "active" },
  ] as Row[],
  metaAdSets: [
    { workspaceId: A, id: "m-set-a", campaignId: "m-camp-a", name: "India 25-44" },
    { workspaceId: A, id: "m-set-a2", campaignId: "m-camp-a", name: "India 45+" },
    { workspaceId: B, id: "m-set-b", campaignId: "m-camp-b", name: "B's audience" },
  ] as Row[],
  metaAds: [
    { workspaceId: A, id: "m-ad-a", campaignId: "m-camp-a", parentId: "m-set-a", name: "Carousel 1" },
    { workspaceId: B, id: "m-ad-b", campaignId: "m-camp-b", parentId: "m-set-b", name: "B's ad" },
  ] as Row[],
};

const calls: string[] = [];

function find(list: Row[], ws: string, id: string, campaignId?: string): Row | undefined {
  return list.find((r) => r.workspaceId === ws && r.id === id && (campaignId === undefined || r.campaignId === campaignId));
}

const lookups: AssistantContextLookups = {
  async googleCampaign(ws, id) {
    calls.push(`googleCampaign:${ws}:${id}`);
    const r = find(rows.googleCampaigns, ws, id);
    return r ? { id: r.id, name: r.name, status: r.status ?? null } : null;
  },
  async googleAdGroup(ws, campaignId, id) {
    const r = find(rows.googleAdGroups, ws, id, campaignId);
    return r ? { id: r.id, name: r.name } : null;
  },
  async googleAd(ws, campaignId, id) {
    const r = find(rows.googleAds, ws, id, campaignId);
    return r ? { id: r.id, name: r.name, adGroupId: r.parentId as string } : null;
  },
  async metaCampaign(ws, id) {
    calls.push(`metaCampaign:${ws}:${id}`);
    const r = find(rows.metaCampaigns, ws, id);
    return r ? { id: r.id, name: r.name, status: r.status ?? null } : null;
  },
  async metaAdSet(ws, campaignId, id) {
    const r = find(rows.metaAdSets, ws, id, campaignId);
    return r ? { id: r.id, name: r.name } : null;
  },
  async metaAd(ws, campaignId, id) {
    const r = find(rows.metaAds, ws, id, campaignId);
    return r ? { id: r.id, name: r.name, adSetId: r.parentId as string } : null;
  },
  // Live campaigns on each workspace's OWN connected account, by the platform's id.
  async externalCampaign(ws, platform, id) {
    calls.push(`external:${ws}:${platform}:${id}`);
    const own: Record<string, { name: string; status: string }> = {
      [`${A}:google:111`]: { name: "Brand search", status: "ENABLED" },
      [`${A}:meta:222`]: { name: "Retargeting", status: "PAUSED" },
      [`${B}:google:999`]: { name: "B's campaign", status: "ENABLED" },
    };
    const hit = own[`${ws}:${platform}:${id}`];
    return hit ? { id, name: hit.name, status: hit.status } : null;
  },
};

// ── what resolves ───────────────────────────────────────────────────────────

test("no hint → the workspace as a whole, no lookups", async () => {
  calls.length = 0;
  const r = await resolveAssistantContext(A, undefined, lookups);
  assert.ok(r.ok);
  assert.equal(r.context.campaign, null);
  assert.equal(r.context.platform, null);
  assert.deepEqual(calls, []);
});

test("a page-only hint gives page context and NO campaign", async () => {
  const r = await resolveAssistantContext(A, { pagePath: `/app/reports` }, lookups);
  assert.ok(r.ok);
  assert.deepEqual(r.context.page, { path: `/app/reports`, kind: "reports" });
  assert.equal(r.context.campaign, null);
});

test("Google: campaign → ad group → ad resolve with names read from this workspace", async () => {
  const r = await resolveAssistantContext(
    A,
    {
      platform: "google",
      campaignId: "g-camp-a",
      adGroupId: "g-ag-a",
      adId: "g-ad-a",
      pagePath: `/app/campaigns/g-camp-a/stats`,
    },
    lookups,
  );
  assert.ok(r.ok);
  assert.equal(r.context.platform, "google");
  assert.deepEqual(r.context.campaign, { id: "g-camp-a", name: "Search — shoes", status: "active" });
  assert.deepEqual(r.context.adGroup, { id: "g-ag-a", name: "Running shoes" });
  assert.deepEqual(r.context.ad, { id: "g-ad-a", name: "Ad 111" });
  assert.equal(r.context.adSet, null, "a Google context never carries an ad set");
  assert.equal(r.context.page?.kind, "campaign_stats");
});

metaTest("Meta: campaign → ad set → ad resolve, and no ad group is ever produced", async () => {
  const r = await resolveAssistantContext(
    A,
    { platform: "meta", campaignId: "m-camp-a", adSetId: "m-set-a", adId: "m-ad-a" },
    lookups,
  );
  assert.ok(r.ok);
  assert.equal(r.context.platform, "meta");
  assert.deepEqual(r.context.adSet, { id: "m-set-a", name: "India 25-44" });
  assert.deepEqual(r.context.ad, { id: "m-ad-a", name: "Carousel 1" });
  assert.equal(r.context.adGroup, null);
});

// ── CROSS-WORKSPACE REFUSAL ─────────────────────────────────────────────────

metaTest("ANOTHER WORKSPACE'S campaign id is not found — Google and Meta alike", async () => {
  for (const hint of [
    { platform: "google" as const, campaignId: "g-camp-b" },
    { platform: "meta" as const, campaignId: "m-camp-b" },
  ]) {
    const r = await resolveAssistantContext(A, hint, lookups);
    assert.equal(r.ok, false);
    assert.ok(!r.ok && r.status === 404);
  }
});

metaTest("the lookup is ALWAYS made with the authorized workspace id, never one from the hint", async () => {
  calls.length = 0;
  await resolveAssistantContext(A, { platform: "meta", campaignId: "m-camp-b" }, lookups);
  assert.deepEqual(calls, [`metaCampaign:${A}:m-camp-b`]);
});

metaTest("another workspace's ad set / ad group / ad under OUR campaign is not found", async () => {
  const cases = [
    { platform: "meta" as const, campaignId: "m-camp-a", adSetId: "m-set-b" },
    { platform: "meta" as const, campaignId: "m-camp-a", adId: "m-ad-b" },
    { platform: "google" as const, campaignId: "g-camp-a", adGroupId: "g-ag-b" },
    { platform: "google" as const, campaignId: "g-camp-a", adId: "g-ad-b" },
  ];
  for (const hint of cases) {
    const r = await resolveAssistantContext(A, hint, lookups);
    assert.ok(!r.ok && r.status === 404, `resolved ${JSON.stringify(hint)}`);
  }
});

test("the refusal for another workspace's id is IDENTICAL to a nonexistent id — no oracle", async () => {
  const foreign = await resolveAssistantContext(A, { platform: "google", campaignId: "g-camp-b" }, lookups);
  const missing = await resolveAssistantContext(A, { platform: "google", campaignId: "no-such-campaign" }, lookups);
  assert.deepEqual(foreign, missing);
});

// Adapted in Phase 3 (S3): a path can no longer name another workspace, so the SaaS
// "another workspace's page" case becomes "a page outside the app" (incl. the SaaS shape).
test("a page path outside the app refuses the whole request", async () => {
  const r = await resolveAssistantContext(A, { pagePath: `/workspaces/${B}/campaigns` }, lookups);
  assert.ok(!r.ok && r.status === 404);
});

// ── parent / child consistency inside one workspace ─────────────────────────

test("an ad group of a DIFFERENT campaign in the same workspace is not found", async () => {
  const r = await resolveAssistantContext(A, { platform: "google", campaignId: "g-camp-a", adGroupId: "g-ag-a2" }, lookups);
  assert.ok(!r.ok && r.status === 404);
});

metaTest("an ad that is not in the named ad set is not found", async () => {
  const r = await resolveAssistantContext(
    A,
    { platform: "meta", campaignId: "m-camp-a", adSetId: "m-set-a2", adId: "m-ad-a" },
    lookups,
  );
  assert.ok(!r.ok && r.status === 404);
});

test("the campaign must agree with the campaign page it was opened from", async () => {
  const r = await resolveAssistantContext(
    A,
    { platform: "google", campaignId: "g-camp-a2", pagePath: `/app/campaigns/g-camp-a/stats` },
    lookups,
  );
  assert.ok(!r.ok && r.status === 400);
  const wrongPlatform = await resolveAssistantContext(
    A,
    { platform: "meta", campaignId: "m-camp-a", pagePath: `/app/campaigns/m-camp-a/stats` },
    lookups,
  );
  assert.ok(!wrongPlatform.ok && wrongPlatform.status === 400);
});

// ── shape rules ─────────────────────────────────────────────────────────────

test("platform vocabulary is enforced: no ad set on Google, no ad group on Meta", async () => {
  const adSetOnGoogle = await resolveAssistantContext(A, { platform: "google", campaignId: "g-camp-a", adSetId: "m-set-a" }, lookups);
  const adGroupOnMeta = await resolveAssistantContext(A, { platform: "meta", campaignId: "m-camp-a", adGroupId: "g-ag-a" }, lookups);
  assert.ok(!adSetOnGoogle.ok && adSetOnGoogle.status === 400);
  assert.ok(!adGroupOnMeta.ok && adGroupOnMeta.status === 400);
});

test("a campaign needs a platform, and a child needs its campaign — refused before any read", async () => {
  calls.length = 0;
  const noPlatform = await resolveAssistantContext(A, { campaignId: "g-camp-a" }, lookups);
  const orphanAd = await resolveAssistantContext(A, { platform: "meta", adId: "m-ad-a" }, lookups);
  assert.ok(!noPlatform.ok && noPlatform.status === 400);
  assert.ok(!orphanAd.ok && orphanAd.status === 400);
  assert.deepEqual(calls, []);
});

// ── existing campaigns (not created in AutoAds AI) ─────────────────────────────

test("an existing campaign resolves, flagged external, with the PLATFORM's id and live name", async () => {
  const r = await resolveAssistantContext(A, { externalPlatform: "google", externalCampaignId: "111" }, lookups);
  assert.ok(r.ok);
  assert.equal(r.context.external, true);
  assert.equal(r.context.platform, "google");
  assert.deepEqual(r.context.campaign, { id: "111", name: "Brand search", status: "ENABLED" });
  assert.equal(r.context.adGroup, null);
});

test("an existing campaign on ANOTHER workspace's account is the same 404 as a nonexistent one", async () => {
  const foreign = await resolveAssistantContext(A, { externalPlatform: "google", externalCampaignId: "999" }, lookups);
  const missing = await resolveAssistantContext(A, { externalPlatform: "google", externalCampaignId: "424242" }, lookups);
  assert.equal(foreign.ok, false);
  assert.deepEqual(foreign, missing);
});

metaTest("the lookup always receives the AUTHORIZED workspace id, never one from the hint", async () => {
  calls.length = 0;
  await resolveAssistantContext(A, { externalPlatform: "meta", externalCampaignId: "222" }, lookups);
  assert.deepEqual(calls, [`external:${A}:meta:222`]);
});

test("an existing campaign needs BOTH fields and cannot be mixed with an AutoAds AI campaign", async () => {
  for (const hint of [
    { externalPlatform: "google" as const },
    { externalCampaignId: "111" },
    { externalPlatform: "google" as const, externalCampaignId: "111", campaignId: "g-camp-a", platform: "google" as const },
    { externalPlatform: "meta" as const, externalCampaignId: "222", adSetId: "m-set-a" },
  ]) {
    const r = await resolveAssistantContext(A, hint, lookups);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.status, 400);
  }
});

test("the hint schema accepts only a numeric platform campaign id", async () => {
  const { contextHintSchema } = await import("./context");
  assert.ok(contextHintSchema.safeParse({ externalPlatform: "google", externalCampaignId: "123" }).success);
  for (const bad of ["abc", "12 OR 1=1", "", "1".repeat(40), "../1"]) {
    assert.equal(contextHintSchema.safeParse({ externalPlatform: "google", externalCampaignId: bad }).success, false);
  }
});

test("a stored snapshot of an existing campaign carries NO platform name and no status", async () => {
  const { storableContext, EXTERNAL_CAMPAIGN_STORED_NAME, describeContext } = await import("./context");
  const r = await resolveAssistantContext(A, { externalPlatform: "google", externalCampaignId: "111" }, lookups);
  assert.ok(r.ok);
  const stored = storableContext(r.context);
  assert.deepEqual(stored.campaign, { id: "111", name: EXTERNAL_CAMPAIGN_STORED_NAME, status: null });
  assert.doesNotMatch(JSON.stringify(stored), /Brand search/);
  assert.match(describeContext(r.context), /^Existing Google Ads campaign “Brand search”/);
  // An AutoAds AI campaign's context is stored unchanged.
  const own = await resolveAssistantContext(A, { platform: "google", campaignId: "g-camp-a" }, lookups);
  assert.ok(own.ok);
  assert.equal(storableContext(own.context), own.context);
});
