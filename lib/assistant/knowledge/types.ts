import type { MetaStatsView } from "../../meta-ads/stats-view";
import type { StatsView } from "../../google-ads/stats/view";
import type { MetaLaunchState } from "../../meta-ads/launch-state";
import type { ReadinessFinding as MetaReadinessFinding } from "../../meta-ads/launch-readiness";

// ─────────────────────────────────────────────────────────────────────────────
// THE ASSISTANT'S KNOWLEDGE — the shape of what it may see. Phase 2.
//
// STRUCTURED CONTEXT ONLY. Every value here was READ FROM THIS WORKSPACE'S OWN
// ROWS by an existing repository or database-only loader. Nothing is fetched
// live from Google or Meta, nothing is computed by a model, nothing is written.
//
// ALLOW-LISTED PROJECTIONS (D7's rule applied here): each type names the fields
// it carries, and the production sources copy exactly those. A new column on a
// model is invisible to the assistant until someone deliberately adds it — so
// no credential envelope, S3 key, source image URL or user id can arrive by a
// spread.
//
// A SECTION NEVER FAKES AN EMPTY ANSWER. A read that failed is `unavailable`
// with a reason; data outside the current campaign/platform context is
// `not_in_scope` with a reason. Neither is a finding (a failed read is never a
// finding, CLAUDE.md data-policy rule 6) and neither is an empty list.
// ─────────────────────────────────────────────────────────────────────────────

export type Section<T> =
  | { status: "ok"; data: T }
  | { status: "unavailable"; reason: string }
  | { status: "not_in_scope"; reason: string };

export type KnowledgeScope = "workspace" | "google_campaign" | "meta_campaign";

export interface WorkspaceKnowledge {
  id: string;
  name: string;
  websiteUrl: string;
  connections: { google: string; meta: string; shopify: string };
}

export interface StoreGrounding {
  storeName: string | null;
  storeUrl: string | null;
  niche: string | null;
  brandTone: string | null;
  brandVoice: string | null;
  targetAudience: string | null;
  crawledAt: string | null;
  activeCrawl: { crawledAt: string; pageCount: number | null; productCount: number | null; seeds: string[] } | null;
  pendingCrawl: { status: string; failedStep: string | null; error: string | null } | null;
}

// ── Google ──────────────────────────────────────────────────────────────────

export interface GoogleCampaignSummary {
  id: string;
  name: string;
  campaignType: string;
  /** As last confirmed by a platform call — never a live read. */
  status: string;
  statusConfirmedAt: string | null;
  budgetDailyMicros: number | null;
  launchedAt: string | null;
}

export interface GoogleBuildSummary {
  id: string;
  name: string;
  campaignType: string;
  objective: string;
  stage: string;
  policyStatus: string | null;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
}

export interface GoogleOverview {
  campaigns: GoogleCampaignSummary[];
  builds: GoogleBuildSummary[];
}

export interface GoogleCampaignDetail {
  campaign: GoogleCampaignSummary & { biddingStrategy: string | null; locationCode: number | null };
  build: {
    id: string;
    objective: string;
    stage: string;
    landingPageUrl: string | null;
    targetMarketName: string | null;
    languageCodes: number[];
  } | null;
  adGroups: { id: string; name: string; keywordCount: number; finalUrl: string | null }[];
  keywords: {
    text: string;
    matchType: string;
    adGroupName: string | null;
    enabled: boolean;
    verdict: string | null;
    avgMonthlySearches: number | null;
    priorityLabel: string | null;
  }[];
  keywordsTruncated: boolean;
  ads: { id: string; adGroupId: string; googleAdId: string; headlineCount: number; descriptionCount: number }[];
  adCopy: { headlines: string[]; descriptions: string[] } | null;
}

/** The saved stats view, minus the analysis (that lives in recommendations). */
export type GoogleStats = Omit<StatsView, "findings" | "skipped">;

export interface GoogleRecommendations {
  findings: StatsView["findings"];
  skipped: StatsView["skipped"];
  optimizerRuns: {
    ranAt: string | null;
    summary: string | null;
    findingCount: number;
    criticalCount: number;
    actionTaken: string | null;
  }[];
}

export interface GoogleReview {
  adCopyPolicy: {
    status: string | null;
    summary: string | null;
    issueCount: number;
    assetStatus: string | null;
    assetSummary: string | null;
    checkedAt: string | null;
  } | null;
  buildPolicyStatus: string | null;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  /** Failed account changes (a launch or control that did not apply). */
  failedChanges: { kind: string; errorCode: string | null; createdAt: string | null }[];
}

export interface GoogleCampaignKnowledge {
  detail: GoogleCampaignDetail;
  stats: Section<GoogleStats>;
  recommendations: Section<GoogleRecommendations>;
  review: Section<GoogleReview>;
}

// ── Meta ────────────────────────────────────────────────────────────────────

export interface MetaCampaignSummary {
  id: string;
  name: string;
  objective: string | null;
  /** As last confirmed by a platform call — never a live read. */
  status: string;
  statusConfirmedAt: string | null;
  budgetDailyMinorUnits: number | null;
  currencyCode: string | null;
  launchedAt: string | null;
}

export interface MetaBuildSummary {
  id: string;
  name: string;
  objective: string;
  stage: string;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
}

export interface MetaOverview {
  campaigns: MetaCampaignSummary[];
  builds: MetaBuildSummary[];
}

export interface MetaCampaignDetail {
  campaign: MetaCampaignSummary & { metaPipelineId: string };
  build: { id: string; objective: string; stage: string; landingPageUrl: string | null } | null;
  adSet: {
    id: string;
    metaAdSetId: string;
    name: string;
    status: string;
    budgetDailyMinorUnits: number | null;
  } | null;
  targeting: {
    /** Geo target ids from this app's own picker. */
    locationCodes: number[];
    ageMin: number | null;
    ageMax: number | null;
    genders: string | null;
    placementMode: string | null;
    publisherPlatforms: string[];
  } | null;
  ad: { id: string; metaAdId: string; name: string; status: string; callToAction: string | null } | null;
  creative: {
    format: string | null;
    primaryText: string | null;
    headline: string | null;
    description: string | null;
    callToAction: string | null;
    subjectKind: string | null;
    subjectLabel: string | null;
    cardCount: number;
  } | null;
  images: {
    id: string;
    status: string;
    source: string | null;
    placement: string | null;
    aspectRatio: string | null;
    width: number | null;
    height: number | null;
    selected: boolean;
    uploadedToMeta: boolean;
    lastErrorCode: string | null;
  }[];
}

/**
 * What the Meta source returns: the detail PLUS the Shopify product ids the ad
 * names. The refs are INTERNAL — retrieval resolves them `{ _id, workspaceId }`
 * and returns only products that resolve, never the raw ids. A ref is a value on
 * a row and proves nothing; a crafted ref to another tenant's product id must
 * not surface even as an id.
 */
export interface MetaCampaignDetailSource extends MetaCampaignDetail {
  productRefs: string[];
}

export type MetaStats = MetaStatsView;

export interface MetaRecommendations {
  items: {
    id: string;
    rule: string;
    type: string;
    title: string;
    rationale: string;
    confidence: string;
    status: string;
    proposedChange: { kind: string; fromMicros: number; toMicros: number; factor: number } | null;
    windowSince: string | null;
    windowUntil: string | null;
  }[];
  analysis: {
    generatedAt: string | null;
    summary: string | null;
    summarySource: string | null;
    caveats: string[];
    indicators: { tone: string; text: string }[];
    skipped: { rule: string; dataSufficiency: string; reason: string }[];
  } | null;
}

export interface MetaReview {
  adPolicy: {
    status: string;
    freshness: string;
    summary: string | null;
    findings: { field: string; severity: string; message: string }[];
    checkedAt: string | null;
  } | null;
  launch: MetaLaunchState | null;
  /** Present only when the campaign is not fully launched — a launched one has nothing to be ready for. */
  readiness: { ready: boolean; blockers: MetaReadinessFinding[]; warnings: MetaReadinessFinding[] } | null;
}

export interface MetaCampaignKnowledge {
  detail: MetaCampaignDetail;
  stats: Section<MetaStats>;
  recommendations: Section<MetaRecommendations>;
  review: Section<MetaReview>;
}

// ── Shopify ─────────────────────────────────────────────────────────────────

export interface ShopifyProductKnowledge {
  id: string;
  title: string;
  status: string | null;
  priceMinMicros: number | null;
  priceMaxMicros: number | null;
  currencyCode: string | null;
  totalInventory: number | null;
  availableForAds: boolean;
  productUrl: string | null;
}

export interface ShopifyKnowledge {
  counts: { total: number; available: number };
  /** The workspace view lists a bounded sample; a campaign view lists only the products that campaign names. */
  products: ShopifyProductKnowledge[];
  productsTruncated: boolean;
}

// ── the whole ───────────────────────────────────────────────────────────────

export interface AssistantKnowledge {
  scope: KnowledgeScope;
  retrievedAt: string;
  workspace: Section<WorkspaceKnowledge>;
  store: Section<StoreGrounding>;
  google: Section<GoogleOverview | GoogleCampaignKnowledge>;
  meta: Section<MetaOverview | MetaCampaignKnowledge>;
  shopify: Section<ShopifyKnowledge>;
}
