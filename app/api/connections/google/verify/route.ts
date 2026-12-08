import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { findGoogleConnection } from "@/lib/db/repo/connections";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { verifyGoogleConnection } from "@/lib/google-ads/credentials";
import { toPublicGoogleConnection } from "@/lib/workspace/serialize";

// Ported from the SaaS `app/api/workspaces/[id]/connections/google/verify/route.ts` (Phase 6). Changes forced by
// S3/S6 only unless noted: the workspace comes from the verified session (`requireWorkspace`)
// and audit/provenance user ids are the Shopify staff `sub`.

/**
 * The `verify` stage of the credential lifecycle (spec §3.4).
 *
 * Minting an access token IS the proof — it is the operation a revoked or
 * expired refresh token fails — so this needs NO Google Ads API call and cannot
 * be blocked by the developer-token access level (register item V1, still open).
 *
 * On failure the connection degrades per the classified code, and
 * `requiresReconnect` decides whether `status` moves to `error`. An outage
 * therefore never presents as "you are disconnected".
 */
export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const userId = auth.session.staffUserId;

  {
    const workspace = auth.workspace;

    const existing = await findGoogleConnection(workspace._id);
    if (!existing) {
      return NextResponse.json(
        { error: "No Google account is connected to this workspace." },
        { status: 409 },
      );
    }

    const result = await verifyGoogleConnection(workspace._id, "refreshTokenEnc");

    if (!result.ok) {
      await appendAuditLog({
        workspaceId: workspace._id,
        userId,
        action: "connection.status_changed",
        outcome: "failure",
        platform: "google",
        detail: { stage: "verify", code: result.classified.code },
      });

      const after = await findGoogleConnection(workspace._id);
      return NextResponse.json({
        verified: false,
        reason: result.classified.message,
        needsReconnect: result.classified.requiresReconnect,
        connection: after ? toPublicGoogleConnection(after) : null,
      });
    }

    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "connection.status_changed",
      outcome: "success",
      platform: "google",
      detail: { stage: "verify", grantedScopes: result.scopes },
    });

    const after = await findGoogleConnection(workspace._id);
    return NextResponse.json({
      verified: true,
      // Scopes AS REPORTED BY GOOGLE on this refresh, so a scope silently
      // withdrawn in the Google account surfaces here rather than at first use.
      scopes: result.scopes,
      connection: after ? toPublicGoogleConnection(after) : null,
    });
  }
}
