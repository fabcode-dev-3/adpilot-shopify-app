import { mutateGoogleAds, searchGoogleAds } from "./api";
import { appendAuditLog } from "../db/repo/audit";
import { acquireMetaActionLock, releaseMetaActionLock } from "../db/repo/meta-action-locks";
import { findGoogleConnection } from "../db/repo/connections";
import { parseMoneyToMicros } from "../meta-ads/insights";

// ─────────────────────────────────────────────────────────────────────────────
// PAUSE / RESUME / BUDGET FOR A GOOGLE ADS CAMPAIGN ADPILOT DID NOT CREATE.
//
// NOTHING IS ADOPTED INTO OUR DATABASE. Every action is decided from a LIVE
// read (§3.5: live status is TRANSIENT) and the only local write is one audit
// row naming the ids and what changed.
//
// GOOGLE FIRST (D1). The live campaign is read, a REMOVED or unreadable one is
// refused, and each change is sent as a VALIDATE-ONLY mutate before the real
// one, so Google can refuse the exact request before anything changes.
//
// RESUME sets the CAMPAIGN enabled and nothing else — its ad groups and ads keep
// the status the merchant gave them, and the message says so.
//
// BUDGET changes the campaign's own budget resource, and REFUSES a shared
// budget: that one resource also funds other campaigns, so a change here would
// silently move spend on campaigns the merchant did not select. The live budget
// is the baseline for the ×1.5 step cap (there is no AutoAds AI record to compare).
//
// The action lock reuses the per-campaign lock collection under a `g.` prefix,
// so the two platforms' ids can never collide in it.
// ─────────────────────────────────────────────────────────────────────────────

export type ExternalGoogleAction = "pause" | "resume";

/** One change, either direction. Same ratio the Meta side enforces. */
export const GOOGLE_MAX_BUDGET_STEP_RATIO = 1.5;

export interface LiveGoogleCampaign {
  status: string;
  budgetResourceName: string | null;
  budgetMicros: number | null;
  budgetShared: boolean;
}

export interface ExternalGooglePorts {
  now: () => Date;
  findConnection: typeof findGoogleConnection;
  readCampaign: (workspaceId: string, customerId: string, campaignId: string) => Promise<
    { ok: true; campaign: LiveGoogleCampaign | null } | { ok: false; message: string; code: string }
  >;
  mutate: typeof mutateGoogleAds;
  acquireLock: typeof acquireMetaActionLock;
  releaseLock: typeof releaseMetaActionLock;
  audit: typeof appendAuditLog;
}

export async function readLiveGoogleCampaign(
  workspaceId: string,
  customerId: string,
  campaignId: string,
): Promise<{ ok: true; campaign: LiveGoogleCampaign | null } | { ok: false; message: string; code: string }> {
  const found = await searchGoogleAds(
    { workspaceId },
    {
      customerId,
      query:
        "SELECT campaign.id, campaign.status, campaign.campaign_budget, " +
        "campaign_budget.amount_micros, campaign_budget.explicitly_shared FROM campaign " +
        `WHERE campaign.id = ${campaignId} LIMIT 1`,
    },
  );
  if (!found.ok) return { ok: false, code: found.classified.code, message: found.message };
  const row = found.value.results[0] as
    | {
        campaign?: { status?: unknown; campaignBudget?: unknown };
        campaignBudget?: { amountMicros?: unknown; explicitlyShared?: unknown };
      }
    | undefined;
  if (!row) return { ok: true, campaign: null };
  const micros = row.campaignBudget?.amountMicros;
  const n = typeof micros === "string" && /^\d+$/.test(micros) ? Number(micros) : typeof micros === "number" ? micros : null;
  return {
    ok: true,
    campaign: {
      status: typeof row.campaign?.status === "string" ? row.campaign.status : "UNKNOWN",
      budgetResourceName: typeof row.campaign?.campaignBudget === "string" ? row.campaign.campaignBudget : null,
      budgetMicros: n !== null && Number.isSafeInteger(n) && n > 0 ? n : null,
      // Anything but an explicit false is treated as shared: the cautious reading.
      budgetShared: row.campaignBudget?.explicitlyShared !== false,
    },
  };
}

export function defaultExternalGooglePorts(): ExternalGooglePorts {
  return {
    now: () => new Date(),
    findConnection: findGoogleConnection,
    readCampaign: readLiveGoogleCampaign,
    mutate: mutateGoogleAds,
    acquireLock: acquireMetaActionLock,
    releaseLock: releaseMetaActionLock,
    audit: appendAuditLog,
  };
}

export type ExternalGoogleResult =
  | { ok: true; changed: boolean; message: string; status?: "paused" | "enabled"; dailyBudgetMicros?: number }
  | { ok: false; code: string; message: string; httpStatus: number };

function refuse(code: string, message: string, httpStatus = 409): ExternalGoogleResult {
  return { ok: false, code, message, httpStatus };
}

const lockKey = (campaignId: string) => `g.${campaignId}`;

/** Both a validate-only pass and the real one, so Google can refuse the exact request first. */
async function sendMutation(
  ports: ExternalGooglePorts,
  workspaceId: string,
  customerId: string,
  operation: Record<string, unknown>,
): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  for (const validateOnly of [true, false]) {
    const result = await ports.mutate(
      { workspaceId },
      {
        customerId,
        body: {
          mutateOperations: [operation],
          partialFailure: false,
          validateOnly,
          responseContentType: "RESOURCE_NAME_ONLY",
        },
      },
    );
    if (!result.ok) return { ok: false, code: result.classified.code, message: result.message };
  }
  return { ok: true };
}

async function prepare(
  ports: ExternalGooglePorts,
  workspaceId: string,
  campaignId: string,
): Promise<
  | { ok: true; customerId: string; live: LiveGoogleCampaign }
  | { ok: false; result: ExternalGoogleResult }
> {
  const connection = await ports.findConnection(workspaceId);
  if (!connection?.customerId || !/^\d{1,20}$/.test(connection.customerId)) {
    return { ok: false, result: refuse("no_connection", "Connect a Google Ads account first, so nothing was sent to Google.") };
  }
  const read = await ports.readCampaign(workspaceId, connection.customerId, campaignId);
  if (!read.ok) {
    return {
      ok: false,
      result: refuse(read.code, `${read.message} AutoAds AI could not read this campaign's live state, so nothing was sent to Google.`, 502),
    };
  }
  // The customer is named in the request path, so a campaign outside the
  // connected account simply returns no row — and is answered as not found.
  if (!read.campaign) return { ok: false, result: refuse("not_found", "That campaign was not found on the connected account.", 404) };
  if (read.campaign.status === "REMOVED") {
    return { ok: false, result: refuse("removed", "Google reports this campaign as removed. It cannot be paused, resumed or changed.") };
  }
  if (read.campaign.status !== "ENABLED" && read.campaign.status !== "PAUSED") {
    return { ok: false, result: refuse("status_unknown", "Google reported a status AutoAds AI does not recognise, so nothing was changed.") };
  }
  return { ok: true, customerId: connection.customerId, live: read.campaign };
}

export async function controlExternalGoogleCampaign(
  workspaceId: string,
  campaignId: string,
  action: ExternalGoogleAction,
  actorUserId: string,
  ports: ExternalGooglePorts = defaultExternalGooglePorts(),
): Promise<ExternalGoogleResult> {
  if (!/^\d{1,20}$/.test(campaignId)) return refuse("bad_id", "That campaign id is not usable.", 400);
  const token = await ports.acquireLock(workspaceId, lockKey(campaignId), action, ports.now());
  if (!token) return refuse("action_in_progress", "Another change to this campaign is still running. Wait for it to finish.");

  try {
    const prep = await prepare(ports, workspaceId, campaignId);
    if (!prep.ok) return prep.result;

    const wanted = action === "pause" ? "paused" : "enabled";
    const current = prep.live.status === "ENABLED" ? "enabled" : "paused";
    if (current === wanted) {
      return {
        ok: true,
        changed: false,
        status: wanted,
        message: action === "pause" ? "This campaign is already paused on Google Ads." : "This campaign is already enabled on Google Ads.",
      };
    }

    const sent = await sendMutation(ports, workspaceId, prep.customerId, {
      campaignOperation: {
        update: { resourceName: `customers/${prep.customerId}/campaigns/${campaignId}`, status: action === "pause" ? "PAUSED" : "ENABLED" },
        updateMask: "status",
      },
    });
    const auditAction = action === "pause" ? "campaign.paused" : "campaign.resumed";
    if (!sent.ok) {
      await ports.audit({ workspaceId, userId: actorUserId, action: auditAction, outcome: "failure", platform: "google", detail: { external: true, googleCampaignId: campaignId, code: sent.code } });
      return refuse(sent.code, `${sent.message} The campaign was not ${action === "pause" ? "paused" : "resumed"}.`, 502);
    }
    await ports.audit({ workspaceId, userId: actorUserId, action: auditAction, outcome: "success", platform: "google", detail: { external: true, googleCampaignId: campaignId, from: current, to: wanted } });
    return {
      ok: true,
      changed: true,
      status: wanted,
      message:
        action === "pause"
          ? "Paused on Google Ads. The campaign has stopped serving."
          : "The campaign is enabled on Google Ads. Its ad groups and ads keep their own status — any that are paused still will not serve.",
    };
  } finally {
    await ports.releaseLock(workspaceId, lockKey(campaignId), token);
  }
}

export async function changeExternalGoogleBudget(
  workspaceId: string,
  campaignId: string,
  amount: unknown,
  actorUserId: string,
  ports: ExternalGooglePorts = defaultExternalGooglePorts(),
): Promise<ExternalGoogleResult> {
  if (!/^\d{1,20}$/.test(campaignId)) return refuse("bad_id", "That campaign id is not usable.", 400);
  const micros = parseMoneyToMicros(typeof amount === "number" ? String(amount) : amount);
  if (micros === null || micros <= 0) return refuse("invalid_amount", "Enter a daily budget greater than zero.", 400);

  const token = await ports.acquireLock(workspaceId, lockKey(campaignId), "budget", ports.now());
  if (!token) return refuse("action_in_progress", "Another change to this campaign is still running. Wait for it to finish.");

  try {
    const prep = await prepare(ports, workspaceId, campaignId);
    if (!prep.ok) return prep.result;
    const { live } = prep;
    if (!live.budgetResourceName || live.budgetMicros === null) {
      return refuse("no_budget", "Google did not report a daily budget for this campaign, so nothing was changed.");
    }
    if (live.budgetShared) {
      return refuse(
        "shared_budget",
        "This campaign uses a budget shared with other campaigns. Changing it here would move spend on campaigns you did not select, so nothing was changed. Change it in Google Ads.",
      );
    }
    if (micros === live.budgetMicros) {
      return { ok: true, changed: false, dailyBudgetMicros: micros, message: "That is already the daily budget on Google Ads. Nothing was changed." };
    }
    const ratio = micros / live.budgetMicros;
    if (ratio > GOOGLE_MAX_BUDGET_STEP_RATIO || ratio < 1 / GOOGLE_MAX_BUDGET_STEP_RATIO) {
      const max = Math.floor((live.budgetMicros * GOOGLE_MAX_BUDGET_STEP_RATIO) / 10_000) / 100;
      const min = Math.ceil((live.budgetMicros / GOOGLE_MAX_BUDGET_STEP_RATIO) / 10_000) / 100;
      return refuse(
        "step_too_large",
        `One change can move the budget by at most ×${GOOGLE_MAX_BUDGET_STEP_RATIO} either way: between ${min.toFixed(2)} and ${max.toFixed(2)}. Make larger changes in steps.`,
        400,
      );
    }

    const sent = await sendMutation(ports, workspaceId, prep.customerId, {
      campaignBudgetOperation: {
        update: { resourceName: live.budgetResourceName, amountMicros: String(micros) },
        updateMask: "amount_micros",
      },
    });
    const detail = { external: true, googleCampaignId: campaignId, fromMicros: live.budgetMicros, toMicros: micros };
    if (!sent.ok) {
      await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.budget_changed", outcome: "failure", platform: "google", detail: { ...detail, code: sent.code } });
      return refuse(sent.code, `${sent.message} The budget was not changed.`, 502);
    }
    await ports.audit({ workspaceId, userId: actorUserId, action: "campaign.budget_changed", outcome: "success", platform: "google", detail });
    return {
      ok: true,
      changed: true,
      dailyBudgetMicros: micros,
      message: `The daily budget on Google Ads is now ${(micros / 1_000_000).toFixed(2)}, changed from ${(live.budgetMicros / 1_000_000).toFixed(2)}.`,
    };
  } finally {
    await ports.releaseLock(workspaceId, lockKey(campaignId), token);
  }
}
