import type { AssistantContext } from "../context";
import type { StatsView } from "../../google-ads/stats/view";
import type { MetaStatsView } from "../../meta-ads/stats-view";
import { META_ADS_ENABLED } from "../../ui/features";
import type {
  AssistantKnowledge,
  GoogleCampaignDetail,
  GoogleCampaignKnowledge,
  GoogleOverview,
  GoogleRecommendations,
  GoogleReview,
  GoogleStats,
  KnowledgeScope,
  MetaCampaignDetail,
  MetaCampaignDetailSource,
  MetaCampaignKnowledge,
  MetaOverview,
  MetaRecommendations,
  MetaReview,
  Section,
  ShopifyKnowledge,
  StoreGrounding,
  WorkspaceKnowledge,
} from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// RETRIEVAL — which knowledge a question gets, given its RESOLVED context.
//
// Pure orchestration over injected `KnowledgeSources` (the production ones are
// `sources.ts`, over the repository), so the scoping rules are testable without
// a database. Called only with:
//   · a workspace that `assertWorkspaceAccess` has already returned, and
//   · a context that `resolveAssistantContext` has already resolved in THAT
//     workspace — every id in it was read `{ _id, workspaceId }`.
// Every source call is passed that workspace's id and nothing else.
//
// SCOPE FOLLOWS CONTEXT:
//   no campaign          → workspace overview: store, both platforms' campaign
//                          and build lists, Shopify sample
//   a Google campaign    → that campaign's detail, saved stats, recommendations
//                          and review. META IS NOT READ — `not_in_scope`.
//   a Meta campaign      → the mirror: GOOGLE IS NOT READ.
// Below the campaign, an ad group / ad set / ad NARROWS what is returned to it.
//
// ONE SECTION'S FAILURE NEVER FAILS ANOTHER: every read is wrapped, and a read
// that throws becomes `unavailable` with a sentence — never an empty list, which
// would read as "checked, and there is none" (data-policy rule 6).
// ─────────────────────────────────────────────────────────────────────────────

export interface KnowledgeWorkspace {
  id: string;
  name: string;
  websiteUrl: string;
}

export interface KnowledgeSources {
  connections(workspaceId: string): Promise<WorkspaceKnowledge["connections"]>;
  store(workspaceId: string): Promise<StoreGrounding>;
  googleOverview(workspaceId: string): Promise<GoogleOverview>;
  metaOverview(workspaceId: string): Promise<MetaOverview>;
  googleCampaign(workspaceId: string, campaignId: string): Promise<GoogleCampaignDetail | null>;
  /** `days` is the question's window (`intel/plan.ts`); omitted → 30. */
  googleStats(workspaceId: string, campaignId: string, days?: 7 | 14 | 30 | 90): Promise<StatsView | null>;
  googleOptimizerRuns(workspaceId: string, campaignId: string): Promise<GoogleRecommendations["optimizerRuns"]>;
  googleReview(workspaceId: string, campaignId: string): Promise<GoogleReview | null>;
  metaCampaign(
    workspaceId: string,
    campaignId: string,
    select: { adSetId: string | null; adId: string | null },
  ): Promise<MetaCampaignDetailSource | null>;
  /** `days` is the question's window; omitted → 30. Meta keeps 7 / 14 / 30. */
  metaStats(workspaceId: string, campaignId: string, days?: 7 | 14 | 30): Promise<MetaStatsView | null>;
  metaRecommendations(workspaceId: string, campaignId: string): Promise<MetaRecommendations>;
  metaReview(workspaceId: string, campaignId: string, websiteUrl: string): Promise<MetaReview | null>;
  /** `productRefs: null` = the workspace sample; an array = exactly those products. */
  shopify(workspaceId: string, select: { productRefs: string[] | null }): Promise<ShopifyKnowledge>;
}

const UNREADABLE = "This could not be read just now. It is not a sign that anything is wrong or missing.";
const GONE = "That campaign is no longer recorded for this business.";

export function knowledgeScope(context: AssistantContext): KnowledgeScope {
  if (!context.campaign) return "workspace";
  // Meta Ads is switched off (lib/ui/features.ts): a campaign is always a Google one.
  return META_ADS_ENABLED && context.platform === "meta" ? "meta_campaign" : "google_campaign";
}

async function read<T>(label: string, load: () => Promise<T | null>, missing = UNREADABLE): Promise<Section<T>> {
  try {
    const data = await load();
    return data === null ? { status: "unavailable", reason: missing } : { status: "ok", data };
  } catch (err) {
    // The name only: an error message can carry a row's contents.
    console.error(`[assistant-knowledge] ${label} failed:`, err instanceof Error ? err.name : "unknown");
    return { status: "unavailable", reason: UNREADABLE };
  }
}

function notInScope<T>(reason: string): Section<T> {
  return { status: "not_in_scope", reason };
}

export async function retrieveKnowledge(
  workspace: KnowledgeWorkspace,
  context: AssistantContext,
  sources: KnowledgeSources,
  now: Date = new Date(),
  /** The window the question asked about. Omitted → each source's default (30 days). */
  options: { windowDays?: 7 | 14 | 30 | 90 } = {},
): Promise<AssistantKnowledge> {
  const ws = workspace.id;
  const scope = knowledgeScope(context);

  const [workspaceSection, store] = await Promise.all([
    read("connections", async () => ({
      id: ws,
      name: workspace.name,
      websiteUrl: workspace.websiteUrl,
      connections: await sources.connections(ws),
    })),
    read("store", () => sources.store(ws)),
  ]);

  let google: AssistantKnowledge["google"];
  let meta: AssistantKnowledge["meta"];
  let shopify: AssistantKnowledge["shopify"];

  if (scope === "workspace") {
    [google, meta, shopify] = await Promise.all([
      read("google overview", () => sources.googleOverview(ws)),
      // Meta Ads is switched off (lib/ui/features.ts): nothing about Meta is read.
      META_ADS_ENABLED
        ? read("meta overview", () => sources.metaOverview(ws))
        : Promise.resolve(notInScope<MetaOverview>("")),
      read("shopify", () => sources.shopify(ws, { productRefs: null })),
    ]);
  } else if (scope === "google_campaign") {
    google = await googleCampaign(ws, context, sources, options.windowDays);
    meta = notInScope(META_ADS_ENABLED ? "This question is about a Google Ads campaign, so Meta data was not read." : "");
    shopify = notInScope("AutoAds AI's Google campaigns do not use Shopify products; they are listed for the business as a whole and for Meta campaigns that use them.");
  } else {
    const loaded = await metaCampaign(ws, workspace.websiteUrl, context, sources, metaWindow(options.windowDays));
    meta = loaded.section;
    google = notInScope("This question is about a Meta campaign, so Google Ads data was not read.");
    shopify = loaded.productRefs
      ? await read("shopify", () => sources.shopify(ws, { productRefs: loaded.productRefs }))
      : { status: "unavailable", reason: UNREADABLE };
  }

  return { scope, retrievedAt: now.toISOString(), workspace: workspaceSection, store, google, meta, shopify };
}

// ── Google ──────────────────────────────────────────────────────────────────

/** Meta saves 7 / 14 / 30-day windows only; a 90-day ask reads the longest it has. */
function metaWindow(days: 7 | 14 | 30 | 90 | undefined): 7 | 14 | 30 | undefined {
  return days === 90 ? 30 : days;
}

async function googleCampaign(
  ws: string,
  context: AssistantContext,
  sources: KnowledgeSources,
  days?: 7 | 14 | 30 | 90,
): Promise<Section<GoogleCampaignKnowledge>> {
  const campaignId = (context.campaign as { id: string }).id;
  const detail = await read("google campaign", () => sources.googleCampaign(ws, campaignId), GONE);
  if (detail.status !== "ok") return detail;

  const [stats, optimizerRuns, review] = await Promise.all([
    read("google stats", () => (days ? sources.googleStats(ws, campaignId, days) : sources.googleStats(ws, campaignId)), GONE),
    read("google optimizer runs", () => sources.googleOptimizerRuns(ws, campaignId)),
    read("google review", () => sources.googleReview(ws, campaignId), GONE),
  ]);

  let statsSection: Section<GoogleStats>;
  let recommendations: Section<GoogleRecommendations>;
  if (stats.status === "ok") {
    const { findings, skipped, ...rest } = stats.data;
    statsSection = { status: "ok", data: rest };
    recommendations =
      optimizerRuns.status === "ok"
        ? { status: "ok", data: { findings, skipped, optimizerRuns: optimizerRuns.data } }
        : optimizerRuns;
  } else {
    statsSection = stats;
    recommendations = stats;
  }

  return {
    status: "ok",
    data: { detail: narrowGoogle(detail.data, context), stats: statsSection, recommendations, review },
  };
}

/** An ad group / ad in the context narrows the keywords, ad groups and ads to it. */
export function narrowGoogle(detail: GoogleCampaignDetail, context: AssistantContext): GoogleCampaignDetail {
  let { adGroups, keywords, ads } = detail;
  if (context.adGroup) {
    const group = context.adGroup;
    adGroups = adGroups.filter((g) => g.id === group.id);
    // A planned keyword names its group; launched ad-group names are unique per build.
    keywords = keywords.filter((k) => k.adGroupName === group.name);
    ads = ads.filter((a) => a.adGroupId === group.id);
  }
  if (context.ad) {
    const adId = context.ad.id;
    ads = ads.filter((a) => a.id === adId);
  }
  return { ...detail, adGroups, keywords, ads };
}

// ── Meta ────────────────────────────────────────────────────────────────────

async function metaCampaign(
  ws: string,
  websiteUrl: string,
  context: AssistantContext,
  sources: KnowledgeSources,
  days?: 7 | 14 | 30,
): Promise<{ section: Section<MetaCampaignKnowledge>; productRefs: string[] | null }> {
  const campaignId = (context.campaign as { id: string }).id;
  const detail = await read(
    "meta campaign",
    () => sources.metaCampaign(ws, campaignId, { adSetId: context.adSet?.id ?? null, adId: context.ad?.id ?? null }),
    GONE,
  );
  if (detail.status !== "ok") return { section: detail, productRefs: null };
  const { productRefs, ...publicDetail } = detail.data;

  const [stats, recommendations, review] = await Promise.all([
    read("meta stats", () => (days ? sources.metaStats(ws, campaignId, days) : sources.metaStats(ws, campaignId)), GONE),
    read("meta recommendations", () => sources.metaRecommendations(ws, campaignId)),
    read("meta review", () => sources.metaReview(ws, campaignId, websiteUrl), GONE),
  ]);

  return {
    section: {
      status: "ok",
      data: {
        detail: publicDetail,
        stats: stats.status === "ok" ? { status: "ok", data: narrowMetaStats(stats.data, publicDetail, context) } : stats,
        recommendations,
        review,
      },
    },
    productRefs,
  };
}

/** An ad set / ad in the context narrows the per-object figures to it (Meta's own ids). */
export function narrowMetaStats(view: MetaStatsView, detail: MetaCampaignDetail, context: AssistantContext): MetaStatsView {
  let { adSets, ads } = view;
  if (context.adSet) {
    const metaId = detail.adSet?.metaAdSetId ?? null;
    adSets = adSets.filter((row) => row.objectId === metaId);
  }
  if (context.ad) {
    const metaId = detail.ad?.metaAdId ?? null;
    ads = ads.filter((row) => row.objectId === metaId);
  }
  return { ...view, adSets, ads };
}
