import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import {
  findMetaConnection,
  revokeMetaConnectionCredentials,
} from "@/lib/db/repo/connections";
import { deleteOAuthFlowsForWorkspace } from "@/lib/db/repo/oauth-flows";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { revokeMetaCredentialAtProvider } from "@/lib/meta-ads/credentials";

// Ported from the SaaS `app/api/workspaces/[id]/connections/meta/disconnect/route.ts` (Phase 6). Changes forced by
// S3/S6 only unless noted: the workspace comes from the verified session (`requireWorkspace`)
// and audit/provenance user ids are the Shopify staff `sub`.

/**
 * Disconnect Meta from this Workspace.
 *
 * ── THE WARNING IS THE POINT, AND IT BELONGS BEFORE THE ACTION ──
 *
 * Deleting the credential **does not stop the campaigns.** A live Meta campaign
 * keeps serving and keeps spending the merchant's money afterwards, and with
 * the token gone this app can no longer pause it, change its budget or read its
 * performance. §5.1 requires that warning be shown BEFORE the click, name how
 * many live campaigns exist, and offer to pause them first.
 *
 * **THAT UI DOES NOT EXIST YET AND NEITHER DOES THE CAMPAIGN COUNT** — Meta
 * campaigns are Step 6c. So this route returns the warning text in its response
 * rather than pretending it was shown, and the response says the count is
 * unknown instead of reporting zero. Reporting "0 live campaigns" from a
 * codebase that cannot count them would be a fabricated all-clear.
 *
 * ── THE ORDER: PROVIDER FIRST, THEN LOCAL ──
 *
 * Revocation is attempted at Meta before the local delete, so the token is
 * still decryptable when it is needed. It is BEST EFFORT: the local destruction
 * happens regardless, because if Meta is unreachable the correct outcome is
 * still that we no longer hold the credential. Retaining a disconnected
 * credential is forbidden outright (§3.4).
 */
export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const userId = auth.session.staffUserId;

  {
    const workspace = auth.workspace;

    const existing = await findMetaConnection(workspace._id);
    if (!existing) {
      return NextResponse.json(
        { error: "No Meta account is connected to this workspace." },
        { status: 404 },
      );
    }

    // Inside the credential boundary — the route never decrypts. Step 3's first
    // version of the Google equivalent did, which made that module's own header
    // false; the same mistake is not repeated here.
    const revocation = await revokeMetaCredentialAtProvider(workspace._id);

    const destroyed = await revokeMetaConnectionCredentials(workspace._id);
    // Any in-flight consent for this Workspace is now meaningless.
    await deleteOAuthFlowsForWorkspace(workspace._id);

    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "connection.disconnected",
      outcome: "success",
      platform: "meta",
      detail: {
        providerRevoked: revocation.revoked,
        revocationReason: revocation.reason,
        localCredentialDestroyed: destroyed,
      },
    });

    return NextResponse.json({
      disconnected: true,
      providerRevoked: revocation.revoked,
      warning:
        "This app can no longer manage this workspace's Meta campaigns. Any campaign " +
        "that was already running KEEPS RUNNING and KEEPS SPENDING — disconnecting does " +
        "not pause anything. To stop spend, pause the campaigns in Meta Ads Manager.",
      // NOT ZERO. Meta campaigns arrive in Step 6c and nothing here can count
      // them, so the honest answer is that we do not know.
      liveCampaignCount: null,
      liveCampaignCountNote:
        "This app cannot yet count live Meta campaigns for a workspace, so it is not " +
        "reporting a number rather than reporting zero.",
    });
  }
}
