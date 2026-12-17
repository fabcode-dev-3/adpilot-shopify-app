import { parseMoneyToMicros } from "./insights";
import { checkDailyBudget, minorUnitExponent, MICROS_PER_UNIT } from "./budget";
import {
  readAdAccount,
  readMetaAdSetBudget,
  setMetaAdSetDailyBudget,
  type MetaAdAccount,
  type MetaAdSetBudget,
  type MetaApiResult,
} from "./api";
import { findMetaConnection } from "../db/repo/connections";
import {
  findMetaAdSetForCampaign,
  findMetaCampaign,
  recordConfirmedMetaBudget,
  recordMetaChange,
} from "../db/repo/meta-campaigns";
import { findMetaPipeline } from "../db/repo/meta-pipelines";
import { acquireMetaActionLock, releaseMetaActionLock } from "../db/repo/meta-action-locks";
import type { MetaCampaignAttrs } from "../db/models/MetaCampaign";

// ─────────────────────────────────────────────────────────────────────────────
// A MANUAL DAILY-BUDGET CHANGE FOR ONE LAUNCHED META CAMPAIGN.
//
// The budget lives on the AD SET (campaigns are created with no budget and
// `is_adset_budget_sharing_enabled: false`), so this changes the ad set's
// `daily_budget`. Order, and every step can refuse before any write:
//
//   1. parse + validate the amount; convert with the currency's own exponent (D48)
//   2. the per-campaign action lock (shared with pause/resume)
//   3. the ad account's LIVE currency must be the one the campaign was built in
//   4. the ad set's LIVE budget, account and campaign — read now, never assumed
//   5. DRIFT: the live budget must match AutoAds AI's record (someone may have
//      changed it in Ads Manager); refuse rather than overwrite unseen
//   6. CAP: at most ×1.5 or ÷1.5 of the live budget in one change
//   7. Meta write → ONLY on success: local budget + confirmed time + change log
//
// A failed Meta write changes nothing locally. Never automatic — a press.
// ─────────────────────────────────────────────────────────────────────────────

/** Saved vs live may differ by rounding; anything beyond this is a real change made elsewhere. */
export const META_BUDGET_DRIFT_TOLERANCE = 0.02;
/** The largest single change, either direction. */
export const META_MAX_BUDGET_STEP_RATIO = 1.5;

export interface BudgetPorts {
  now: () => Date;
  findCampaign: (workspaceId: string, campaignId: string) => Promise<MetaCampaignAttrs | null>;
  findConnection: typeof findMetaConnection;
  findPipeline: typeof findMetaPipeline;
  findAdSet: typeof findMetaAdSetForCampaign;
  readAccount: (workspaceId: string, adAccountId: string) => Promise<MetaApiResult<MetaAdAccount>>;
  readBudget: (workspaceId: string, metaAdSetId: string) => Promise<MetaApiResult<MetaAdSetBudget>>;
  setBudget: typeof setMetaAdSetDailyBudget;
  recordBudget: typeof recordConfirmedMetaBudget;
  recordChange: typeof recordMetaChange;
  acquireLock: typeof acquireMetaActionLock;
  releaseLock: typeof releaseMetaActionLock;
}

export function defaultBudgetPorts(): BudgetPorts {
  return {
    now: () => new Date(),
    findCampaign: findMetaCampaign,
    findConnection: findMetaConnection,
    findPipeline: findMetaPipeline,
    findAdSet: findMetaAdSetForCampaign,
    readAccount: readAdAccount,
    readBudget: readMetaAdSetBudget,
    setBudget: setMetaAdSetDailyBudget,
    recordBudget: recordConfirmedMetaBudget,
    recordChange: recordMetaChange,
    acquireLock: acquireMetaActionLock,
    releaseLock: releaseMetaActionLock,
  };
}

export type BudgetResult =
  | { ok: true; changed: boolean; fromMinorUnits: number; toMinorUnits: number; currencyCode: string; message: string }
  | { ok: false; code: string; message: string; httpStatus: number };

function refuse(code: string, message: string, httpStatus = 409): BudgetResult {
  return { ok: false, code, message, httpStatus };
}

function normalizeId(id: unknown): string | null {
  return typeof id === "string" && /^(act_)?\d{1,30}$/.test(id) ? id.replace(/^act_/, "") : null;
}

/** Minor units → a plain amount for a message, by the currency's own exponent. */
export function describeMinorUnits(minorUnits: number, currencyCode: string): string {
  const exponent = minorUnitExponent(currencyCode);
  return `${(minorUnits / 10 ** exponent).toFixed(exponent)} ${currencyCode}`;
}

/**
 * The requested amount → minor units, or a reason. Refuses — never rounds — an
 * amount finer than the currency allows (e.g. 10.5 JPY), a non-positive one,
 * or one below the sanity floor.
 */
export function parseBudgetAmount(
  amount: unknown,
  currencyCode: string,
): { ok: true; minorUnits: number } | { ok: false; reason: string } {
  const micros = parseMoneyToMicros(typeof amount === "number" ? String(amount) : amount);
  if (micros === null || micros <= 0) return { ok: false, reason: "Enter a daily budget greater than zero." };
  let exponent: number;
  try {
    exponent = minorUnitExponent(currencyCode);
  } catch {
    return { ok: false, reason: `AutoAds AI cannot convert a budget in ${currencyCode}, so nothing was changed.` };
  }
  if ((micros * 10 ** exponent) % MICROS_PER_UNIT !== 0) {
    return {
      ok: false,
      reason: `${currencyCode} budgets allow ${exponent === 0 ? "no" : `at most ${exponent}`} decimal place${exponent === 1 ? "" : "s"}.`,
    };
  }
  const check = checkDailyBudget(micros, currencyCode);
  if (!check.ok || check.minorUnits === null) return { ok: false, reason: check.reason ?? "That budget is not valid." };
  return { ok: true, minorUnits: check.minorUnits };
}

export async function changeMetaCampaignBudget(
  workspaceId: string,
  campaignId: string,
  amount: unknown,
  actorUserId: string,
  ports: BudgetPorts = defaultBudgetPorts(),
  /** Recorded on the change log when a recommendation is what asked for this change. */
  context: { recommendationId?: string } = {},
): Promise<BudgetResult> {
  const campaign = await ports.findCampaign(workspaceId, campaignId);
  if (!campaign) return refuse("not_found", "That Meta campaign was not found.", 404);

  const parsed = parseBudgetAmount(amount, campaign.currencyCode);
  if (!parsed.ok) return refuse("invalid_amount", parsed.reason, 400);

  const connection = await ports.findConnection(workspaceId);
  if (!connection || !connection.accessTokenEnc || !connection.adAccountId) {
    return refuse("no_connection", "This workspace's Meta connection is not usable, so nothing was sent to Meta.");
  }
  const pipeline = await ports.findPipeline(workspaceId, campaign.metaPipelineId);
  if (pipeline?.stage === "launch_pending") {
    return refuse("launching", "This campaign is still being launched. Wait for the launch to finish.");
  }
  const adSet = await ports.findAdSet(workspaceId, campaign._id);
  if (!adSet) return refuse("incomplete_launch", "This campaign has no ad set yet, so it has no budget to change.");

  const token = await ports.acquireLock(workspaceId, campaign._id, "budget", ports.now());
  if (!token) {
    return refuse("action_in_progress", "Another change to this campaign is still running. Wait for it to finish.");
  }

  try {
    // ── the account's LIVE currency must be the one the budget is in ──
    const account = await ports.readAccount(workspaceId, connection.adAccountId);
    if (!account.ok) {
      return refuse(account.classified.code, `${account.message} Nothing was changed.`, 502);
    }
    if (account.value.currencyCode !== campaign.currencyCode) {
      return refuse(
        "currency_mismatch",
        `The ad account now reports ${account.value.currencyCode ?? "no currency"}, but this campaign's budget is in ` +
          `${campaign.currencyCode}. Nothing was changed.`,
      );
    }

    // ── the ad set's LIVE budget ─────────────────────────────────────
    const live = await ports.readBudget(workspaceId, adSet.metaAdSetId);
    if (!live.ok) {
      return refuse(live.classified.code, `${live.message} AutoAds AI could not read the live budget, so nothing was changed.`, 502);
    }
    if (normalizeId(live.value.accountId) !== normalizeId(connection.adAccountId)) {
      return refuse("account_mismatch", "This ad set does not belong to the ad account this workspace is connected to now. Nothing was changed.");
    }
    if (normalizeId(live.value.campaignId) !== normalizeId(campaign.metaCampaignId)) {
      return refuse("campaign_mismatch", "Meta reports this ad set under a different campaign. Nothing was changed.");
    }
    const liveMinor = live.value.dailyBudgetMinorUnits;
    if (liveMinor === null) {
      return refuse("not_daily_budget", "Meta reports no daily budget on this ad set (it may use a lifetime budget). Nothing was changed.");
    }

    // ── DRIFT: refuse to overwrite a change made elsewhere ────────────
    const saved = adSet.budgetDailyMinorUnits;
    if (Math.abs(liveMinor - saved) / Math.max(saved, 1) > META_BUDGET_DRIFT_TOLERANCE) {
      return refuse(
        "budget_drift",
        `The budget on Meta is ${describeMinorUnits(liveMinor, campaign.currencyCode)}, but AutoAds AI's record says ` +
          `${describeMinorUnits(saved, campaign.currencyCode)} — it was probably changed in Meta Ads Manager. ` +
          "Nothing was changed. Check the budget in Ads Manager before changing it here.",
      );
    }

    const target = parsed.minorUnits;
    if (target === liveMinor) {
      return {
        ok: true,
        changed: false,
        fromMinorUnits: liveMinor,
        toMinorUnits: target,
        currencyCode: campaign.currencyCode,
        message: "That is already the daily budget on Meta. Nothing was changed.",
      };
    }

    // ── CAP ─────────────────────────────────────────────────────────
    const ratio = target / liveMinor;
    if (ratio > META_MAX_BUDGET_STEP_RATIO || ratio < 1 / META_MAX_BUDGET_STEP_RATIO) {
      const max = Math.floor(liveMinor * META_MAX_BUDGET_STEP_RATIO);
      const min = Math.ceil(liveMinor / META_MAX_BUDGET_STEP_RATIO);
      return refuse(
        "step_too_large",
        `One change can move the budget by at most ×${META_MAX_BUDGET_STEP_RATIO} either way: between ` +
          `${describeMinorUnits(min, campaign.currencyCode)} and ${describeMinorUnits(max, campaign.currencyCode)}. ` +
          "Make larger changes in steps.",
        400,
      );
    }

    // ── META FIRST ───────────────────────────────────────────────────
    const detail = {
      adSetId: adSet._id,
      fromMinorUnits: liveMinor,
      toMinorUnits: target,
      currencyCode: campaign.currencyCode,
      ...(context.recommendationId ? { recommendationId: context.recommendationId } : {}),
    };
    const write = await ports.setBudget({ workspaceId, metaAdSetId: adSet.metaAdSetId, minorUnits: target });
    if (!write.ok || !write.value.success) {
      const code = write.ok ? "unknown" : write.classified.code;
      await ports.recordChange(workspaceId, {
        campaignId: campaign._id,
        metaPipelineId: campaign.metaPipelineId,
        kind: "budget_updated",
        outcome: "failed",
        errorCode: code,
        metaResourceId: adSet.metaAdSetId,
        actorUserId,
        detail,
      });
      return refuse(code, `${write.ok ? "Meta did not confirm the change." : write.message} The budget was not changed.`, 502);
    }

    // ── only now: the confirmed local record ─────────────────────────
    await ports.recordBudget(workspaceId, { campaignId: campaign._id, adSetId: adSet._id, minorUnits: target, confirmedAt: ports.now() });
    await ports.recordChange(workspaceId, {
      campaignId: campaign._id,
      metaPipelineId: campaign.metaPipelineId,
      kind: "budget_updated",
      outcome: "applied",
      metaResourceId: adSet.metaAdSetId,
      actorUserId,
      detail,
    });
    return {
      ok: true,
      changed: true,
      fromMinorUnits: liveMinor,
      toMinorUnits: target,
      currencyCode: campaign.currencyCode,
      message: `Daily budget changed on Meta from ${describeMinorUnits(liveMinor, campaign.currencyCode)} to ${describeMinorUnits(target, campaign.currencyCode)}.`,
    };
  } finally {
    await ports.releaseLock(workspaceId, campaign._id, token);
  }
}
