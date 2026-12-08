import {
  changeExternalGoogleBudget,
  controlExternalGoogleCampaign,
  defaultExternalGooglePorts,
  type ExternalGooglePorts,
  type ExternalGoogleResult,
} from "./external-controls";
import { findCampaign, recordChange, setBudget, setLocalStatus } from "../db/repo/campaigns";

// ─────────────────────────────────────────────────────────────────────────────
// PAUSE / RESUME / DAILY BUDGET FOR A CAMPAIGN ADPILOT LAUNCHED ON GOOGLE.
//
// THE PLATFORM CALL IS THE SAME CODE the existing-campaign controls use — a live
// read, a validate-only pass, then the real mutate, behind the per-campaign lock,
// with the ×1.5 budget step cap and a refusal of a shared budget. Nothing about
// "was it launched here" makes any of those safer to skip, so none is.
//
// WHAT THIS ADDS is the local half, and only AFTER Google has confirmed (D1):
// `setLocalStatus` takes the instant the call succeeded, and the stored daily
// budget moves only once Google's budget has. A refused or failed change writes
// nothing local, so the screen can never say "paused" about a campaign still
// spending.
//
// A REMOVED campaign is refused by the shared code; this module does not try to
// route around that — relaunch is the path for a campaign Google no longer has.
// ─────────────────────────────────────────────────────────────────────────────

export type GoogleCampaignControl =
  | { action: "pause" }
  | { action: "resume" }
  | { action: "budget"; dailyBudget: unknown };

export async function controlLaunchedGoogleCampaign(
  workspaceId: string,
  campaignId: string,
  control: GoogleCampaignControl,
  actorUserId: string,
  ports: ExternalGooglePorts = defaultExternalGooglePorts(),
): Promise<ExternalGoogleResult> {
  const campaign = await findCampaign(workspaceId, campaignId);
  if (!campaign) {
    return { ok: false, code: "not_found", message: "That campaign was not found.", httpStatus: 404 };
  }

  // The shared code audits as `external: true`. This campaign is ours, so the
  // audit row says so and names the build instead.
  const audited: ExternalGooglePorts = {
    ...ports,
    audit: (entry) =>
      ports.audit({
        ...entry,
        detail: { ...(entry.detail ?? {}), external: false, pipelineId: campaign.pipelineId, campaignId },
      }),
  };

  const googleCampaignId = campaign.googleCampaignId;
  const result =
    control.action === "budget"
      ? await changeExternalGoogleBudget(workspaceId, googleCampaignId, control.dailyBudget, actorUserId, audited)
      : await controlExternalGoogleCampaign(workspaceId, googleCampaignId, control.action, actorUserId, audited);

  if (!result.ok) return result;

  // Google confirmed. Only now does anything local move.
  const confirmedAt = ports.now();
  if (control.action !== "budget" && result.status) {
    await setLocalStatus(workspaceId, campaignId, result.status === "paused" ? "paused" : "enabled", confirmedAt);
    if (result.changed) {
      await recordChange(workspaceId, {
        campaignId,
        pipelineId: campaign.pipelineId,
        kind: control.action === "pause" ? "campaign_paused" : "campaign_resumed",
        outcome: "applied",
        googleResourceId: googleCampaignId,
        actorUserId,
        detail: { manual: true, to: result.status },
      });
    }
  }
  if (control.action === "budget" && result.dailyBudgetMicros !== undefined) {
    await setBudget(workspaceId, campaignId, result.dailyBudgetMicros);
    if (result.changed) {
      await recordChange(workspaceId, {
        campaignId,
        pipelineId: campaign.pipelineId,
        kind: "budget_updated",
        outcome: "applied",
        googleResourceId: googleCampaignId,
        actorUserId,
        detail: { manual: true, fromMicros: campaign.budgetDailyMicros, toMicros: result.dailyBudgetMicros },
      });
    }
  }
  return result;
}
