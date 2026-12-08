import { NextResponse } from "next/server";
import { z } from "zod";
import { requireWorkspace } from "@/lib/workspace/access";
import { recordOAuthFlow } from "@/lib/db/repo/oauth-flows";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { findGoogleConnection } from "@/lib/db/repo/connections";
import { beginOAuthFlow } from "@/lib/oauth/start";
import { createPkcePair } from "@/lib/oauth/pkce";
import { loadOAuthStateSecret } from "@/lib/oauth/session-secret";
import { checkConfiguredRedirectUri } from "@/lib/oauth/redirect-uri";
import {
  GOOGLE_ADS_SCOPES,
  GOOGLE_MERCHANT_SCOPES,
  ScopeViolationError,
} from "@/lib/oauth/scopes";
import { buildGoogleAuthUrl, loadGoogleOAuthApp } from "@/lib/google-ads/oauth";

// Ported from the SaaS `app/api/workspaces/[id]/connections/google/start/route.ts` (Phase 6). Changes forced by
// S3/S6 only unless noted: the workspace comes from the verified session (`requireWorkspace`)
// and audit/provenance user ids are the Shopify staff `sub`.
//
// CHANGED FOR S7: the response is `{ launchUrl }` — a 60-second, single-use URL on the
// redirect URI's origin that the embedded app opens with `open(url, "_top")` — instead of
// the Google URL itself. The state is bound to the verified shop, and the Google URL is
// kept on the flow row for /oauth/launch (lib/oauth/launch.ts). Every refusal before that
// point is unchanged.

const bodySchema = z.object({
  flow: z.enum(["google_ads", "google_merchant"]).default("google_ads"),
  /** Re-authenticate: show Google's account chooser before consent. */
  chooseAccount: z.boolean().optional(),
});

/**
 * Begin a Google consent.
 *
 * ONE ROUTE FOR BOTH FLOWS, because both produce a signed state, a PKCE pair
 * and a flow row through the same refusals — splitting them would mean two
 * copies of that. WHICH flow it is lives in the signed state, and the callback
 * refuses a state whose flow does not match what it is completing.
 *
 * The response is a URL for the client to navigate to rather than a 302: a
 * fetch that follows a redirect to accounts.google.com cannot be handled in
 * JavaScript, and the caller needs to be able to show an error instead.
 */
export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const userId = auth.session.staffUserId;

  {
    const workspace = auth.workspace;

    const parsed = bodySchema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) {
      return NextResponse.json({ error: "Unknown connection type." }, { status: 400 });
    }
    const flow = parsed.data.flow;

    // MERCHANT ACCESS IS INCREMENTAL, never a standalone connection: it is an
    // additional permission on top of a working Google Ads connection
    // (decision D3). Refusing here keeps that architecture true at the entry
    // point rather than only in the UI.
    if (flow === "google_merchant") {
      const existing = await findGoogleConnection(workspace._id);
      if (!existing || !existing.refreshTokenEnc || existing.status !== "connected") {
        return NextResponse.json(
          {
            error:
              "Connect Google Ads first. Product-feed access is a separate permission " +
              "granted on top of an existing connection.",
          },
          { status: 409 },
        );
      }
    }

    // Configuration is validated BEFORE a user is sent anywhere, so a
    // misconfiguration fails here rather than at Google's consent screen.
    const redirect = checkConfiguredRedirectUri(process.env.GOOGLE_OAUTH_REDIRECT_URI);
    if (!redirect.ok) {
      console.error(`[oauth] refusing to start: ${redirect.code}`);
      return NextResponse.json({ error: redirect.message }, { status: 500 });
    }

    let app;
    try {
      app = loadGoogleOAuthApp();
    } catch (err) {
      // The message names the missing variables, never a value.
      console.error("[oauth] not configured");
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Google OAuth is not configured." },
        { status: 500 },
      );
    }

    const scopes = flow === "google_ads" ? GOOGLE_ADS_SCOPES : GOOGLE_MERCHANT_SCOPES;

    const pkce = createPkcePair();

    // The Google URL is built FIRST (it throws before anything is stored if an identity
    // scope ever reached this list), then the flow row is written, then the launch URL
    // is handed out. If the row failed, there is no launch URL and nobody reaches Google
    // with a nonce that cannot be claimed.
    let launchUrl: string;
    try {
      ({ launchUrl } = await beginOAuthFlow(
        {
          workspaceId: workspace._id,
          shop: workspace.shopDomain,
          userId,
          flow,
          redirectUri: redirect.uri,
          requestedScopes: scopes,
          codeVerifier: pkce.verifier,
          buildAuthUrl: (state) =>
            buildGoogleAuthUrl({
              app,
              scopes,
              state,
              codeChallenge: pkce.challenge,
              selectAccount: parsed.data.chooseAccount === true,
            }),
          secret: loadOAuthStateSecret(),
          now: Date.now(),
        },
        recordOAuthFlow,
      ));
    } catch (err) {
      if (err instanceof ScopeViolationError) {
        console.error(`[oauth] scope violation refused: ${err.offending.join(", ")}`);
        return NextResponse.json(
          { error: "This connection requested permissions it is not allowed to request." },
          { status: 500 },
        );
      }
      throw err;
    }

    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "connection.connect_started",
      outcome: "success",
      platform: "google",
      // Records WHAT was requested. No state, no nonce, no verifier.
      detail: { flow, requestedScopes: [...scopes], chooseAccount: parsed.data.chooseAccount === true },
    });

    return NextResponse.json({ launchUrl, flow, requestedScopes: scopes });
  }
}
