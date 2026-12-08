import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import {
  findGoogleConnection,
  revokeGoogleConnectionCredentials,
  revokeMerchantCredential,
} from "@/lib/db/repo/connections";
import { deleteOAuthFlowsForWorkspace } from "@/lib/db/repo/oauth-flows";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { revokeGoogleCredentialAtProvider } from "@/lib/google-ads/credentials";

// Ported from the SaaS `app/api/workspaces/[id]/connections/google/disconnect/route.ts` (Phase 6). Changes forced by
// S3/S6 only unless noted: the workspace comes from the verified session (`requireWorkspace`)
// and audit/provenance user ids are the Shopify staff `sub`.

const bodySchema = z.object({
  /**
   * `merchant` removes ONLY product-feed access and leaves Google Ads working.
   * That is possible precisely because the two are separate tokens rather than
   * one merged incremental-authorization token — see lib/google-ads/oauth.ts.
   */
  scope: z.enum(["all", "merchant"]).default("all"),
});

/**
 * Disconnect. Spec §3.4's disconnect stage.
 *
 * ORDER MATTERS AND IS DELIBERATE:
 *   1. best-effort provider revocation, while we still hold the token;
 *   2. LOCAL DESTRUCTION UNCONDITIONALLY.
 *
 * Local destruction is NOT conditional on step 1 succeeding. If Google is
 * unreachable the correct outcome is still that we no longer hold the
 * credential — making deletion depend on a network call would mean a provider
 * outage leaves a credential we were asked to destroy.
 *
 * THE CALLER MUST HAVE BEEN WARNED. A live campaign keeps serving and keeps
 * spending after its credentials are gone, and with the token destroyed this
 * app can no longer pause it. The response says so; the UI says so before the
 * click (spec §5.1).
 */
export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const userId = auth.session.staffUserId;

  {
    const workspace = auth.workspace;

    const parsed = bodySchema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) {
      return NextResponse.json({ error: "Unknown disconnect scope." }, { status: 400 });
    }
    const scope = parsed.data.scope;

    const connection = await findGoogleConnection(workspace._id);
    if (!connection) {
      return NextResponse.json(
        { error: "No Google account is connected to this workspace." },
        { status: 409 },
      );
    }

    // ── 1. best-effort provider revocation ────────────────────────────────
    // Delegated to the credential boundary. THIS ROUTE NEVER DECRYPTS: the
    // plaintext never exists in this file, so there is nothing here that could
    // reach a log, an error or a response. The first version of this route did
    // decrypt inline, which made lib/google-ads/credentials.ts's own header
    // false — a documented boundary that is not true is worse than none.
    const field = scope === "merchant" ? "merchantRefreshTokenEnc" : "refreshTokenEnc";
    const revocation = await revokeGoogleCredentialAtProvider(workspace._id, field);
    const providerRevoked = revocation.revoked;

    // ── 2. local destruction, unconditional ───────────────────────────────
    if (scope === "merchant") {
      await revokeMerchantCredential(workspace._id);
    } else {
      await revokeGoogleConnectionCredentials(workspace._id);
      // In-flight authorizations for this workspace are abandoned too — a
      // pending nonce for a connection that no longer exists has no purpose
      // and should not be claimable.
      await deleteOAuthFlowsForWorkspace(workspace._id);
    }

    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "connection.disconnected",
      outcome: "success",
      platform: "google",
      detail: { scope, providerRevoked, revocationReason: revocation.reason },
    });

    const after = await findGoogleConnection(workspace._id);

    return NextResponse.json({
      ok: true,
      scope,
      // Reported honestly: `false` means we destroyed our copy but could not
      // confirm Google revoked it. Not retained either way.
      providerRevoked,
      credentialRetained: false,
      note:
        scope === "merchant"
          ? "Product-feed access removed. Google Ads itself is unaffected — the two " +
            "permissions are stored separately."
          : "Google credentials destroyed and not retained. Any campaign that is " +
            "currently running continues to serve on Google Ads and can no longer be " +
            "managed from here — pause it in Google Ads if that is not wanted.",
      hasCredential: Boolean(after?.refreshTokenEnc),
      hasMerchantCredential: Boolean(after?.merchantRefreshTokenEnc),
    });
  }
}
