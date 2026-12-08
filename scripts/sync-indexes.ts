import { bootstrapScript } from "./_bootstrap";

// ─────────────────────────────────────────────────────────────────────────────
// Build the indexes declared on the models. THE ONLY thing in this project that
// creates an index. Ported from ../adpilot-saas/scripts/sync-indexes.ts; the target
// list covers every model this project has (Phase 3).
//
// WHY THIS IS A SCRIPT AND NOT `autoIndex: true`: Mongoose's default builds indexes on
// connect, which is an implicit WRITE against whatever database is configured.
// `lib/db/mongo.ts` sets `autoIndex: false`; index creation is an explicit, reported act
// that prints the database name first and checks the live connection before writing.
//
//   npm run db:sync-indexes
// ─────────────────────────────────────────────────────────────────────────────

const { dbName } = bootstrapScript("sync-indexes");

const { connectMongo } = await import("../lib/db/mongo");
const models = await import("../lib/db/models");

const targets = [
  // `shopDomain` UNIQUE: one Workspace per installed shop. Without it two concurrent
  // first opens could each insert a Workspace for the same store.
  models.Workspace,
  // `workspaceId` and `shopDomain` UNIQUE: one Shopify connection per installation.
  models.ShopifyConnection,
  models.AuditLog,
  // `{ workspaceId, jobType, jobKey }` UNIQUE is the idempotency guarantee for job claims.
  models.JobRun,
  // `{ workspaceId, scope, period }` UNIQUE keeps the cost ledger to one row per period.
  models.WorkspaceUsage,
  // Non-identifying deletion receipts (S5). No workspaceId: they outlive the Workspace.
  models.DeletionReceipt,
  // Phase 3: every remaining model, in the SaaS script's order. The SaaS targets NOT here
  // are the models this app does not have: User, PasswordResetToken, WorkspaceMember,
  // WorkspaceInvite (S6) and OAuthFlowState (rewritten in Phase 6, S7). The reasons each
  // index matters are documented on the models and in ../adpilot-saas/scripts/sync-indexes.ts
  // (e.g. campaigns {workspaceId, pipelineId} UNIQUE makes a double launch a DB refusal;
  // campaign_reports and assistant_action_proposals carry TTL indexes).
  models.GoogleAdsConnection,
  models.MetaAdsConnection,
  models.ShopifyProduct,
  models.StoreProfile,
  models.StoreCrawl,
  models.Pipeline,
  models.Keyword,
  models.AdCopy,
  models.AdGroupCopy,
  models.NegativeKeyword,
  models.PipelineAdGroup,
  models.AdAsset,
  models.Campaign,
  models.CampaignAdGroup,
  models.CampaignAd,
  models.CampaignChangeLog,
  models.CampaignReport,
  models.OptimizerLog,
  models.MetaPipeline,
  models.MetaAdSetPlan,
  models.MetaAdPlan,
  models.MetaAdImage,
  models.MetaCampaign,
  models.MetaAdSet,
  models.MetaAd,
  models.MetaInsight,
  models.MetaInsightSync,
  models.MetaRecommendation,
  models.MetaAnalysis,
  models.MetaActionLock,
  models.CreativeAsset,
  models.GoogleImageAsset,
  models.MetaCreativeVariant,
  models.AssistantConversation,
  models.AssistantMessage,
  models.AssistantActionProposal,
];

console.info(`\nAbout to build indexes on ${targets.length} collections in "${dbName}".`);

const mongoose = await connectMongo();

// Assert what the driver ACTUALLY attached to, immediately before the first write.
const live = mongoose.connection.name;
if (live !== dbName) {
  console.error(`\n[db-guard] STOPPED: driver is attached to "${live}", not "${dbName}". No index was created.\n`);
  await mongoose.disconnect();
  process.exit(1);
}
console.info(`[db-guard] live connection confirmed on "${live}"\n`);

for (const model of targets) {
  await model.syncIndexes();
  const indexes = await model.collection.indexes();
  console.info(
    `  ${model.collection.collectionName.padEnd(26)} ${indexes.length} index(es): ` +
      indexes.map((i) => i.name).join(", "),
  );
}

console.info("\nDone.\n");
await mongoose.disconnect();
