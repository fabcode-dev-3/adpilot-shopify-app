import { findConnections } from "../../db/repo/connections";
import { findShopifyConnection } from "../../db/repo/shopify-connections";
import { listCampaigns, findCampaign, listAdGroups, listCampaignAds, listChanges } from "../../db/repo/campaigns";
import { listPipelines, findPipeline } from "../../db/repo/pipelines";
import { listKeywords, findAdCopy } from "../../db/repo/campaign-build";
import { listOptimizerRuns } from "../../db/repo/optimizer";
import {
  listMetaCampaigns,
  findMetaCampaign,
  findMetaAdSet,
  findMetaAd,
  findMetaAdSetForCampaign,
  findMetaAdForCampaign,
} from "../../db/repo/meta-campaigns";
import { listMetaPipelines, findMetaPipeline } from "../../db/repo/meta-pipelines";
import { findMetaAdPlan } from "../../db/repo/meta-ad-plans";
import { findMetaAdSetPlan } from "../../db/repo/meta-ad-set-plans";
import { listAdImages } from "../../db/repo/meta-ad-images";
import { listCreativeAssets } from "../../db/repo/creative";
import { listMetaRecommendations, findMetaAnalysis } from "../../db/repo/meta-recommendations";
import {
  listShopifyProducts,
  countShopifyProducts,
  findShopifyProductForWorkspace,
} from "../../db/repo/shopify-products";
import type { ShopifyProductAttrs } from "../../db/models/ShopifyProduct";
import { loadStoreKnowledge, toPublicStoreCrawlRow } from "../../store/knowledge";
import { findLatestMutableStoreCrawl } from "../../db/repo/store";
import { loadStatsView } from "../../google-ads/stats/view";
import { loadMetaStatsView } from "../../meta-ads/stats-view-load";
import { loadMetaLaunchState } from "../../meta-ads/launch-status";
import { checkMetaLaunchReadiness } from "../../meta-ads/launch-readiness";
import { adReviewFromRow } from "../../meta-ads/ad-plan";
import {
  toPublicGoogleConnection,
  toPublicMetaConnection,
  toPublicShopifyConnection,
} from "../../workspace/serialize";
import { describeGoogleConnection } from "../../workspace/connection-state";
import { describeMetaConnection } from "../../workspace/meta-connection-state";
import type { KnowledgeSources } from "./retrieve";
import { assistantCampaignName } from "./names";
import type { ShopifyProductKnowledge } from "./types";
import { META_ADS_ENABLED } from "../../ui/features";

// ─────────────────────────────────────────────────────────────────────────────
// THE PRODUCTION KNOWLEDGE SOURCES — the existing repositories and database-only
// loaders, projected into the assistant's allow-listed shapes (`types.ts`).
//
// NOTHING HERE CALLS GOOGLE, META, SHOPIFY, S3 OR A MODEL. Each loader reused is
// the one the matching page already uses, and each documents itself as a
// database read: `loadStatsView` ("from stored rows only"), `loadMetaStatsView`
// ("no Graph call, no spend"), `loadStoreKnowledge` (the store reader),
// `checkMetaLaunchReadiness` ("free: database reads and a dry-run plan"). One
// implementation per rule — the assistant sees what the merchant's screen sees.
//
// EVERY FUNCTION TAKES `workspaceId` FIRST and passes it to every read, and every
// by-id read is `{ _id, workspaceId }` in the repository. Lists are BOUNDED.
// ─────────────────────────────────────────────────────────────────────────────

export const KNOWLEDGE_LIMITS = {
  campaigns: 50,
  builds: 50,
  keywords: 200,
  optimizerRuns: 5,
  failedChanges: 10,
  recommendations: 20,
  policyFindings: 20,
  images: 20,
  products: 20,
  productRefs: 10,
  seeds: 20,
} as const;

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function product(row: ShopifyProductAttrs): ShopifyProductKnowledge {
  return {
    id: row._id,
    title: row.title,
    status: row.status ?? null,
    priceMinMicros: row.priceMinMicros ?? null,
    priceMaxMicros: row.priceMaxMicros ?? null,
    currencyCode: row.currencyCode ?? null,
    totalInventory: row.totalInventory ?? null,
    availableForAds: Boolean(row.availableForAds),
    productUrl: row.productUrl ?? null,
  };
}

export const repositoryKnowledgeSources: KnowledgeSources = {
  async connections(workspaceId) {
    const [{ google, meta }, shopify] = await Promise.all([
      findConnections(workspaceId),
      findShopifyConnection(workspaceId),
    ]);
    return {
      google: describeGoogleConnection(google ? toPublicGoogleConnection(google) : null).state,
      // Meta Ads is switched off (lib/ui/features.ts): any stored Meta connection is not reported.
      meta: describeMetaConnection(META_ADS_ENABLED && meta ? toPublicMetaConnection(meta) : null).state,
      shopify: shopify ? toPublicShopifyConnection(shopify).status : "absent",
    };
  },

  async store(workspaceId) {
    // The one reader other features use: it resolves the activation pointer and
    // refuses a stale or unfinished crawl rather than handing back an empty one.
    const [knowledge, pending] = await Promise.all([loadStoreKnowledge(workspaceId), findLatestMutableStoreCrawl(workspaceId)]);
    const profile = knowledge?.profile ?? null;
    const active = knowledge?.activeCrawl ?? null;
    const activeRow = active ? toPublicStoreCrawlRow(active, profile?.activeCrawlId ?? null) : null;
    return {
      storeName: profile?.storeName ?? null,
      storeUrl: profile?.storeUrl ?? null,
      niche: profile?.niche ?? null,
      brandTone: profile?.brandTone ?? null,
      brandVoice: profile?.brandVoice ?? null,
      targetAudience: profile?.targetAudience ?? null,
      crawledAt: iso(profile?.crawledAt),
      activeCrawl:
        active && activeRow
          ? {
              crawledAt: activeRow.crawledAt,
              pageCount: activeRow.pageCount,
              productCount: activeRow.productCount,
              seeds: (active.seeds ?? []).slice(0, KNOWLEDGE_LIMITS.seeds),
            }
          : null,
      pendingCrawl: pending ? { status: pending.status, failedStep: pending.failedStep ?? null, error: pending.error ?? null } : null,
    };
  },

  // ── Google ──

  async googleOverview(workspaceId) {
    const [campaigns, pipelines] = await Promise.all([
      listCampaigns(workspaceId, KNOWLEDGE_LIMITS.campaigns),
      listPipelines(workspaceId, KNOWLEDGE_LIMITS.builds),
    ]);
    return {
      campaigns: campaigns.map((c) => ({
        id: c._id,
        name: assistantCampaignName(c.campaignName),
        campaignType: c.campaignType,
        status: c.localStatus,
        statusConfirmedAt: iso(c.statusConfirmedAt),
        budgetDailyMicros: c.budgetDailyMicros ?? null,
        launchedAt: iso(c.launchedAt),
      })),
      builds: pipelines.map((p) => ({
        id: p._id,
        name: p.name,
        campaignType: p.campaignType,
        objective: p.objective,
        stage: p.stage,
        policyStatus: p.policyStatus ?? null,
        lastErrorCode: p.lastErrorCode ?? null,
        lastErrorAt: iso(p.lastErrorAt),
      })),
    };
  },

  async googleCampaign(workspaceId, campaignId) {
    const campaign = await findCampaign(workspaceId, campaignId);
    if (!campaign) return null;
    const [pipeline, adGroups, ads, keywords, adCopy] = await Promise.all([
      findPipeline(workspaceId, campaign.pipelineId),
      listAdGroups(workspaceId, campaign._id),
      listCampaignAds(workspaceId, campaign._id).then((rows) =>
        rows.map((a) => ({
          id: a._id,
          adGroupId: a.adGroupId,
          googleAdId: a.googleAdId,
          headlineCount: a.headlineCount ?? 0,
          descriptionCount: a.descriptionCount ?? 0,
        })),
      ),
      listKeywords(workspaceId, campaign.pipelineId, KNOWLEDGE_LIMITS.keywords + 1),
      findAdCopy(workspaceId, campaign.pipelineId),
    ]);
    return {
      campaign: {
        id: campaign._id,
        name: assistantCampaignName(campaign.campaignName),
        campaignType: campaign.campaignType,
        status: campaign.localStatus,
        statusConfirmedAt: iso(campaign.statusConfirmedAt),
        budgetDailyMicros: campaign.budgetDailyMicros ?? null,
        launchedAt: iso(campaign.launchedAt),
        biddingStrategy: campaign.biddingStrategy ?? null,
        locationCode: campaign.locationCode ?? null,
      },
      build: pipeline
        ? {
            id: pipeline._id,
            objective: pipeline.objective,
            stage: pipeline.stage,
            landingPageUrl: pipeline.landingPageUrl ?? null,
            targetMarketName: pipeline.targetMarketName ?? null,
            languageCodes: [...(pipeline.languageCodes ?? [])],
          }
        : null,
      adGroups: adGroups.map((g) => ({ id: g._id, name: g.name, keywordCount: g.keywordCount ?? 0, finalUrl: g.finalUrl ?? null })),
      keywords: keywords.slice(0, KNOWLEDGE_LIMITS.keywords).map((k) => ({
        text: k.text,
        matchType: k.matchType,
        adGroupName: k.adGroupName ?? null,
        enabled: k.enabled !== false,
        verdict: k.verdict ?? null,
        avgMonthlySearches: k.avgMonthlySearches ?? null,
        priorityLabel: k.priorityLabel ?? null,
      })),
      keywordsTruncated: keywords.length > KNOWLEDGE_LIMITS.keywords,
      ads,
      adCopy: adCopy ? { headlines: [...adCopy.headlines], descriptions: [...adCopy.descriptions] } : null,
    };
  },

  async googleStats(workspaceId, campaignId, days = 30) {
    const loaded = await loadStatsView(workspaceId, campaignId, days);
    return loaded ? loaded.view : null;
  },

  async googleOptimizerRuns(workspaceId, campaignId) {
    const runs = await listOptimizerRuns(workspaceId, campaignId, KNOWLEDGE_LIMITS.optimizerRuns);
    return runs.map((r) => ({
      ranAt: iso(r.ranAt),
      summary: r.summary ?? null,
      findingCount: r.findingCount ?? 0,
      criticalCount: r.criticalCount ?? 0,
      actionTaken: r.actionTaken ?? null,
    }));
  },

  async googleReview(workspaceId, campaignId) {
    const campaign = await findCampaign(workspaceId, campaignId);
    if (!campaign) return null;
    const [pipeline, adCopy, changes] = await Promise.all([
      findPipeline(workspaceId, campaign.pipelineId),
      findAdCopy(workspaceId, campaign.pipelineId),
      listChanges(workspaceId, { campaignId: campaign._id, limit: 50 }),
    ]);
    return {
      adCopyPolicy: adCopy
        ? {
            status: adCopy.policyStatus ?? null,
            summary: adCopy.policySummary ?? null,
            issueCount: adCopy.policyIssues?.length ?? 0,
            assetStatus: adCopy.assetPolicyStatus ?? null,
            assetSummary: adCopy.assetPolicySummary ?? null,
            checkedAt: iso(adCopy.policyCheckedAt),
          }
        : null,
      buildPolicyStatus: pipeline?.policyStatus ?? null,
      lastErrorCode: pipeline?.lastErrorCode ?? null,
      lastErrorAt: iso(pipeline?.lastErrorAt),
      failedChanges: changes
        .filter((c) => c.platform === "google" && c.outcome === "failed")
        .slice(0, KNOWLEDGE_LIMITS.failedChanges)
        .map((c) => ({ kind: c.kind, errorCode: c.errorCode ?? null, createdAt: iso(c.createdAt) })),
    };
  },

  // ── Meta ──

  async metaOverview(workspaceId) {
    const [campaigns, pipelines] = await Promise.all([
      listMetaCampaigns(workspaceId, KNOWLEDGE_LIMITS.campaigns),
      listMetaPipelines(workspaceId, KNOWLEDGE_LIMITS.builds),
    ]);
    return {
      campaigns: campaigns.map((c) => ({
        id: c._id,
        name: assistantCampaignName(c.campaignName),
        objective: c.objective ?? null,
        status: c.localStatus,
        statusConfirmedAt: iso(c.statusConfirmedAt),
        budgetDailyMinorUnits: c.budgetDailyMinorUnits ?? null,
        currencyCode: c.currencyCode ?? null,
        launchedAt: iso(c.launchedAt),
      })),
      builds: pipelines.map((p) => ({
        id: p._id,
        name: p.name,
        objective: p.objective,
        stage: p.stage,
        lastErrorCode: p.lastErrorCode ?? null,
        lastErrorAt: iso(p.lastErrorAt),
      })),
    };
  },

  async metaCampaign(workspaceId, campaignId, select) {
    const campaign = await findMetaCampaign(workspaceId, campaignId);
    if (!campaign) return null;
    const mp = campaign.metaPipelineId;
    const [pipeline, adSet, ad, adSetPlan, adPlan, adImages, assets] = await Promise.all([
      findMetaPipeline(workspaceId, mp),
      select.adSetId ? findMetaAdSet(workspaceId, campaign._id, select.adSetId) : findMetaAdSetForCampaign(workspaceId, campaign._id),
      select.adId ? findMetaAd(workspaceId, campaign._id, select.adId) : findMetaAdForCampaign(workspaceId, campaign._id),
      findMetaAdSetPlan(workspaceId, mp),
      findMetaAdPlan(workspaceId, mp),
      listAdImages(workspaceId, mp),
      listCreativeAssets(workspaceId, mp, KNOWLEDGE_LIMITS.images),
    ]);

    const refs = new Set<string>();
    if (adPlan?.shopifyProductRef) refs.add(adPlan.shopifyProductRef);
    for (const card of adPlan?.cards ?? []) if (card.shopifyProductRef) refs.add(card.shopifyProductRef);
    for (const image of adImages) if (image.shopifyProductRef) refs.add(image.shopifyProductRef);

    return {
      campaign: {
        id: campaign._id,
        name: assistantCampaignName(campaign.campaignName),
        objective: campaign.objective ?? null,
        status: campaign.localStatus,
        statusConfirmedAt: iso(campaign.statusConfirmedAt),
        budgetDailyMinorUnits: campaign.budgetDailyMinorUnits ?? null,
        currencyCode: campaign.currencyCode ?? null,
        launchedAt: iso(campaign.launchedAt),
        metaPipelineId: mp,
      },
      build: pipeline
        ? { id: pipeline._id, objective: pipeline.objective, stage: pipeline.stage, landingPageUrl: pipeline.landingPageUrl ?? null }
        : null,
      adSet: adSet
        ? {
            id: adSet._id,
            metaAdSetId: adSet.metaAdSetId,
            name: adSet.name,
            status: adSet.localStatus,
            budgetDailyMinorUnits: adSet.budgetDailyMinorUnits ?? null,
          }
        : null,
      targeting: adSetPlan
        ? {
            locationCodes: [...(adSetPlan.locationCodes ?? [])],
            ageMin: adSetPlan.ageMin ?? null,
            ageMax: adSetPlan.ageMax ?? null,
            genders: adSetPlan.genders ?? null,
            placementMode: adSetPlan.placementMode ?? null,
            publisherPlatforms: [...(adSetPlan.publisherPlatforms ?? [])],
          }
        : null,
      ad: ad
        ? { id: ad._id, metaAdId: ad.metaAdId, name: ad.name, status: ad.localStatus, callToAction: ad.callToAction ?? null }
        : null,
      creative: adPlan
        ? {
            format: adPlan.format ?? null,
            primaryText: adPlan.primaryText ?? null,
            headline: adPlan.headline ?? null,
            description: adPlan.description ?? null,
            callToAction: adPlan.callToAction ?? null,
            subjectKind: adPlan.subjectKind ?? null,
            subjectLabel: adPlan.subjectLabel ?? null,
            cardCount: adPlan.cards?.length ?? 0,
          }
        : null,
      // Status, shape and whether Meta has it — never the S3 key, the source URL or the bytes.
      images: assets.map((a) => ({
        id: a._id,
        status: a.status,
        source: a.source ?? null,
        placement: a.placement ?? null,
        aspectRatio: a.aspectRatio ?? null,
        width: a.width ?? null,
        height: a.height ?? null,
        selected: Boolean(a.selectedAt),
        uploadedToMeta: Boolean(a.metaImageHash),
        lastErrorCode: a.lastErrorCode ?? null,
      })),
      productRefs: [...refs].slice(0, KNOWLEDGE_LIMITS.productRefs),
    };
  },

  async metaStats(workspaceId, campaignId, days = 30) {
    const loaded = await loadMetaStatsView(workspaceId, campaignId, days);
    return loaded ? loaded.view : null;
  },

  async metaRecommendations(workspaceId, campaignId) {
    const [recs, analysis] = await Promise.all([
      listMetaRecommendations(workspaceId, campaignId, KNOWLEDGE_LIMITS.recommendations),
      findMetaAnalysis(workspaceId, campaignId),
    ]);
    return {
      items: recs.map((r) => ({
        id: r._id,
        rule: r.rule,
        type: r.type,
        title: r.title,
        rationale: r.rationale,
        confidence: r.confidence,
        status: r.status,
        proposedChange: r.proposedChange
          ? {
              kind: r.proposedChange.kind,
              fromMicros: r.proposedChange.fromMicros,
              toMicros: r.proposedChange.toMicros,
              factor: r.proposedChange.factor,
            }
          : null,
        windowSince: r.windowSince ?? null,
        windowUntil: r.windowUntil ?? null,
      })),
      analysis: analysis
        ? {
            generatedAt: iso(analysis.generatedAt),
            summary: analysis.summary ?? null,
            summarySource: analysis.summarySource ?? null,
            caveats: [...(analysis.caveats ?? [])],
            indicators: (analysis.indicators ?? []).map((i) => ({ tone: i.tone, text: i.text })),
            skipped: (analysis.skipped ?? []).map((s) => ({ rule: s.rule, dataSufficiency: s.dataSufficiency, reason: s.reason })),
          }
        : null,
    };
  },

  async metaReview(workspaceId, campaignId, websiteUrl) {
    const campaign = await findMetaCampaign(workspaceId, campaignId);
    if (!campaign) return null;
    const mp = campaign.metaPipelineId;
    const [adPlan, launch] = await Promise.all([findMetaAdPlan(workspaceId, mp), loadMetaLaunchState(workspaceId, mp)]);
    const review = adPlan ? adReviewFromRow(adPlan) : null;

    let readiness = null;
    if (launch && launch.state !== "launched") {
      const checked = await checkMetaLaunchReadiness({
        workspaceId,
        metaPipelineId: mp,
        actorUserId: null,
        workspaceWebsiteUrl: websiteUrl,
      });
      readiness = { ready: checked.ready, blockers: checked.blockers, warnings: checked.warnings };
    }

    return {
      adPolicy: review
        ? {
            status: review.status,
            freshness: review.freshness,
            summary: review.summary,
            findings: review.findings
              .slice(0, KNOWLEDGE_LIMITS.policyFindings)
              .map((f) => ({ field: f.field, severity: f.severity, message: f.message })),
            checkedAt: iso(review.checkedAt),
          }
        : null,
      launch: launch
        ? {
            state: launch.state,
            created: launch.created,
            failedStep: launch.failedStep,
            failureCode: launch.failureCode,
            failureMessage: launch.failureMessage,
            resumable: launch.resumable,
          }
        : null,
      readiness,
    };
  },

  // ── Shopify ──

  async shopify(workspaceId, select) {
    const counts = await countShopifyProducts(workspaceId);
    if (select.productRefs === null) {
      const rows = await listShopifyProducts(workspaceId, { limit: KNOWLEDGE_LIMITS.products });
      return { counts, products: rows.map(product), productsTruncated: counts.total > rows.length };
    }
    const rows = await Promise.all(
      select.productRefs.slice(0, KNOWLEDGE_LIMITS.productRefs).map((id) => findShopifyProductForWorkspace(workspaceId, id)),
    );
    return {
      counts,
      products: rows.filter((row): row is ShopifyProductAttrs => row !== null).map(product),
      productsTruncated: select.productRefs.length > KNOWLEDGE_LIMITS.productRefs,
    };
  },
};
