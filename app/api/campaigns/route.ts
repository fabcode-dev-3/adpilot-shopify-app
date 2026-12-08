import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { listCampaigns, listChanges } from "@/lib/db/repo/campaigns";
import { serializeDocs } from "@/lib/db/serialize";

// Ported from the SaaS `app/api/workspaces/[id]/campaigns/route.ts` (Phase 7). Changed only
// where the conversion forces it (S3): the workspace comes from the verified session
// (`requireWorkspace`, the same chain `assertWorkspaceAccess(` runs inside) instead of a URL id.

// ─────────────────────────────────────────────────────────────────────────────
// This workspace's launched campaigns, and what we changed on the account.
//
// NO GOOGLE CALL. §3.6.5: "GET never spending money; no API call on page load."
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
// ─────────────────────────────────────────────────────────────────────────────

export async function GET(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const id = auth.workspace._id;

  const [campaigns, changes] = await Promise.all([listCampaigns(id), listChanges(id, { limit: 25 })]);

  return NextResponse.json({
    campaigns: serializeDocs(campaigns),
    recentChanges: serializeDocs(changes),
    statusNote:
      "Campaign status is as of the last confirmed platform call, not a live read. " +
      "Google is the authority on whether a campaign is serving right now.",
  });
}
