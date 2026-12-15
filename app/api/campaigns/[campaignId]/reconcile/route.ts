import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { findGoogleConnection } from "@/lib/db/repo/connections";
import {
  findCampaign,
  listAdGroups,
  setLocalStatus,
  markStatusUnconfirmed,
  recordChange,
} from "@/lib/db/repo/campaigns";
import { appendAuditLog } from "@/lib/db/repo/audit";
import {
  readCampaignPresence,
  readCampaignStructure,
  compareStructure,
  describeDrift,
  toLocalStatus,
} from "@/lib/google-ads/reconcile";
import { serializeDoc } from "@/lib/db/serialize";

// Ported from the SaaS `app/api/workspaces/[id]/campaigns/[campaignId]/reconcile/route.ts` (Phase 7). Changed only where the
// conversion forces it: the workspace comes from the verified session (`requireWorkspace`,
// S3), authenticated FIRST, before the body or query is parsed; `id` below is that
// workspace's id, so every repo call is still workspace-scoped; actor ids are the Shopify
// staff `sub` (S6) — the SaaS fell back to the workspace owner, which does not exist here,
// so an absent `sub` records as "".

// ─────────────────────────────────────────────────────────────────────────────
// RECONCILE — re-read a launched campaign and say what is actually true.
//
// ── WHY THIS IS A POST AND NOT A GET ──
//
// It costs two metered Google reads, and it WRITES: a confirmed status is
// recorded with the instant it was confirmed. §3.6.5's rule is "no API call on
// page load", and a GET here would be called by every render of every campaign
// list. The merchant asks for it.
//
// ── THE STATUS WRITE IS THE WHOLE REASON THIS EXISTS ──
//
// `Campaign.localStatus` is documented as "as we last knew it", and until
// something re-reads, "last knew" can be months old — a merchant who paused a
// campaign in the Google Ads UI still sees it as live here. This is the one path
// that updates it, and it updates it only from a SUCCESSFUL read: `setLocalStatus`
// requires the confirmation instant, so a local write cannot precede the call it
// describes. That signature exists because of decision D1's incident, where a
// local `paused` was written for a Google call that never landed — the database
// said paused, the merchant got an email saying spend had stopped, and the
// campaign was still ENABLED and still spending.
//
// ── A FAILED READ IS REPORTED AS ONE, AND NEVER AS A CONFIRMATION ──
//
// The response carries `presence.unavailableReason`, and the status write
// clears `statusConfirmedAt` instead of setting it to the moment the call
// failed. Both halves matter: without the first the merchant presses Refresh
// and nothing visibly happens, and without the second the screen says "not
// confirmed yet" and "as last confirmed on <today>" in the same breath — which
// is what this was reported for.
//
// ── AN UNREADABLE CAMPAIGN IS WRITTEN AS `unknown`, NOT LEFT ALONE ──
//
// This is the one case where writing on a failed read is right, and it is worth
// arguing. Leaving a stale `enabled` in place after a failed read means the UI
// keeps asserting something nobody has verified. `unknown` is a first-class value
// on this model precisely so "we do not know" is expressible — and it blocks
// nothing and concludes nothing, which a stale `enabled` does not.
//
// STRUCTURE DRIFT IS REPORTED AND NEVER REPAIRED. See `compareStructure`.
// ─────────────────────────────────────────────────────────────────────────────

export async function POST(
  request: Request,
  ctx: { params: Promise<{ campaignId: string }> },
) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;
  const actorUserId = auth.session.staffUserId ?? "";
  const { campaignId } = await ctx.params;

  const campaign = await findCampaign(id, campaignId);
  if (!campaign) {
    return NextResponse.json({ error: "That campaign was not found." }, { status: 404 });
  }

  const connection = await findGoogleConnection(id);
  if (!connection?.customerId) {
    return NextResponse.json(
      {
        error:
          "This workspace has no connected Google Ads account, so nothing can be read. The " +
          "campaign's stored status is what it was when we last knew.",
      },
      { status: 409 },
    );
  }

  const presence = await readCampaignPresence({
    workspaceId: id,
    customerId: connection.customerId,
    googleCampaignId: campaign.googleCampaignId,
  });

  // ── the status write ────────────────────────────────────────────────────
  //
  // Only from a read that COMPLETED. `verified` is what says it did, and it is
  // the only thing that distinguishes "Google says paused" from "we could not
  // ask" — which would otherwise both arrive here as a non-enabled status.
  const now = new Date();
  if (presence.verified) {
    const status =
      presence.state === "missing"
        ? ("removed" as const)
        : toLocalStatus(presence.googleStatus ?? "UNKNOWN");
    // Deliberate departure from the SaaS: a VERIFIED read stamps the confirmation instant even
    // when the status did not change. The SaaS only wrote on a change, so pressing Refresh on a
    // campaign that was still paused left "last confirmed" a week old and looked like nothing
    // happened. The change log and audit row below still record only real transitions.
    await setLocalStatus(id, campaignId, status, now);
    if (status !== campaign.localStatus) {
      await recordChange(id, {
        campaignId,
        pipelineId: campaign.pipelineId,
        // A reconcile is not a mutation of the merchant's account — it changed
        // nothing there — but it IS a status transition, which §3.6.4 asks for
        // by name, and the change log is where this project records those.
        kind: status === "removed" ? "campaign_removed" : status === "enabled" ? "campaign_resumed" : "campaign_paused",
        outcome: "applied",
        googleResourceId: campaign.googleCampaignId,
        actorUserId: actorUserId,
        detail: {
          reconciled: true,
          from: campaign.localStatus,
          to: status,
          note: "read from Google Ads; nothing was changed on the account",
        },
      });
      await appendAuditLog({
        workspaceId: id,
        userId: actorUserId,
        action: "campaign.reconciled",
        outcome: "success",
        platform: "google",
        detail: { campaignId, from: campaign.localStatus, to: status },
      });
    }
  } else {
    // See the header: a stale assertion is worse than an honest "we do not
    // know". But NOTHING CONFIRMED THIS, so the confirmation is cleared rather
    // than stamped with the instant the read failed — `markStatusUnconfirmed`
    // exists for exactly that distinction, and writing it unconditionally (not
    // only when the status was something else) is what clears a stale
    // timestamp left behind by an earlier version.
    await markStatusUnconfirmed(id, campaignId);
  }

  // ── the structure comparison ────────────────────────────────────────────
  let drift = null;
  let driftMessage: string | null = null;
  if (presence.state === "present") {
    const [recorded, live] = await Promise.all([
      listAdGroups(id, campaignId),
      readCampaignStructure({
        workspaceId: id,
        customerId: connection.customerId,
        googleCampaignId: campaign.googleCampaignId,
      }),
    ]);
    if (live.ok) {
      drift = compareStructure(
        recorded.map((group) => ({
          googleAdGroupId: group.googleAdGroupId,
          name: group.name,
        })),
        live.adGroups,
      );
      driftMessage = describeDrift(drift);
    }
  }

  const refreshed = await findCampaign(id, campaignId);

  return NextResponse.json({
    presence: {
      state: presence.state,
      googleStatus: presence.googleStatus,
      campaignName: presence.campaignName,
      verified: presence.verified,
      canRelaunch: presence.canRelaunch,
      message: presence.message,
      unavailableReason: presence.unavailableReason,
    },
    drift,
    driftMessage,
    campaign: refreshed ? serializeDoc(refreshed) : null,
    // Stated on every response, because it is the property that makes it safe to
    // press: a reconcile is a READ. It never pauses, resumes, removes or edits
    // anything on the merchant's account.
    changedOnGoogle: false,
  });
}
