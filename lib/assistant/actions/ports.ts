import { controlMetaCampaign } from "../../meta-ads/campaign-controls";
import { changeMetaCampaignBudget, describeMinorUnits, parseBudgetAmount } from "../../meta-ads/budget-controls";
import { applyMetaRecommendation, isActionableRecommendation } from "../../meta-ads/recommendation-apply";
import { microsToMinorUnits } from "../../meta-ads/budget";
import { findMetaAdSetForCampaign, findMetaCampaign } from "../../db/repo/meta-campaigns";
import { findMetaRecommendation, listMetaRecommendations } from "../../db/repo/meta-recommendations";
import { appendAssistantMessages } from "../../db/repo/assistant";
import {
  claimAssistantActionProposal,
  closeAssistantActionProposal,
  createAssistantActionProposal,
  findAssistantActionProposal,
  recoverStuckAssistantActionProposals,
  settleAssistantActionProposal,
} from "../../db/repo/assistant-actions";
import { appendAuditLog } from "../../db/repo/audit";
import type { ActionPorts } from "./flow";

// ─────────────────────────────────────────────────────────────────────────────
// THE PRODUCTION GUIDED-ACTION PORTS — the ONE assistant module that reaches
// the existing deterministic Meta actions (a static test pins that).
//
// Each execute port IS the existing service, called exactly as its own route
// calls it: `controlMetaCampaign` (live status read, account match, shared
// lock, Meta first), `changeMetaCampaignBudget` (live currency and budget,
// drift, ×1.5 cap, Meta first) and `applyMetaRecommendation` (atomic claim,
// expected value, then the budget path). Nothing is re-implemented here, and
// there is no Google port: Google Ads has no manual action to delegate to.
// ─────────────────────────────────────────────────────────────────────────────

export const productionActionPorts: ActionPorts = {
  findCampaign: findMetaCampaign,
  findAdSet: findMetaAdSetForCampaign,
  listRecommendations: (workspaceId, campaignId) => listMetaRecommendations(workspaceId, campaignId, 100),
  findRecommendation: findMetaRecommendation,
  isActionableRecommendation,
  parseBudget: parseBudgetAmount,
  describeMinorUnits,
  describeMicros: (micros, currencyCode) => describeMinorUnits(microsToMinorUnits(Math.round(micros), currencyCode), currencyCode),

  createProposal: createAssistantActionProposal,
  findProposal: findAssistantActionProposal,
  claimProposal: claimAssistantActionProposal,
  closeProposal: closeAssistantActionProposal,
  recoverStuck: recoverStuckAssistantActionProposals,
  settleProposal: settleAssistantActionProposal,
  appendMessages: appendAssistantMessages,

  pause: (workspaceId, campaignId, userId) => controlMetaCampaign(workspaceId, campaignId, "pause", userId),
  resume: (workspaceId, campaignId, userId) => controlMetaCampaign(workspaceId, campaignId, "resume", userId),
  changeBudget: (workspaceId, campaignId, amount, userId) => changeMetaCampaignBudget(workspaceId, campaignId, amount, userId),
  applyRecommendation: applyMetaRecommendation,
  audit: appendAuditLog,

  newId: () => crypto.randomUUID(),
};
