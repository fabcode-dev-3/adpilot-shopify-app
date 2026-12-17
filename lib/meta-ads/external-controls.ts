import { localStatusFromMeta } from "./insights";
import { parseBudgetAmount, describeMinorUnits, META_MAX_BUDGET_STEP_RATIO } from "./budget-controls";
import {
  readAdAccount,
  readMetaCampaignBudget,
  readMetaCampaignStatus,
  setMetaCampaignDailyBudget,
  setMetaObjectStatus,
  type MetaAdAccount,
  type MetaApiResult,
  type MetaCampaignBudget,
  type MetaObjectStatus,
} from "./api";
import { findMetaConnection } from "../db/repo/connections";
import { acquireMetaActionLock, releaseMetaActionLock } from "../db/repo/meta-action-locks";
import { appendAuditLog } from "../db/repo/audit";

// ─────────────────────────────────────────────────────────────────────────────
// PAUSE / RESUME / BUDGET FOR A META CAMPAIGN ADPILOT DID NOT CREATE.
//
// NOTHING IS ADOPTED INTO OUR DATABASE. There is no row for this campaign, so
// there is no local status to drift and no platform data to retain (§3.5: live
// campaign status is TRANSIENT). Every action is decided from a LIVE read, and
// the only thing written locally is one audit row naming the ids and what changed.
//
// META FIRST, ALWAYS (D1). The live status is read, the campaign must belong to
// the connected ad account, and the write goes to Meta before anything else. A
// failed write is reported as one — the merchant is never told spend stopped
// when it did not.
//
// WHAT RESUME MEANS HERE. We did not build this campaign, so we set the CAMPAIGN
// active and nothing else: its ad sets and ads keep whatever status the merchant
// gave them, and the message says so. (AutoAds AI's own launches activate all three;
// that is deliberately not done to someone else's structure.)
//
// BUDGET IS CAMPAIGN-LEVEL ONLY. A budget set on the ad sets (the usual case) is
// refused with that reason rather than guessed at. There is no "AutoAds AI's
// record" to compare with, so the LIVE budget is the baseline and the ×1.5 step
// cap applies to it.
// ─────────────────────────────────────────────────────────────────────────────

export type ExternalMetaAction = "pause" | "resume";

export interface ExternalMetaPorts {
  now: () => Date;
  findConnection: typeof findMetaConnection;
  readStatus: (workspaceId: string, metaCampaignId: string) => Promise<MetaApiResult<MetaObjectStatus>>;
  setStatus: typeof setMetaObjectStatus;
  readAccount: (workspaceId: string, adAccountId: string) => Promise<MetaApiResult<MetaAdAccount>>;
  readBudget: (workspaceId: string, metaCampaignId: string) => Promise<MetaApiResult<MetaCampaignBudget>>;
  setBudget: typeof setMetaCampaignDailyBudget;
  acquireLock: typeof acquireMetaActionLock;
  releaseLock: typeof releaseMetaActionLock;
  audit: typeof appendAuditLog;
}

export function defaultExternalMetaPorts(): ExternalMetaPorts {
  return {
    now: () => new Date(),
    findConnection: findMetaConnection,
    readStatus: readMetaCampaignStatus,
    setStatus: setMetaObjectStatus,
    readAccount: readAdAccount,
    readBudget: readMetaCampaignBudget,
    setBudget: setMetaCampaignDailyBudget,
    acquireLock: acquireMetaActionLock,
    releaseLock: releaseMetaActionLock,
    audit: appendAuditLog,
  };
}

export type ExternalControlResult =
  | {
      ok: true;
      changed: boolean;
      message: string;
      /** pause / resume: the status Meta now has. */
      status?: "paused" | "enabled";
      /** budget: the new daily budget, minor units. */
      dailyBudgetMinorUnits?: number;
    }
  | { ok: false; code: string; message: string; httpStatus: number };

function refuse(code: string, message: string, httpStatus = 409): ExternalControlResult {
  return { ok: false, code, message, httpStatus };
}

function normalizeId(id: unknown): string | null {
  return typeof id === "string" && /^(act_)?\d{1,30}$/.test(id) ? id.replace(/^act_/, "") : null;
}

const LOCK_PREFIX = "ext.";

export async function controlExternalMetaCampaign(
  workspaceId: string,
  metaCampaignId: string,
  action: ExternalMetaAction,
  actorUserId: string,
  ports: ExternalMetaPorts = defaultExternalMetaPorts(),
): Promise<ExternalControlResult> {
  if (!/^\d{1,32}$/.test(metaCampaignId)) return refuse("bad_id", "That campaign id is not usable.", 400);

  const connection = await ports.findConnection(workspaceId);
  if (!connection || !connection.accessTokenEnc || !connection.adAccountId) {
    return refuse("no_connection", "This workspace's Meta connection is not usable, so nothing was sent to Meta.");
  }

  const token = await ports.acquireLock(workspaceId, `${LOCK_PREFIX}${metaCampaignId}`, action, ports.now());
  if (!token) return refuse("action_in_progress", "Another change to this campaign is still running. Wait for it to finish.");

  try {
    const live = await ports.readStatus(workspaceId, metaCampaignId);
    if (!live.ok) {
      return refuse(live.classified.code, `${live.message} AutoAds AI could not read this campaign's live status, so nothing was sent to Meta.`, 502);
    }
    const liveAccount = normalizeId(live.value.accountId);
    const connected = normalizeId(connection.adAccountId);
    if (liveAccount === null || connected === null || liveAccount !== connected) {
      return refuse("account_mismatch", "This campaign is not on the ad account this workspace is connected to, so nothing was sent to Meta.", 404);
    }

    const current = localStatusFromMeta(live.value.status);
    if (current === "unknown") return refuse("status_unknown", "Meta reported a status AutoAds AI does not recognise, so nothing was changed.");
    if (current === "removed") return refuse("removed", "Meta reports this campaign as deleted or archived. It cannot be paused or resumed.");

    const wanted = action === "pause" ? "paused" : "enabled";
    if (current === wanted) {
      return {
        ok: true,
        changed: false,
        status: wanted,
        message: action === "pause" ? "This campaign is already paused on Meta." : "This campaign is already active on Meta.",
      };
    }

    const write = await ports.setStatus({
      workspaceId,
      metaObjectId: metaCampaignId,
      status: action === "pause" ? "PAUSED" : "ACTIVE",
    });
    const auditAction = action === "pause" ? "campaign.paused" : "campaign.resumed";
    if (!write.ok || !write.value.success) {
      const code = write.ok ? "unknown" : write.classified.code;
      await ports.audit({
        workspaceId,
        userId: actorUserId,
        action: auditAction,
        outcome: "failure",
        platform: "meta",
        detail: { external: true, metaCampaignId, code },
      });
      return refuse(code, `${write.ok ? "Meta did not confirm the change." : write.message} The campaign was not ${action === "pause" ? "paused" : "resumed"}.`, 502);
    }

    await ports.audit({
      workspaceId,
      userId: actorUserId,
      action: auditAction,
      outcome: "success",
      platform: "meta",
      detail: { external: true, metaCampaignId, from: current, to: wanted },
    });
    return {
      ok: true,
      changed: true,
      status: wanted,
      message:
        action === "pause"
          ? "Paused on Meta. The campaign has stopped delivering."
          : "The campaign is active on Meta. Its ad sets and ads keep their own status — any that are paused still will not serve.",
    };
  } finally {
    await ports.releaseLock(workspaceId, `${LOCK_PREFIX}${metaCampaignId}`, token);
  }
}

export async function changeExternalMetaBudget(
  workspaceId: string,
  metaCampaignId: string,
  amount: unknown,
  actorUserId: string,
  ports: ExternalMetaPorts = defaultExternalMetaPorts(),
): Promise<ExternalControlResult> {
  if (!/^\d{1,32}$/.test(metaCampaignId)) return refuse("bad_id", "That campaign id is not usable.", 400);

  const connection = await ports.findConnection(workspaceId);
  if (!connection || !connection.accessTokenEnc || !connection.adAccountId) {
    return refuse("no_connection", "This workspace's Meta connection is not usable, so nothing was sent to Meta.");
  }

  const token = await ports.acquireLock(workspaceId, `${LOCK_PREFIX}${metaCampaignId}`, "budget", ports.now());
  if (!token) return refuse("action_in_progress", "Another change to this campaign is still running. Wait for it to finish.");

  try {
    // The currency is the ACCOUNT's, read now — there is no saved campaign to take it from.
    const account = await ports.readAccount(workspaceId, connection.adAccountId);
    if (!account.ok) return refuse(account.classified.code, `${account.message} Nothing was changed.`, 502);
    const currency = account.value.currencyCode;
    if (!currency) return refuse("no_currency", "Meta did not report this ad account's currency, so no budget was changed.");

    const parsed = parseBudgetAmount(amount, currency);
    if (!parsed.ok) return refuse("invalid_amount", parsed.reason, 400);

    const live = await ports.readBudget(workspaceId, metaCampaignId);
    if (!live.ok) return refuse(live.classified.code, `${live.message} AutoAds AI could not read the live budget, so nothing was changed.`, 502);
    const liveAccount = normalizeId(live.value.accountId);
    const connected = normalizeId(connection.adAccountId);
    if (liveAccount === null || connected === null || liveAccount !== connected) {
      return refuse("account_mismatch", "This campaign is not on the ad account this workspace is connected to, so nothing was changed.", 404);
    }
    const liveMinor = live.value.dailyBudgetMinorUnits;
    if (liveMinor === null) {
      return refuse(
        "not_campaign_budget",
        live.value.lifetimeBudgetMinorUnits !== null
          ? "This campaign uses a lifetime budget, which AutoAds AI does not change. Nothing was changed."
          : "This campaign's budget is set on its ad sets, not on the campaign. AutoAds AI only changes a campaign-level daily budget for campaigns it did not create. Nothing was changed.",
      );
    }

    const target = parsed.minorUnits;
    if (target === liveMinor) {
      return { ok: true, changed: false, dailyBudgetMinorUnits: liveMinor, message: "That is already the daily budget on Meta. Nothing was changed." };
    }
    const ratio = target / liveMinor;
    if (ratio > META_MAX_BUDGET_STEP_RATIO || ratio < 1 / META_MAX_BUDGET_STEP_RATIO) {
      const max = Math.floor(liveMinor * META_MAX_BUDGET_STEP_RATIO);
      const min = Math.ceil(liveMinor / META_MAX_BUDGET_STEP_RATIO);
      return refuse(
        "step_too_large",
        `One change can move the budget by at most ×${META_MAX_BUDGET_STEP_RATIO} either way: between ${describeMinorUnits(min, currency)} and ${describeMinorUnits(max, currency)}. Make larger changes in steps.`,
        400,
      );
    }

    const write = await ports.setBudget({ workspaceId, metaCampaignId, minorUnits: target });
    const detail = { external: true, metaCampaignId, fromMinorUnits: liveMinor, toMinorUnits: target, currencyCode: currency };
    if (!write.ok || !write.value.success) {
      const code = write.ok ? "unknown" : write.classified.code;
      await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.budget_changed", outcome: "failure", platform: "meta", detail: { ...detail, code } });
      return refuse(code, `${write.ok ? "Meta did not confirm the change." : write.message} The budget was not changed.`, 502);
    }
    await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.budget_changed", outcome: "success", platform: "meta", detail });
    return {
      ok: true,
      changed: true,
      dailyBudgetMinorUnits: target,
      message: `The daily budget on Meta is now ${describeMinorUnits(target, currency)}, changed from ${describeMinorUnits(liveMinor, currency)}.`,
    };
  } finally {
    await ports.releaseLock(workspaceId, `${LOCK_PREFIX}${metaCampaignId}`, token);
  }
}
