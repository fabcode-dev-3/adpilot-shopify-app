import { test, before, after, beforeEach } from "node:test";
import { metaTest } from "../../testing/meta-test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import { connectMongo } from "../mongo";
import { Pipeline } from "../models/Pipeline";
import { Keyword } from "../models/Keyword";
import { AdCopy } from "../models/AdCopy";
import { Campaign, CampaignAd, CampaignAdGroup } from "../models/Campaign";
import { MetaPipeline } from "../models/MetaPipeline";
import { MetaAd, MetaAdSet, MetaCampaign } from "../models/MetaCampaign";
import { MetaAdPlan } from "../models/MetaAdPlan";
import { MetaAdSetPlan } from "../models/MetaAdSetPlan";
import { MetaAnalysis, MetaRecommendation } from "../models/MetaRecommendation";
import { ShopifyProduct } from "../models/ShopifyProduct";
import { CreativeAsset } from "../models/CreativeAsset";
import { StoreProfile } from "../models/StoreProfile";
import { isDeniedKey } from "../serialize";
import { resolveAssistantContext } from "../../assistant/resolve-context";
import { repositoryContextLookups } from "../../assistant/context-lookups";
import { retrieveKnowledge } from "../../assistant/knowledge/retrieve";
import { repositoryKnowledgeSources } from "../../assistant/knowledge/sources";
import type { AssistantContextHint } from "../../assistant/context";
import type {
  AssistantKnowledge,
  GoogleCampaignKnowledge,
  GoogleOverview,
  MetaCampaignKnowledge,
  MetaOverview,
  ShopifyKnowledge,
} from "../../assistant/knowledge/types";

// THE PRODUCTION COMPOSITION against a REAL mongod — exactly what the routes do:
// resolve the hint in the authorized workspace, then retrieve through the real
// repositories and database-only loaders. Two workspaces, every row carrying a
// marker (`ALPHA-…` / `BETA-…`), so "B leaked into A" is a string search.

let mongod: MongoMemoryServer;
const A = { id: "ws-alpha", name: "Alpha", websiteUrl: "https://alpha.example" };
const B = { id: "ws-beta", name: "Beta", websiteUrl: "https://beta.example" };
const NOW = new Date("2026-09-24T10:00:00Z");

const MODELS = [
  Pipeline, Keyword, AdCopy, Campaign, CampaignAdGroup, CampaignAd, MetaPipeline, MetaCampaign, MetaAdSet, MetaAd,
  MetaAdPlan, MetaAdSetPlan, MetaRecommendation, MetaAnalysis, ShopifyProduct, CreativeAsset, StoreProfile,
] as const;

before(async () => {
  mongod = await MongoMemoryServer.create({ instance: { dbName: "adpilot_shopify" } });
  process.env.MONGO_URI = mongod.getUri("adpilot_shopify");
  process.env.MONGO_DB_NAME = "adpilot_shopify";
  await connectMongo();
});

after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

async function seed(ws: string, tag: "ALPHA" | "BETA", s: "a" | "b") {
  const insert = (model: { collection: { insertMany(docs: never[]): Promise<unknown> } }, docs: object[]) =>
    model.collection.insertMany(docs as never[]);
  await insert(Pipeline, [{ _id: `p-${s}`, workspaceId: ws, name: `${tag}-build`, campaignType: "rsa", objective: "sales", stage: "launched", policyStatus: "passed", languageCodes: [1000], createdAt: NOW }]);
  await insert(Campaign, [{ _id: `g-camp-${s}`, workspaceId: ws, pipelineId: `p-${s}`, campaignType: "rsa", campaignName: `${tag}-google-campaign`, localStatus: "enabled", budgetDailyMicros: 5_000_000, biddingStrategy: "maximize_clicks", createdAt: NOW, launchedAt: NOW }]);
  await insert(CampaignAdGroup, [
    { _id: `g-ag-${s}-1`, workspaceId: ws, campaignId: `g-camp-${s}`, googleAdGroupId: "1", name: `${tag}-group-running`, keywordCount: 1, createdAt: NOW },
    { _id: `g-ag-${s}-2`, workspaceId: ws, campaignId: `g-camp-${s}`, googleAdGroupId: "2", name: `${tag}-group-trail`, keywordCount: 1, createdAt: NOW },
  ]);
  await insert(CampaignAd, [
    { _id: `g-ad-${s}-1`, workspaceId: ws, campaignId: `g-camp-${s}`, adGroupId: `g-ag-${s}-1`, googleAdId: "111", headlineCount: 10, descriptionCount: 4, createdAt: NOW },
    { _id: `g-ad-${s}-2`, workspaceId: ws, campaignId: `g-camp-${s}`, adGroupId: `g-ag-${s}-2`, googleAdId: "222", headlineCount: 8, descriptionCount: 3, createdAt: NOW },
  ]);
  await insert(Keyword, [
    { _id: `kw-${s}-1`, workspaceId: ws, pipelineId: `p-${s}`, text: `${tag}-running shoes`, matchType: "phrase", adGroupName: `${tag}-group-running`, enabled: true, createdAt: NOW },
    { _id: `kw-${s}-2`, workspaceId: ws, pipelineId: `p-${s}`, text: `${tag}-trail shoes`, matchType: "phrase", adGroupName: `${tag}-group-trail`, enabled: true, createdAt: NOW },
  ]);
  await insert(AdCopy, [{ _id: `copy-${s}`, workspaceId: ws, pipelineId: `p-${s}`, headlines: [`${tag}-headline`], descriptions: [`${tag}-description`], policyStatus: "passed", policyIssues: [], createdAt: NOW, updatedAt: NOW }]);

  await insert(MetaPipeline, [{ _id: `mp-${s}`, workspaceId: ws, name: `${tag}-meta-build`, campaignType: "meta_ad", objective: "website_traffic", stage: "launched", createdAt: NOW }]);
  await insert(MetaCampaign, [{ _id: `m-camp-${s}`, workspaceId: ws, metaPipelineId: `mp-${s}`, metaCampaignId: `${tag}-MC`, campaignName: `${tag}-meta-campaign`, objective: "OUTCOME_TRAFFIC", budgetDailyMinorUnits: 50000, currencyCode: "INR", localStatus: "paused", createdAt: NOW, launchedAt: NOW }]);
  await insert(MetaAdSet, [{ _id: `m-set-${s}`, workspaceId: ws, campaignId: `m-camp-${s}`, metaAdSetId: `${tag}-MAS`, name: `${tag}-ad-set`, localStatus: "paused", budgetDailyMinorUnits: 50000, createdAt: NOW }]);
  await insert(MetaAd, [{ _id: `m-ad-${s}`, workspaceId: ws, campaignId: `m-camp-${s}`, adSetId: `m-set-${s}`, metaAdId: `${tag}-MA`, name: `${tag}-ad`, callToAction: "SHOP_NOW", localStatus: "paused", createdAt: NOW }]);
  await insert(MetaAdSetPlan, [{ _id: `asp-${s}`, workspaceId: ws, metaPipelineId: `mp-${s}`, locationCodes: [2356], ageMin: 25, ageMax: 44, genders: "all", placementMode: "automatic", createdAt: NOW }]);
  await insert(MetaRecommendation, [{ _id: `rec-${s}`, workspaceId: ws, campaignId: `m-camp-${s}`, metaPipelineId: `mp-${s}`, rule: "low_ctr", type: "copy_update", title: `${tag}-recommendation`, rationale: "CTR is low.", confidence: "low", confidenceReason: "few clicks", fingerprint: `fp-${s}`, status: "pending", createdAt: NOW, updatedAt: NOW }]);
  await insert(MetaAnalysis, [{ _id: `an-${s}`, workspaceId: ws, campaignId: `m-camp-${s}`, metaPipelineId: `mp-${s}`, generatedAt: NOW, summary: `${tag}-analysis`, caveats: [], indicators: [], skipped: [] }]);
  await insert(CreativeAsset, [{ _id: `asset-${s}`, workspaceId: ws, metaPipelineId: `mp-${s}`, status: "ready", source: "generated", placement: "feed", aspectRatio: "1:1", storageKey: `adpilot-shopify/workspaces/${ws}/secret.png`, sourceImageUrl: `https://${tag}.example/img.png`, selectedAt: NOW, metaImageHash: "hash", createdAt: NOW }]);
  await insert(StoreProfile, [{ _id: `sp-${s}`, workspaceId: ws, storeUrl: `https://${tag}.example`, storeName: `${tag}-store`, niche: `${tag}-niche`, brandTone: "friendly", createdAt: NOW, updatedAt: NOW }]);
  await insert(ShopifyProduct, [
    { _id: `prod-${s}-1`, workspaceId: ws, shopifyProductId: "1", title: `${tag}-product-one`, availableForAds: true, createdAt: NOW },
    { _id: `prod-${s}-2`, workspaceId: ws, shopifyProductId: "2", title: `${tag}-product-two`, availableForAds: false, createdAt: NOW },
  ]);
}

beforeEach(async () => {
  await Promise.all(MODELS.map((m) => (m as unknown as mongoose.Model<object>).deleteMany({})));
  await seed(A.id, "ALPHA", "a");
  await seed(B.id, "BETA", "b");
  // A's ad names its OWN product — and a crafted reference to B's product id.
  await MetaAdPlan.collection.insertOne({
    _id: "plan-a", workspaceId: A.id, metaPipelineId: "mp-a", primaryText: "ALPHA-primary", headline: "ALPHA-headline-meta",
    callToAction: "SHOP_NOW", format: "carousel", policyStatus: "passed",
    cards: [{ shopifyProductRef: "prod-a-1" }, { shopifyProductRef: "prod-b-1" }], createdAt: NOW, updatedAt: NOW,
  } as never);
});

async function knowledgeFor(hint: AssistantContextHint | undefined): Promise<AssistantKnowledge> {
  const resolved = await resolveAssistantContext(A.id, hint, repositoryContextLookups);
  assert.ok(resolved.ok, `context did not resolve: ${JSON.stringify(resolved)}`);
  return retrieveKnowledge(A, resolved.context, repositoryKnowledgeSources, NOW);
}

function assertNoBeta(k: AssistantKnowledge) {
  const json = JSON.stringify(k);
  assert.doesNotMatch(json, /BETA|ws-beta|-b-\d|g-camp-b|m-camp-b|prod-b/, "workspace B's data reached workspace A's knowledge");
}

function deniedKeysIn(value: unknown, path = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => deniedKeysIn(v, `${path}[${i}]`));
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, v]) => [
    ...(isDeniedKey(key) ? [`${path}.${key}`] : []),
    ...deniedKeysIn(v, `${path}.${key}`),
  ]);
}

// ── retrieval, and isolation, through the real sources ──────────────────────

metaTest("WORKSPACE scope: A's overview lists A's campaigns, builds and products — nothing of B's", async () => {
  const k = await knowledgeFor(undefined);
  assert.equal(k.scope, "workspace");
  const google = (k.google as { data: GoogleOverview }).data;
  const meta = (k.meta as { data: MetaOverview }).data;
  const shopify = (k.shopify as { data: ShopifyKnowledge }).data;
  assert.deepEqual(google.campaigns.map((c) => c.name), ["ALPHA-google-campaign"]);
  assert.deepEqual(google.builds.map((b) => b.name), ["ALPHA-build"]);
  assert.deepEqual(meta.campaigns.map((c) => c.name), ["ALPHA-meta-campaign"]);
  assert.deepEqual(shopify.counts, { total: 2, available: 1 });
  assert.equal(k.store.status, "ok");
  const store = (k.store as { data: { storeName: string | null; niche: string | null; activeCrawl: unknown } }).data;
  assert.equal(store.storeName, "ALPHA-store");
  assert.equal(store.niche, "ALPHA-niche");
  assert.equal(store.activeCrawl, null, "no crawl is live, and that is reported as null — never an invented crawl");
  assert.equal(k.workspace.status, "ok");
  assertNoBeta(k);
});

test("GOOGLE scope: A's campaign detail, keywords, ads and copy — Meta not read, nothing of B's", async () => {
  const k = await knowledgeFor({ platform: "google", campaignId: "g-camp-a" });
  assert.equal(k.meta.status, "not_in_scope");
  const g = (k.google as { data: GoogleCampaignKnowledge }).data;
  assert.equal(g.detail.campaign.name, "ALPHA-google-campaign");
  assert.deepEqual(g.detail.keywords.map((kw) => kw.text).sort(), ["ALPHA-running shoes", "ALPHA-trail shoes"]);
  assert.equal(g.detail.ads.length, 2);
  assert.deepEqual(g.detail.adCopy?.headlines, ["ALPHA-headline"]);
  assert.equal(g.stats.status, "ok");
  assert.equal(g.review.status, "ok");
  assertNoBeta(k);
});

test("GOOGLE ad group context narrows keywords and ads through the real sources", async () => {
  const k = await knowledgeFor({ platform: "google", campaignId: "g-camp-a", adGroupId: "g-ag-a-1" });
  const d = (k.google as { data: GoogleCampaignKnowledge }).data.detail;
  assert.deepEqual(d.keywords.map((kw) => kw.text), ["ALPHA-running shoes"]);
  assert.deepEqual(d.ads.map((a) => a.id), ["g-ad-a-1"]);
  assert.deepEqual(d.adGroups.map((g) => g.name), ["ALPHA-group-running"]);
});

metaTest("META scope: A's campaign, ad set, ad, creative, images, recommendations — Google not read", async () => {
  const k = await knowledgeFor({ platform: "meta", campaignId: "m-camp-a", adSetId: "m-set-a", adId: "m-ad-a" });
  assert.equal(k.google.status, "not_in_scope");
  const m = (k.meta as { data: MetaCampaignKnowledge }).data;
  assert.equal(m.detail.campaign.name, "ALPHA-meta-campaign");
  assert.equal(m.detail.adSet?.name, "ALPHA-ad-set");
  assert.equal(m.detail.ad?.name, "ALPHA-ad");
  assert.equal(m.detail.creative?.headline, "ALPHA-headline-meta");
  assert.equal(m.detail.images.length, 1);
  assert.equal(m.detail.images[0].uploadedToMeta, true);
  assert.equal(m.stats.status, "ok");
  assert.equal(m.recommendations.status, "ok");
  const recs = (m.recommendations as { data: { items: { title: string }[]; analysis: { summary: string | null } | null } }).data;
  assert.deepEqual(recs.items.map((r) => r.title), ["ALPHA-recommendation"]);
  assert.equal(recs.analysis?.summary, "ALPHA-analysis");
  assert.equal(m.review.status, "ok");
  assertNoBeta(k);
});

metaTest("a CROSS-TENANT product reference on A's own ad is NOT resolved — B's product never appears", async () => {
  const k = await knowledgeFor({ platform: "meta", campaignId: "m-camp-a" });
  const shopify = (k.shopify as { data: ShopifyKnowledge }).data;
  assert.deepEqual(shopify.products.map((p) => p.title), ["ALPHA-product-one"]);
  // Not even the raw id of B's product surfaces — refs are resolved, never echoed.
  assertNoBeta(k);
});

metaTest("B's campaign id is refused BEFORE retrieval — the same 404 as a nonexistent id", async () => {
  for (const hint of [
    { platform: "google" as const, campaignId: "g-camp-b" },
    { platform: "meta" as const, campaignId: "m-camp-b" },
    { platform: "meta" as const, campaignId: "m-camp-a", adSetId: "m-set-b" },
  ]) {
    const resolved = await resolveAssistantContext(A.id, hint, repositoryContextLookups);
    assert.ok(!resolved.ok && resolved.status === 404);
  }
});

// ── what never leaves ───────────────────────────────────────────────────────

metaTest("no credential-shaped key, S3 key or source image URL reaches the knowledge", async () => {
  for (const hint of [undefined, { platform: "google" as const, campaignId: "g-camp-a" }, { platform: "meta" as const, campaignId: "m-camp-a" }]) {
    const k = await knowledgeFor(hint);
    assert.deepEqual(deniedKeysIn(k), []);
    const json = JSON.stringify(k);
    assert.doesNotMatch(json, /storageKey|secret\.png|sourceImageUrl|img\.png|requestedByUserId/);
  }
});

metaTest("retrieval WRITES NOTHING — every collection's count is unchanged", async () => {
  const counts = async () => Promise.all(MODELS.map((m) => (m as unknown as mongoose.Model<object>).countDocuments({})));
  const beforeCounts = await counts();
  await knowledgeFor(undefined);
  await knowledgeFor({ platform: "google", campaignId: "g-camp-a" });
  await knowledgeFor({ platform: "meta", campaignId: "m-camp-a" });
  assert.deepEqual(await counts(), beforeCounts);
});

metaTest("a PARTIAL Meta launch runs the database-only readiness check — and still writes nothing", async () => {
  await MetaAd.deleteMany({ workspaceId: A.id }); // campaign + ad set exist on Meta, the ad does not
  const counts = async () => Promise.all(MODELS.map((m) => (m as unknown as mongoose.Model<object>).countDocuments({})));
  const beforeCounts = await counts();

  const k = await knowledgeFor({ platform: "meta", campaignId: "m-camp-a" });
  const m = (k.meta as { data: MetaCampaignKnowledge }).data;
  assert.equal(m.review.status, "ok");
  const review = (m.review as { data: { launch: { state: string } | null; readiness: { ready: boolean } | null } }).data;
  assert.notEqual(review.launch?.state, "launched");
  assert.ok(review.readiness, "readiness is reported for a campaign that is not fully launched");
  assert.equal(typeof review.readiness.ready, "boolean");
  assert.deepEqual(await counts(), beforeCounts);
  assertNoBeta(k);
});
