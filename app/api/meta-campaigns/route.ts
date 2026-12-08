import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { listMetaCampaigns, listMetaChanges } from "@/lib/db/repo/meta-campaigns";
import { serializeDocs } from "@/lib/db/serialize";

// Ported from the SaaS `app/api/workspaces/[id]/meta-campaigns/route.ts` (Phase 8). Changed
// only by S3: `requireWorkspace(request)` replaces `currentUserId()` +
// `assertWorkspaceAccess(userId, id)` as the first statement. The reads, the status note and
// the response shape are unchanged.

// ─────────────────────────────────────────────────────────────────────────────
// This workspace's launched META campaigns, and what we changed on the account.
//
// NO GRAPH CALL. §3.6.5: "GET never spending money; no API call on page load."
// Everything returned is our own record — the ids we created and the settings
// we sent — so a dashboard load costs nothing and cannot be throttled by
// another workspace's activity.
//
// THE PRICE OF THAT IS STATED IN THE RESPONSE. `localStatus` is what we last
// KNEW, not what is live: §3.5.2 classes live campaign status as TRANSIENT, so
// the response carries `statusConfirmedAt` and says the status is as-of that
// instant. A dashboard that showed a stale "paused" as current fact is how a
// merchant concludes their spend has stopped when it has not — the exact
// failure D1 exists to prevent.
//
// The change list is filtered to `platform: "meta"` in the repository, because
// `campaign_change_logs` is ONE collection covering both platforms (the record
// of what we changed on a merchant's advertising accounts is one 24-month
// policy) and this screen is the Meta one.
// ─────────────────────────────────────────────────────────────────────────────

export async function GET(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const workspace = auth.workspace;

  const [campaigns, changes] = await Promise.all([
    listMetaCampaigns(workspace._id),
    listMetaChanges(workspace._id, 25),
  ]);

  return NextResponse.json({
    campaigns: serializeDocs(campaigns),
    recentChanges: serializeDocs(changes),
    statusNote:
      "Campaign status is as of the last confirmed platform call, not a live read. " +
      "Meta is the authority on whether a campaign is serving right now.",
  });
}
