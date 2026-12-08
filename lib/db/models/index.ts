// Barrel. Importing this from outside lib/db/ is a LINT ERROR: the repository layer in
// lib/db/repo/ is the only permitted caller, because it is the only place that takes
// `workspaceId` as a required argument (CLAUDE.md §4, eslint.config.mjs).
//
// Ported from ../adpilot-saas/lib/db/models/index.ts (Phase 3). NOT ported: User,
// PasswordResetToken, WorkspaceMember/WorkspaceInvite (S6: Shopify staff replace users and
// teams). OAuthFlowState returned in Phase 6, rewritten for S7. Added: DeletionReceipt (S5).
// Every model added here that has a `workspaceId` path MUST also be added to the cascade
// (lib/db/cascade.ts); tenant-core.test.ts fails otherwise.

export { Workspace, type WorkspaceAttrs } from "./Workspace";
export {
  GoogleAdsConnection,
  type GoogleAdsConnectionAttrs,
} from "./GoogleAdsConnection";
export {
  MetaAdsConnection,
  type MetaAdsConnectionAttrs,
} from "./MetaAdsConnection";
export {
  ShopifyConnection,
  type ShopifyConnectionAttrs,
} from "./ShopifyConnection";
export { ShopifyProduct, type ShopifyProductAttrs } from "./ShopifyProduct";
export { AuditLog, type AuditLogAttrs } from "./AuditLog";
export { JobRun, type JobRunAttrs } from "./JobRun";
export { DeletionReceipt, type DeletionReceiptAttrs } from "./DeletionReceipt";
export { OAuthFlowState, type OAuthFlowStateAttrs } from "./OAuthFlowState";
export {
  WorkspaceUsage,
  USAGE_PROVIDERS,
  type WorkspaceUsageAttrs,
} from "./WorkspaceUsage";
export { StoreProfile, type StoreProfileAttrs } from "./StoreProfile";
export {
  StoreCrawl,
  type StoreCrawlAttrs,
  type StoreCrawlMeta,
  type CompactCrawlSnapshot,
} from "./StoreCrawl";
export { Pipeline, type PipelineAttrs } from "./Pipeline";
export { Keyword, type KeywordAttrs } from "./Keyword";
export { AdCopy, type AdCopyAttrs } from "./AdCopy";
export { AdGroupCopy, type AdGroupCopyAttrs } from "./AdGroupCopy";
export {
  NegativeKeyword,
  type NegativeKeywordAttrs,
} from "./NegativeKeyword";
export {
  PipelineAdGroup,
  type PipelineAdGroupAttrs,
} from "./PipelineAdGroup";
export { AdAsset, type AdAssetAttrs } from "./AdAsset";
export {
  Campaign,
  type CampaignAttrs,
  CampaignAdGroup,
  type CampaignAdGroupAttrs,
  CampaignAd,
  type CampaignAdAttrs,
} from "./Campaign";
export { CampaignChangeLog, type CampaignChangeLogAttrs } from "./CampaignChangeLog";
export { MetaPipeline, type MetaPipelineAttrs } from "./MetaPipeline";
export { MetaAdSetPlan, type MetaAdSetPlanAttrs } from "./MetaAdSetPlan";
export { MetaAdPlan, type MetaAdPlanAttrs } from "./MetaAdPlan";
export { MetaAdImage, type MetaAdImageAttrs } from "./MetaAdImage";
export {
  MetaInsight,
  MetaInsightSync,
  type MetaInsightAttrs,
  type MetaInsightSyncAttrs,
} from "./MetaInsight";
export {
  MetaRecommendation,
  MetaAnalysis,
  type MetaRecommendationAttrs,
  type MetaAnalysisAttrs,
} from "./MetaRecommendation";
export { MetaActionLock, type MetaActionLockAttrs } from "./MetaActionLock";
export {
  MetaCampaign,
  type MetaCampaignAttrs,
  MetaAdSet,
  type MetaAdSetAttrs,
  MetaAd,
  type MetaAdAttrs,
} from "./MetaCampaign";
export { CampaignReport, type CampaignReportAttrs } from "./CampaignReport";
export { OptimizerLog, type OptimizerLogAttrs } from "./OptimizerLog";
export * from "./enums";
export { credentialEnvelopeSchema } from "./shared-types";
export { CreativeAsset, type CreativeAssetAttrs } from "./CreativeAsset";
export { GoogleImageAsset, type GoogleImageAssetAttrs } from "./GoogleImageAsset";
export {
  MetaCreativeVariant,
  type MetaCreativeVariantAttrs,
} from "./MetaCreativeVariant";
export {
  AssistantConversation,
  AssistantMessage,
  type AssistantConversationAttrs,
  type AssistantMessageAttrs,
} from "./AssistantConversation";
export {
  AssistantActionProposal,
  type AssistantActionProposalAttrs,
} from "./AssistantActionProposal";
