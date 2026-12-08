import { connectMongo } from "./mongo";
import {
  deleteConnectionsForWorkspace,
  revokeGoogleConnectionCredentials,
  revokeMetaConnectionCredentials,
} from "./repo/connections";
import {
  deleteShopifyConnectionForWorkspace,
  destroyShopifyCredentials,
} from "./repo/shopify-connections";
import { deleteShopifyProductsForWorkspace } from "./repo/shopify-products";
import { deleteOAuthFlowsForWorkspace } from "./repo/oauth-flows";
import { findWorkspaceByShopAnyState, removeWorkspaceDocument } from "./repo/workspaces";
import { appendAuditLog, deleteAuditForWorkspace } from "./repo/audit";
import { writeDeletionReceipt } from "./repo/deletion-receipts";
import { deletePipeline } from "./repo/pipelines";
import {
  deleteAllKeywordsForPipeline,
  deleteAdCopyForPipeline,
} from "./repo/campaign-build";
import {
  deleteNegativesForPipeline,
  deleteAdGroupPlanForPipeline,
  deleteAdAssetsForPipeline,
} from "./repo/campaign-structure";
import {
  deleteAdGroupCopyForPipeline,
  deleteAdGroupCopyForWorkspace,
} from "./repo/ad-group-copy";
import { deleteJobRunsForWorkspace } from "./repo/job-runs";
import { deleteUsageForWorkspace } from "./repo/usage";
import { deletePipelinesForWorkspace } from "./repo/pipelines";
import {
  deleteKeywordsForWorkspace,
  deleteAdCopyForWorkspace,
} from "./repo/campaign-build";
import {
  deleteNegativesForWorkspace,
  deleteAdGroupPlanForWorkspace,
  deleteAdAssetsForWorkspace,
} from "./repo/campaign-structure";
import {
  deleteCampaignDataForWorkspace,
  deleteLaunchRecordForPipeline,
  findCampaignForPipeline,
} from "./repo/campaigns";
import { deleteReportsForWorkspace } from "./repo/reports";
import {
  deleteOptimizerRunsForCampaign,
  deleteOptimizerRunsForWorkspace,
} from "./repo/optimizer";
import {
  deleteMetaPipelinesForWorkspace,
  deleteMetaPipeline,
} from "./repo/meta-pipelines";
import {
  deleteMetaAdSetPlansForWorkspace,
  deleteMetaAdSetPlanForPipeline,
} from "./repo/meta-ad-set-plans";
import {
  deleteMetaAdPlansForWorkspace,
  deleteMetaAdPlanForPipeline,
} from "./repo/meta-ad-plans";
import {
  deleteAdImagesForWorkspace,
  deleteAdImagesForPipeline,
} from "./repo/meta-ad-images";
import {
  deleteCreativeDataForWorkspace,
  deleteCreativeDataForPipeline,
  listCreativeAssetStorageKeys,
} from "./repo/creative";
import {
  deleteMetaCampaignDataForWorkspace,
  deleteMetaLaunchRecordForPipeline,
  findMetaCampaignForPipeline, findMetaAdForCampaign,
} from "./repo/meta-campaigns";
import { deleteMetaInsightsForPipeline, deleteMetaInsightsForWorkspace } from "./repo/meta-insights";
import {
  deleteMetaRecommendationsForPipeline,
  deleteMetaRecommendationsForWorkspace,
} from "./repo/meta-recommendations";
import { deleteMetaActionLocksForWorkspace } from "./repo/meta-action-locks";
import { deleteStoreDataForWorkspace } from "./repo/store";
import { deleteAssistantDataForWorkspace } from "./repo/assistant";
import {
  deleteWorkspaceObject,
  deleteWorkspaceObjects,
  isStorageConfigured,
} from "../storage/cloudinary";
import {
  deleteGoogleImagesForPipeline,
  deleteGoogleImagesForWorkspace,
  listGoogleImageStorageKeys,
} from "./repo/google-images";

// ─────────────────────────────────────────────────────────────────────────────
// SHOPIFY APP (Phase 3): ported from ../adpilot-saas/lib/db/cascade.ts. Changes, and only
// these:
//   · There is no team (S6), so the members/invites step is gone.
//   · The Shopify credential is destroyed with destroyShopifyCredentials (S4 envelopes).
//   · THE AUDIT ROWS ARE DELETED TOO (S5, Phase 0 F6). In the SaaS they survived the
//     workspace for 24 months; Shopify's shop/redact requires the shop's data to go, so
//     what survives here is a non-identifying DeletionReceipt instead.
//   · The trigger is Shopify, not a user: `eraseShop` (shop/redact, or the Phase 4
//     25-day backstop) is the entry point. There is no 7-day soft delete (D11 does not
//     apply: uninstall destroys credentials at once, redaction follows within 30 days).
// The per-build paths (deletePipelineCascade, deleteMetaPipelineCascade) and the Meta
// build locks are unchanged.
// ─────────────────────────────────────────────────────────────────────────────
//
// (SaaS header, kept for its reasoning:)
// Workspace deletion. THE ONLY deletion path.
//
// Mongo cascades nothing, and both reference projects learned that the hard way
// — hence their own `lib/db/cascade.ts` and the standing rule that a bare
// `Model.deleteOne()` is a bug.
//
// TWO PHASES, AND THE SPLIT IS THE DESIGN (spec §5.2):
//
//   `destroyWorkspaceCredentials` runs IMMEDIATELY when a user asks to delete.
//   Credentials are the one thing that does not get a recovery window: a
//   recovered Workspace requires a reconnect, which is the correct trade
//   (decision D11). It is also what makes the 7-day window safe to offer at all.
//
//   `deleteWorkspaceCascade` runs after the window and removes the data.
//
// WHAT SURVIVES, and why it is named here rather than implied: the AUDIT LOG.
// It is retained 24 months because it records who authorized and revoked what,
// and it holds no Google- or Meta-authored content — so keeping it retains
// nothing of the merchant's platform data. Everything else goes.
//
// THE COLLECTION REGISTRY IS ONE PLACE ON PURPOSE. Later steps add collections
// (store profile, crawls, keyword pool, pipelines, products, keywords, images,
// ad copy, campaigns, ad groups, ads, audiences, reports, recommendations,
// optimizer logs, decision logs, change logs, feed snapshots, templates). Each
// one is registered below when it is created, so "did we remember to delete
// this" is answered by reading a list rather than by grepping the schema.
// ─────────────────────────────────────────────────────────────────────────────

export interface CredentialDestructionResult {
  googleRevoked: boolean;
  metaRevoked: boolean;
  shopifyRevoked: boolean;
}

/**
 * Destroy every stored credential for a Workspace, right now.
 *
 * Called on a delete request AND on an explicit disconnect. Best-effort
 * provider-side revocation is the caller's job (Step 3, once there is a token
 * to revoke with) and is deliberately not a precondition for local
 * destruction: if the provider call fails, the right outcome is still that we
 * no longer hold the credential.
 */
export async function destroyWorkspaceCredentials(
  workspaceId: string,
  now: Date = new Date(),
): Promise<CredentialDestructionResult> {
  await connectMongo();
  // SHOPIFY IS DESTROYED HERE TOO, and it is the one whose credential has no
  // expiry of its own: Google's refresh token and Meta's long-lived token both
  // age out eventually, while a Shopify offline token lives until the app is
  // uninstalled. A retained one is retained forever.
  const [googleRevoked, metaRevoked, shopifyRevoked] = await Promise.all([
    revokeGoogleConnectionCredentials(workspaceId),
    revokeMetaConnectionCredentials(workspaceId),
    destroyShopifyCredentials(workspaceId, now),
  ]);
  return { googleRevoked, metaRevoked, shopifyRevoked };
}

export interface CascadeResult {
  workspaceId: string;
  /** Documents removed, per collection. Reported, never swallowed. */
  removed: Record<string, number>;
  /** Collections deliberately NOT touched, and why. */
  retained: Record<string, string>;
}

/**
 * Remove every workspace-owned document, then the Workspace itself.
 *
 * Order matters: children before the parent, so a failure part-way leaves the
 * Workspace row present and the deletion retryable rather than leaving orphans
 * with no owner to find them by.
 */
export async function deleteWorkspaceCascade(workspaceId: string): Promise<CascadeResult> {
  await connectMongo();

  const removed: Record<string, number> = {};
  // Nothing is retained in MongoDB (S5): the audit rows go too, below.
  const retained: Record<string, string> = {};

  // Credentials first, and again — this is idempotent, and a hard delete must
  // never be the first time a credential is destroyed.
  await destroyWorkspaceCredentials(workspaceId);

  const connections = await deleteConnectionsForWorkspace(workspaceId);
  removed.google_ads_connections = connections.google;
  removed.meta_ads_connections = connections.meta;
  // In-flight Google/Meta consents (S7, Phase 6). Normally gone by TTL within 10 minutes.
  removed.oauth_flow_states = await deleteOAuthFlowsForWorkspace(workspaceId);
  removed.shopify_products = await deleteShopifyProductsForWorkspace(workspaceId);
  removed.shopify_connections = await deleteShopifyConnectionForWorkspace(workspaceId);

  // ── Step 4: the queue's own workspace-scoped collections ────────────────
  // `job_runs` holds this Workspace's claim/idempotency rows and `workspace_usage`
  // its cost and operation counters. Neither holds platform data, and both are
  // removed here rather than left to their age sweeps — a deleted Workspace's
  // rows would otherwise sit for 30 days and 13 months respectively, which is
  // longer than the Workspace itself existed.
  //
  // WAITING AND DELAYED REDIS JOBS are drained by the hard-delete handler
  // (spec §5.2 step 5), not here: this function has no Redis connection and
  // must stay callable from a plain script. An ACTIVE job is stopped by the job
  // guard refusing a job whose Workspace is gone — the two mechanisms cover the
  // two states and neither pretends to cover the other.
  removed.job_runs = await deleteJobRunsForWorkspace(workspaceId);
  removed.workspace_usage = await deleteUsageForWorkspace(workspaceId);


  // ── Step 5: the Google Ads campaign path ────────────────────────────────
  //
  // ORDER: children before parents, so a failure part-way leaves the parent
  // present and the deletion retryable rather than orphaning rows with no owner
  // to find them by.
  //
  // `campaign_change_logs` GOES WITH THE REST, and that is a decision worth
  // stating because it is retained 24 months (§3.5.4) like the audit log. The
  // difference is what it holds: the change log records what we did to a
  // MERCHANT'S GOOGLE ADS ACCOUNT — campaign ids, budgets, keyword counts —
  // which is Google-adjacent tenant data. The audit log records WHO AUTHORIZED
  // WHAT and holds no platform-authored content, which is exactly why §5.2
  // step 6 retains that one and nothing else. So the change log is deleted with
  // the Workspace; its 24-month window bounds a LIVE workspace's history.
  const campaignData = await deleteCampaignDataForWorkspace(workspaceId);
  removed.campaign_ads = campaignData.ads;
  removed.campaign_ad_groups = campaignData.adGroups;
  removed.campaigns = campaignData.campaigns;
  removed.campaign_change_logs = campaignData.changeLog;
  removed.campaign_reports = await deleteReportsForWorkspace(workspaceId);
  // The optimizer's own run history goes with the reports it was computed from.
  // It holds no Google-authored value — only this app's conclusions about this
  // Workspace's own figures — so nothing here is retained the way the 24-month
  // change log is.
  removed.optimizer_logs = await deleteOptimizerRunsForWorkspace(workspaceId);
  removed.keywords = await deleteKeywordsForWorkspace(workspaceId);
  removed.ad_copy = await deleteAdCopyForWorkspace(workspaceId);
  // The three PLAN collections — what this Workspace intended to create but had
  // not yet — go with the keywords they describe. They hold no Google-authored
  // value and no platform id, so nothing here is retained for the reason the
  // change log is: they are purely this tenant's own draft, and a draft outliving
  // its Workspace is a leak with no purpose.
  removed.negative_keywords = await deleteNegativesForWorkspace(workspaceId);
  // Before the ad groups themselves: a copy row addresses a group, so the row
  // that can find it goes last.
  removed.ad_group_copy = await deleteAdGroupCopyForWorkspace(workspaceId);
  removed.pipeline_ad_groups = await deleteAdGroupPlanForWorkspace(workspaceId);
  removed.ad_assets = await deleteAdAssetsForWorkspace(workspaceId);
  removed.pipelines = await deletePipelinesForWorkspace(workspaceId);

  // ── Step 6c: the Meta campaign path ─────────────────────────────────────
  //
  // Children before parents, same as the Google side. `campaign_change_logs`
  // is NOT deleted again here — it is one shared collection covering both
  // platforms and the Google block above already removed every row for this
  // workspace, Meta rows included.
  // ── Step 6d: AI creative ────────────────────────────────────────────────
  //
  // BEFORE the Meta pipelines they hang off, children first, same as
  // everywhere else. The generated IMAGE BYTES are not deleted here — they
  // live under this Workspace's S3 prefix and the storage step below removes
  // the whole prefix by workspace id (D39), so a second by-key deletion would
  // be a second code path to the same objects and the weaker one would decide.
  removed.google_image_assets = await deleteGoogleImagesForWorkspace(workspaceId);
  const creativeData = await deleteCreativeDataForWorkspace(workspaceId);
  removed.creative_assets = creativeData.assets;
  removed.meta_creative_variants = creativeData.variants;

  // Meta Stats: saved insights and sync rows, before the campaigns they describe.
  const metaInsights = await deleteMetaInsightsForWorkspace(workspaceId);
  removed.meta_insights = metaInsights.insights;
  removed.meta_insight_syncs = metaInsights.syncs;
  const metaRecs = await deleteMetaRecommendationsForWorkspace(workspaceId);
  removed.meta_recommendations = metaRecs.recommendations;
  removed.meta_analyses = metaRecs.analyses;
  removed.meta_action_locks = await deleteMetaActionLocksForWorkspace(workspaceId);

  const metaCampaignData = await deleteMetaCampaignDataForWorkspace(workspaceId);
  removed.meta_ads = metaCampaignData.ads;
  removed.meta_ad_sets = metaCampaignData.adSets;
  removed.meta_campaigns = metaCampaignData.campaigns;
  // ── Step 6e: the ad set a merchant CONFIGURED ───────────────────────────
  //
  // Distinct from `meta_ad_sets`, which is what Meta confirmed. Removed before
  // the pipelines it hangs off, children first, same as everywhere else.
  removed.meta_ad_set_plans = await deleteMetaAdSetPlansForWorkspace(workspaceId);
  // ── Step 6g: the ad a merchant WROTE, and the creative with it ──────────
  //
  // The logical ad images go FIRST: each one points at `creative_assets` rows,
  // and those are removed with the creative data below — so the pointers are
  // dropped before the things they point at, children before parents as
  // everywhere else here.
  removed.meta_ad_images = await deleteAdImagesForWorkspace(workspaceId);
  removed.meta_ad_plans = await deleteMetaAdPlansForWorkspace(workspaceId);
  removed.meta_pipelines = await deleteMetaPipelinesForWorkspace(workspaceId);

  // ── AI Assistant (Phase 1) ──────────────────────────────────────────────
  //
  // Proposals and messages before the conversations they belong to (Phase 4's
  // guided-action proposals included — what was actually changed on Meta stays
  // in `meta_change_logs` and the audit log). Nothing retained: a
  // conversation is this business's own words about this business, and holds
  // no platform-authored value that the audit-log reasoning would apply to.
  const assistantData = await deleteAssistantDataForWorkspace(workspaceId);
  removed.assistant_action_proposals = assistantData.proposals;
  removed.assistant_messages = assistantData.messages;
  removed.assistant_conversations = assistantData.conversations;

  // ── Step 5 (store knowledge) ────────────────────────────────────────────
  //
  // Children before parents: the crawls reference the profile. Both go — a
  // business's store knowledge describes THAT business's website, and there is
  // no other Workspace it could belong to.
  //
  // NOTHING HERE IS RETAINED. Unlike `audit_logs`, a crawl snapshot holds a
  // merchant's own page text, product names and brand identity; it is the
  // description of the business being deleted, not the record of who authorized
  // what. It is also the ONE place in this cascade holding third-party-fetched
  // content, which makes keeping it the harder position to defend, not the
  // easier one.
  const storeData = await deleteStoreDataForWorkspace(workspaceId);
  removed.store_crawls = storeData.crawls;
  removed.store_profiles = storeData.profiles;

  // ── THE WORKSPACE'S OBJECT STORAGE (spec §5.2 step 4) ───────────────────
  //
  // `adpilot-shopify/workspaces/{workspaceId}/` and everything under it. Scoped by
  // construction: `deleteWorkspaceObjects` takes a WORKSPACE ID and builds the
  // prefix itself, so there is no argument this call could carry that would
  // reach another tenant. See lib/storage/cloudinary.ts for why no
  // `deleteByPrefix` exists.
  //
  // A FAILURE HERE DOES NOT ABORT THE CASCADE, and that is deliberate. The
  // documents are the sensitive half and are already gone by this point; an S3
  // outage must not leave a Workspace's Mongo rows behind as well, because the
  // retry would then be a second full cascade. What it must not do is claim
  // success — so the counts are reported, and `storageSkipped` says when
  // storage was never reachable at all rather than being empty.
  if (isStorageConfigured()) {
    try {
      const objects = await deleteWorkspaceObjects(workspaceId);
      removed.s3_objects = objects.deleted;
      if (objects.failed.length > 0) {
        retained.s3_objects_failed =
          `${objects.failed.length} object(s) could not be deleted and remain under ` +
          "this workspace's prefix. Re-running the cascade is safe and will retry them.";
      }
    } catch (err) {
      // The error is not propagated and not logged with its body: a storage error
      // can name a key, and the key names a merchant's workspace.
      retained.s3_objects_failed =
        "Object storage could not be reached, so this workspace's files were not " +
        "removed. Re-running the cascade is safe and will retry them.";
      console.error(
        `[cascade] storage deletion failed for workspace ${workspaceId}:`,
        err instanceof Error ? err.name : "unknown",
      );
    }
  } else {
    retained.s3_objects_skipped =
      "Object storage is not configured in this environment, so no storage request was made.";
  }

  // ── REGISTER LATER STEPS' COLLECTIONS HERE ──────────────────────────────
  // Still to come: store_facts, products, images,
  //         ad_copy_variants, campaign_audiences, campaign_recommendations,
  //         optimizer_logs, optimizer_decision_logs, pipeline_templates
  // Each addition needs a line here AND a line in the changelog entry that adds
  // it, so an un-cascaded collection is visible in review.
  // ────────────────────────────────────────────────────────────────────────

  // S5: the workspace's audit rows, last before the workspace itself.
  removed.audit_logs = await deleteAuditForWorkspace(workspaceId);

  removed.workspaces = await removeWorkspaceDocument(workspaceId);

  return { workspaceId, removed, retained };
}

// ─────────────────────────────────────────────────────────────────────────────
// SHOP ERASURE (S5): the entry point for shop/redact and the Phase 4 backstop.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Every collection deleteWorkspaceCascade empties. tenant-core.test.ts compares it with
 * every registered model that has a `workspaceId` path and fails on a gap.
 */
export const CASCADE_COLLECTIONS = [
  "google_ads_connections", "meta_ads_connections", "oauth_flow_states", "shopify_products", "shopify_connections",
  "job_runs", "workspace_usage",
  "campaign_ads", "campaign_ad_groups", "campaigns", "campaign_change_logs", "campaign_reports",
  "optimizer_logs", "keywords", "ad_copy", "negative_keywords", "ad_group_copy",
  "pipeline_ad_groups", "ad_assets", "pipelines",
  "google_image_assets", "creative_assets", "meta_creative_variants",
  "meta_insights", "meta_insight_syncs", "meta_recommendations", "meta_analyses", "meta_action_locks",
  "meta_ads", "meta_ad_sets", "meta_campaigns", "meta_ad_set_plans", "meta_ad_images", "meta_ad_plans",
  "meta_pipelines",
  "assistant_action_proposals", "assistant_messages", "assistant_conversations",
  "store_crawls", "store_profiles",
  "audit_logs", "workspaces",
] as const;

/**
 * Stores a workspace can own data in that this cascade does NOT reach yet, written into
 * the receipt so the gap is visible. Redis: queued jobs are drained and refused by the
 * worker's job guard (Phase 4); rate-limit counters expire with their window.
 */
/**
 * Steps an erasure could not do itself. Since Phase 4 the `shop.redact` job drains the
 * shop's queued jobs first (`queuesDrained`), so this is listed only for the inline
 * fallback (no queue configured / Redis down), where the worker guard still refuses
 * every queued job of an uninstalled or erased shop.
 */
export const PENDING_CASCADE_STEPS: readonly string[] = ["redis_queued_jobs (refused by the worker guard)"];

export type RedactOutcome =
  | { kind: "erased"; counts: Record<string, number>; retained: Record<string, string> }
  | { kind: "nothing_to_erase" }
  | { kind: "skipped_reinstalled" };

export async function eraseShop(
  shopDomain: string,
  trigger: "shop_redact" | "backstop",
  now = new Date(),
  /** Phase 4: the `shop.redact` job drains this shop's queued jobs before erasing. */
  options: { queuesDrained?: boolean } = {},
): Promise<RedactOutcome> {
  await connectMongo();
  const workspace = await findWorkspaceByShopAnyState(shopDomain);
  if (!workspace) return { kind: "nothing_to_erase" };

  // A shop that reinstalled is a LIVE installation again: refuse and record.
  if (!workspace.uninstalledAt) {
    await appendAuditLog({
      workspaceId: workspace._id,
      userId: null,
      action: "compliance.shop_redact_skipped",
      outcome: "refused",
      platform: "shopify",
      detail: { trigger, reason: "reinstalled" },
    });
    return { kind: "skipped_reinstalled" };
  }

  await destroyWorkspaceCredentials(workspace._id, now);
  const result = await deleteWorkspaceCascade(workspace._id);
  const pending = [...(options.queuesDrained ? [] : PENDING_CASCADE_STEPS), ...Object.keys(result.retained)];
  await writeDeletionReceipt({ shopDomain, trigger, counts: result.removed, pendingSteps: pending, now });
  return { kind: "erased", counts: result.removed, retained: result.retained };
}


// ─────────────────────────────────────────────────────────────────────────────
// DELETING ONE BUILD.
//
// The second deletion path, and it is registered here beside the workspace one
// for the same reason that one exists: Mongo cascades nothing, so "did we
// remember to delete this" has to be answerable by reading a list rather than
// by grepping the schema. `deletePipeline` on its own removes the Pipeline ROW
// and nothing else — every keyword, headline, planned ad group, negative and
// asset would stay behind, owned by an id that no longer resolves.
//
// A LAUNCHED BUILD IS NOT DELETABLE HERE, and that refusal is the point.
// Once a build has launched there is a real campaign on the merchant's Google
// Ads account. Removing the local record would not stop it — it would only
// remove the thing that knows about it, leaving a campaign spending money with
// nothing in this app pointing at it. The reference handles that case by
// PAUSING the live campaign first and only then deleting, and until this app
// does the same the honest answer is to refuse and say why.
// ─────────────────────────────────────────────────────────────────────────────

export interface PipelineDeletionResult {
  removed: Record<string, number>;
}

export class PipelineLaunchedError extends Error {
  constructor() {
    super(
      "This campaign has already been created on Google Ads, so deleting the build here " +
        "would leave it running with nothing pointing at it. Pause or remove it in Google " +
        "Ads first.",
    );
    this.name = "PipelineLaunchedError";
  }
}

/**
 * Remove one build and everything it owns.
 *
 * Children before the parent, so a failure part-way leaves the Pipeline row
 * present and the deletion retryable rather than orphaning rows with no owner
 * to find them by — the same ordering `deleteWorkspaceCascade` uses.
 *
 * Workspace-scoped throughout: every call below takes `workspaceId` first, so a
 * pipeline id belonging to another tenant deletes nothing rather than being
 * caught by a comparison somebody could later forget to make.
 */
export async function deletePipelineCascade(
  workspaceId: string,
  pipelineId: string,
): Promise<PipelineDeletionResult> {
  await connectMongo();

  const removed: Record<string, number> = {};
  removed.keywords = await deleteAllKeywordsForPipeline(workspaceId, pipelineId);
  removed.ad_copy = await deleteAdCopyForPipeline(workspaceId, pipelineId);
  removed.negative_keywords = await deleteNegativesForPipeline(workspaceId, pipelineId);
  removed.ad_group_copy = await deleteAdGroupCopyForPipeline(workspaceId, pipelineId);
  removed.pipeline_ad_groups = await deleteAdGroupPlanForPipeline(workspaceId, pipelineId);
  removed.ad_assets = await deleteAdAssetsForPipeline(workspaceId, pipelineId);

  // Local store visits: the draft's Performance Max images. Storage keys are
  // read BEFORE the rows that address them; a storage failure does not stop
  // the cascade (the workspace cascade removes the folder anyway).
  const googleImageKeys = await listGoogleImageStorageKeys(workspaceId, pipelineId);
  removed.google_image_assets = await deleteGoogleImagesForPipeline(workspaceId, pipelineId);
  let googleImageObjects = 0;
  if (googleImageKeys.length > 0 && isStorageConfigured()) {
    for (const key of googleImageKeys) {
      try {
        await deleteWorkspaceObject(key);
        googleImageObjects += 1;
      } catch {
        // Not logged with its body: the key names a merchant's workspace.
      }
    }
  }
  removed.google_image_objects = googleImageObjects;

  // THE LAUNCH RECORD TOO, and it is not optional. This cascade was written for
  // builds that had never launched, which have none — but a build whose
  // campaign Google has confirmed REMOVED can now be deleted, and leaving its
  // `Campaign` row behind would orphan it: still listed under Needs attention,
  // still offering a relaunch, and linking to a pipeline that no longer exists.
  // It reports zero for every build that never launched, so nothing changes for
  // the case this cascade was built for.
  //
  // The 24-month change log is deliberately left alone — see the repository.
  // The optimizer's runs are addressed by CAMPAIGN id, so they are resolved
  // BEFORE the launch record that carries it is removed — afterwards there is
  // nothing left to look them up by, and they would be orphaned rows nothing
  // could ever find or delete.
  const launched = await findCampaignForPipeline(workspaceId, pipelineId);
  removed.optimizer_logs = launched
    ? await deleteOptimizerRunsForCampaign(workspaceId, launched._id)
    : 0;

  const launchRecord = await deleteLaunchRecordForPipeline(workspaceId, pipelineId);
  removed.campaigns = launchRecord.campaigns;
  removed.campaign_ad_groups = launchRecord.adGroups;
  removed.campaign_ads = launchRecord.ads;

  removed.pipelines = await deletePipeline(workspaceId, pipelineId);

  return { removed };
}

// ─────────────────────────────────────────────────────────────────────────────
// DELETING ONE META BUILD.
//
// The third deletion path, registered here beside the other two for the reason
// that list exists at all: Mongo cascades nothing, so an un-cascaded collection
// has to be visible by reading one file. `deleteMetaPipeline` on its own removes
// the MetaPipeline ROW — every generated copy variant, every generated image row
// and every launched-object checkpoint would stay behind owned by an id that no
// longer resolves.
//
// A LAUNCHED BUILD IS NOT DELETABLE HERE, the same refusal and the same reason
// as the Google side: there is a real campaign on the merchant's Meta account,
// and removing the local record would leave it with nothing pointing at it.
// D53 defers the pause route for BOTH platforms, so this app cannot stop it
// first, and refusing is the honest answer until that lands.
//
// Meta has no `removed` unlock. The Google path opens both verbs once Google
// has CONFIRMED the campaign is gone (`Campaign.localStatus === "removed"`,
// written only by a completed read). There is no Meta reconcile route, so no
// Meta campaign in this project has ever been confirmed removed, and inventing
// the unlock without the read that justifies it would be the guess that gate
// exists to prevent. When a Meta reconcile arrives, this is where it plugs in.
//
// THE GENERATED IMAGES GO TOO, and unlike the workspace cascade they go BY KEY.
// `deleteWorkspaceObjects` removes a whole workspace prefix, which is wrong
// here — one build's deletion must not take another build's creative with it.
// So the keys are resolved from the rows FIRST (afterwards there is nothing
// left to look them up by) and deleted individually. A storage failure does not
// abort the cascade: the rows are the addressable half and they are already
// gone, and a storage outage must not leave the Mongo rows behind too. It is
// reported rather than swallowed.
// ─────────────────────────────────────────────────────────────────────────────

export interface MetaPipelineDeletionResult {
  removed: Record<string, number>;
  retained: Record<string, string>;
}

export class MetaPipelineLaunchedError extends Error {
  constructor() {
    super(
      "This campaign has already been created on Meta, so deleting the build here would " +
        "leave it running with nothing pointing at it. Remove it in Meta Ads Manager " +
        "first.",
    );
    this.name = "MetaPipelineLaunchedError";
  }
}

export async function deleteMetaPipelineCascade(
  workspaceId: string,
  metaPipelineId: string,
): Promise<MetaPipelineDeletionResult> {
  await connectMongo();

  const removed: Record<string, number> = {};
  const retained: Record<string, string> = {};

  // The S3 keys BEFORE the rows that address them (see the header).
  const storageKeys = await listCreativeAssetStorageKeys(workspaceId, metaPipelineId);

  const creative = await deleteCreativeDataForPipeline(workspaceId, metaPipelineId);
  removed.creative_assets = creative.assets;
  removed.meta_creative_variants = creative.variants;

  // Meta Stats: the build's saved insights, before the campaign they describe.
  const insights = await deleteMetaInsightsForPipeline(workspaceId, metaPipelineId);
  removed.meta_insights = insights.insights;
  removed.meta_insight_syncs = insights.syncs;
  const recs = await deleteMetaRecommendationsForPipeline(workspaceId, metaPipelineId);
  removed.meta_recommendations = recs.recommendations;
  removed.meta_analyses = recs.analyses;

  const launchRecord = await deleteMetaLaunchRecordForPipeline(workspaceId, metaPipelineId);
  removed.meta_campaigns = launchRecord.campaigns;
  removed.meta_ad_sets = launchRecord.adSets;
  removed.meta_ads = launchRecord.ads;

  // Step 6e. The configured ad set is this build's, so it goes with it.
  removed.meta_ad_set_plans = await deleteMetaAdSetPlanForPipeline(
    workspaceId,
    metaPipelineId,
  );

  // The logical ad images, before the assets they point at are collected.
  removed.meta_ad_images = await deleteAdImagesForPipeline(workspaceId, metaPipelineId);

  // Step 6g. The ad, and the creative text it holds.
  removed.meta_ad_plans = await deleteMetaAdPlanForPipeline(workspaceId, metaPipelineId);

  removed.meta_pipelines = await deleteMetaPipeline(workspaceId, metaPipelineId);

  if (storageKeys.length === 0) {
    removed.s3_objects = 0;
  } else if (!isStorageConfigured()) {
    removed.s3_objects = 0;
    retained.s3_objects_skipped =
      "Object storage is not configured in this environment, so no storage request was made.";
  } else {
    let deleted = 0;
    let failed = 0;
    for (const key of storageKeys) {
      try {
        await deleteWorkspaceObject(key);
        deleted += 1;
      } catch {
        // The error is not logged with its body: an S3 error carries the bucket
        // and the key, and the key names a merchant's workspace.
        failed += 1;
      }
    }
    removed.s3_objects = deleted;
    if (failed > 0) {
      retained.s3_objects_failed =
        `${failed} generated image(s) could not be deleted and remain in storage. They ` +
        "are removed when this business is deleted.";
    }
  }

  return { removed, retained };
}

/**
 * Has this build been created on Meta?
 *
 * Stored state only — no Graph call. A campaign row is the record of a
 * confirmed create (D45's checkpoint), so its presence is the strongest local
 * evidence there is. A pipeline whose stage claims a launch with no row is a
 * launch in flight, or one whose checkpoint never landed: treated as LIVE,
 * because the expensive direction to be wrong in is the other one.
 */
/**
 * HOW FAR A META BUILD IS LOCKED, for editing.
 *
 *   `locked`  fully launched (the ad exists), or a launch is in flight — nothing
 *             may change under it.
 *   `partial` a failed launch created the CAMPAIGN but not the ad. The campaign's
 *             own settings (name, objective) are on Meta and stay locked; the ad
 *             set and the ad are NOT created yet, so they — and the budget, which
 *             lives on the ad set — must stay editable, or a launch refused for a
 *             too-low budget could never be fixed and retried.
 *   `none`    nothing has been sent.
 *
 * DELETE still uses `isMetaBuildLive`: any object on Meta means this record is
 * the only thing that addresses it, so it is never deleted from here.
 */
export type MetaBuildLock = "none" | "partial" | "locked";

export async function metaBuildLock(
  workspaceId: string,
  metaPipelineId: string,
  stage: string,
): Promise<MetaBuildLock> {
  if (stage === "launch_pending" || stage === "launched") return "locked";
  const campaign = await findMetaCampaignForPipeline(workspaceId, metaPipelineId);
  if (!campaign) return "none";
  const ad = await findMetaAdForCampaign(workspaceId, campaign._id);
  return ad ? "locked" : "partial";
}

/** True only when campaign, ad set and ad are all recorded — the one "launched" claim. */
export async function isMetaFullyLaunched(
  workspaceId: string,
  metaPipelineId: string,
): Promise<boolean> {
  const campaign = await findMetaCampaignForPipeline(workspaceId, metaPipelineId);
  if (!campaign) return false;
  return Boolean(await findMetaAdForCampaign(workspaceId, campaign._id));
}

export async function isMetaBuildLive(
  workspaceId: string,
  metaPipelineId: string,
  stage: string,
): Promise<boolean> {
  const campaign = await findMetaCampaignForPipeline(workspaceId, metaPipelineId);
  if (campaign) return true;
  return stage === "launched" || stage === "launch_pending";
}
