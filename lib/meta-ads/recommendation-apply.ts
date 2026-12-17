import { changeMetaCampaignBudget, META_BUDGET_DRIFT_TOLERANCE, type BudgetResult } from "./budget-controls";
import { microsToMinorUnits, minorUnitExponent, MICROS_PER_UNIT } from "./budget";
import { findMetaCampaign } from "../db/repo/meta-campaigns";
import {
  claimMetaRecommendationForApply,
  findMetaRecommendation,
  settleMetaRecommendationApply,
} from "../db/repo/meta-recommendations";
import type { MetaCampaignAttrs } from "../db/models/MetaCampaign";
import type { MetaRecommendationAttrs } from "../db/models/MetaRecommendation";

// ─────────────────────────────────────────────────────────────────────────────
// APPLY A META RECOMMENDATION — only where a real, implemented action exists.
//
// Today that is ONE kind: a daily-budget change (`budget_change` with a
// `daily_budget` proposal). It runs through Phase 3B's `changeMetaCampaignBudget`
// EXACTLY — the same live read, drift check, ×1.5 cap, action lock, Meta-first
// write and change log. Nothing here re-validates a budget.
//
//   1. the recommendation must be actionable            (else: refused, untouched)
//   2. CLAIM it atomically pending → applying            (a second apply gets null)
//   3. EXPECTED VALUE: the budget it was computed from must still be the budget
//      AutoAds AI has on record (else: failed — it is out of date)
//   4. the real action; ONLY a confirmed success marks it `applied`
//
// Every other type (copy, audience, conversion health) has no Meta mutation
// here and stays ADVISORY: it can be approved or dismissed, never "applied".
// ─────────────────────────────────────────────────────────────────────────────

/** A refusal where NOTHING was attempted and a retry may succeed — the recommendation goes back to pending. */
const TRANSIENT_CODES = new Set(["action_in_progress", "launching", "rate_limited", "rate_limited_locally", "network"]);

export function isActionableRecommendation(rec: Pick<MetaRecommendationAttrs, "type" | "proposedChange">): boolean {
  return rec.type === "budget_change" && rec.proposedChange?.kind === "daily_budget";
}

export interface ApplyPorts {
  now: () => Date;
  findRecommendation: typeof findMetaRecommendation;
  findCampaign: (workspaceId: string, campaignId: string) => Promise<MetaCampaignAttrs | null>;
  claim: typeof claimMetaRecommendationForApply;
  settle: typeof settleMetaRecommendationApply;
  changeBudget: (
    workspaceId: string,
    campaignId: string,
    amount: string,
    userId: string,
    recommendationId: string,
  ) => Promise<BudgetResult>;
}

export function defaultApplyPorts(): ApplyPorts {
  return {
    now: () => new Date(),
    findRecommendation: findMetaRecommendation,
    findCampaign: findMetaCampaign,
    claim: claimMetaRecommendationForApply,
    settle: settleMetaRecommendationApply,
    changeBudget: (ws, id, amount, userId, recommendationId) =>
      changeMetaCampaignBudget(ws, id, amount, userId, undefined, { recommendationId }),
  };
}

export type ApplyResult =
  | { ok: true; status: "applied"; message: string }
  | { ok: false; status: string | null; code: string; message: string; httpStatus: number };

/** Our own proposal (micros) → the amount string the budget path accepts, in whole minor units. */
export function proposalAmount(toMicros: number, currencyCode: string): string {
  const exponent = minorUnitExponent(currencyCode);
  return (microsToMinorUnits(Math.round(toMicros), currencyCode) / 10 ** exponent).toFixed(exponent);
}

function savedBudgetMicros(campaign: MetaCampaignAttrs): number | null {
  try {
    return (campaign.budgetDailyMinorUnits / 10 ** minorUnitExponent(campaign.currencyCode)) * MICROS_PER_UNIT;
  } catch {
    return null;
  }
}

export async function applyMetaRecommendation(
  workspaceId: string,
  campaignId: string,
  recommendationId: string,
  userId: string,
  ports: ApplyPorts = defaultApplyPorts(),
): Promise<ApplyResult> {
  const rec = await ports.findRecommendation(workspaceId, campaignId, recommendationId);
  if (!rec) return { ok: false, status: null, code: "not_found", message: "That recommendation was not found.", httpStatus: 404 };

  if (!isActionableRecommendation(rec)) {
    return {
      ok: false,
      status: rec.status,
      code: "not_actionable",
      message:
        "AutoAds AI has no Meta action for this recommendation yet, so it cannot be applied. You can approve it to " +
        "record that you agree, and make the change yourself in Meta Ads Manager.",
      httpStatus: 400,
    };
  }

  // ── 2. the atomic claim ──────────────────────────────────────────────
  const claimed = await ports.claim(workspaceId, { campaignId, recommendationId, userId, now: ports.now() });
  if (!claimed) {
    return {
      ok: false,
      status: rec.status,
      code: "not_pending",
      message:
        rec.status === "applying"
          ? "This recommendation is already being applied."
          : `This recommendation is already ${rec.status}, so it cannot be applied.`,
      httpStatus: 409,
    };
  }

  const fail = async (outcome: "failed" | "pending", code: string, message: string, httpStatus: number): Promise<ApplyResult> => {
    const settled = await ports.settle(workspaceId, { campaignId, recommendationId, outcome, error: { code, message }, now: ports.now() });
    return { ok: false, status: settled?.status ?? outcome, code, message, httpStatus };
  };

  // ── 3. the expected value: the budget it was computed from ───────────
  const campaign = await ports.findCampaign(workspaceId, campaignId);
  const proposal = claimed.proposedChange!;
  if (!campaign) return fail("failed", "not_found", "That Meta campaign was not found.", 404);
  if (claimed.currencyCode && claimed.currencyCode !== campaign.currencyCode) {
    return fail("failed", "currency_mismatch", "This recommendation was made in a different currency. Refresh for a new analysis.", 409);
  }
  const saved = savedBudgetMicros(campaign);
  if (saved === null || Math.abs(saved - proposal.fromMicros) / Math.max(proposal.fromMicros, 1) > META_BUDGET_DRIFT_TOLERANCE) {
    return fail(
      "failed",
      "recommendation_out_of_date",
      "The daily budget has changed since this recommendation was made, so it no longer applies. Refresh for a " +
        "new analysis. Nothing was changed.",
      409,
    );
  }

  // ── 4. the real action — Phase 3B's path, unchanged ──────────────────
  let amount: string;
  try {
    amount = proposalAmount(proposal.toMicros, campaign.currencyCode);
  } catch {
    return fail("failed", "unsupported_currency", `AutoAds AI cannot convert a budget in ${campaign.currencyCode}. Nothing was changed.`, 409);
  }
  const result = await ports.changeBudget(workspaceId, campaignId, amount, userId, recommendationId);

  if (!result.ok) {
    return fail(TRANSIENT_CODES.has(result.code) ? "pending" : "failed", result.code, result.message, result.httpStatus);
  }

  await ports.settle(workspaceId, {
    campaignId,
    recommendationId,
    outcome: "applied",
    result: {
      changed: result.changed,
      fromMinorUnits: result.fromMinorUnits,
      toMinorUnits: result.toMinorUnits,
      currencyCode: result.currencyCode,
      message: result.message,
    },
    now: ports.now(),
  });
  return { ok: true, status: "applied", message: result.message };
}
