import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { findMetaConnection } from "@/lib/db/repo/connections";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { toPublicMetaConnection } from "@/lib/workspace/serialize";
import { describeMetaConnection } from "@/lib/workspace/meta-connection-state";
import { verifyMetaConnection } from "@/lib/meta-ads/credentials";

// Ported from the SaaS `app/api/workspaces/[id]/connections/meta/verify/route.ts` (Phase 6). Changes forced by
// S3/S6 only unless noted: the workspace comes from the verified session (`requireWorkspace`)
// and audit/provenance user ids are the Shopify staff `sub`.

/**
 * Prove this Workspace's Meta connection still works, and record it.
 *
 * `debug_token` IS THE PROOF, and choosing it over a campaign read matters for
 * two reasons: it is the call a revoked or expired token fails, and **it is not
 * gated by App Review** (register item **V8**). So a connection can be verified
 * before `ads_management` is approved for public use — which is the only way
 * this route is testable at all today.
 *
 * IT ALSO REFRESHES THE GRANTED SCOPE LIST, which is the repair path for a
 * connect whose `debug_token` call failed: the callback records an empty scope
 * list in that case (honest, and reported as `insufficient_scope`), and this
 * fills it in without another consent screen.
 *
 * POST, not GET. It writes — `lastVerifiedAt`, and the status transition — and
 * it spends a metered Graph call, so it must not be reachable by a page load
 * (§3.6.5: "GET never spending money; no API call on page load").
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

    const result = await verifyMetaConnection(workspace._id);

    if (!result.ok) {
      await appendAuditLog({
        workspaceId: workspace._id,
        userId,
        action: "connection.status_changed",
        outcome: "failure",
        platform: "meta",
        // The classified CODE. Never Meta's own message.
        detail: { stage: "verify", code: result.classified.code },
      });

      const refreshed = await findMetaConnection(workspace._id);
      return NextResponse.json({
        verified: false,
        // OUR sentence, from the closed classification.
        reason: result.classified.message,
        requiresReconnect: result.classified.requiresReconnect,
        connection: refreshed ? toPublicMetaConnection(refreshed) : null,
        view: refreshed ? describeMetaConnection(toPublicMetaConnection(refreshed)) : null,
      });
    }

    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "connection.status_changed",
      outcome: "success",
      platform: "meta",
      detail: {
        stage: "verify",
        grantedScopes: result.scopes,
        sufficient: result.sufficient,
        missingScopes: result.missingScopes,
      },
    });

    const refreshed = await findMetaConnection(workspace._id);
    return NextResponse.json({
      verified: true,
      sufficient: result.sufficient,
      missingScopes: result.missingScopes,
      connection: refreshed ? toPublicMetaConnection(refreshed) : null,
      view: refreshed ? describeMetaConnection(toPublicMetaConnection(refreshed)) : null,
    });
  }
}
