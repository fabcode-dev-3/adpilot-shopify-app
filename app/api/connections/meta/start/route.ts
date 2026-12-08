import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/workspace/access";
import { recordOAuthFlow } from "@/lib/db/repo/oauth-flows";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { beginOAuthFlow } from "@/lib/oauth/start";
import { loadOAuthStateSecret } from "@/lib/oauth/session-secret";
import { checkConfiguredRedirectUri } from "@/lib/oauth/redirect-uri";
import { randomBytes } from "node:crypto";
import { META_REQUIRED_SCOPES, MetaScopeError } from "@/lib/meta-ads/scopes";
import {
  buildMetaAuthUrl,
  loadMetaOAuthApp,
  META_CALLBACK_PATH,
} from "@/lib/meta-ads/oauth";

// Ported from the SaaS `app/api/workspaces/[id]/connections/meta/start/route.ts` (Phase 6). Changes forced by
// S3/S6 only unless noted: the workspace comes from the verified session (`requireWorkspace`)
// and audit/provenance user ids are the Shopify staff `sub`.
//
// CHANGED FOR S7: the response is `{ launchUrl }` (a 60-second single-use URL on the
// redirect URI's origin, opened with `open(url, "_top")`), not the Meta URL. The state is
// bound to the verified shop. REMOVED: the SaaS "started on a different origin" refusal
// (`checkOAuthReturnOrigin`). It existed because the SaaS callback needed the login
// cookie of the host the flow started on; here the launch URL is built on the redirect
// URI's own origin, so the nonce cookie and the callback are always on the same host
// by construction, and the embedded app's origin plays no part.

/**
 * Begin a Meta consent.
 *
 * THE SAME FOUR REFUSALS AS THE GOOGLE START ROUTE, IN THE SAME ORDER, because
 * they are the ones that matter before a merchant leaves the app:
 *
 *   1. session — from the server, never the request;
 *   2. workspace access — through `assertWorkspaceAccess`;
 *   3. THE CONFIGURED REDIRECT URI — validated, including that its PATH is this
 *      application's own callback. The Meta app credentials are shared with a
 *      sibling deployment whose callback is `/api/meta/callback`; a value
 *      inherited from it would send this merchant's authorization code to that
 *      application, which SUCCEEDS somewhere else rather than failing here;
 *   4. identity scopes — refused inside `buildMetaAuthUrl` before a URL exists.
 *
 * NO PKCE. Meta's OAuth does not support it; the equivalent protections are the
 * signed workspace-bound state, the single-use nonce, and `appsecret_proof` on
 * every subsequent call. Stated because its absence next to the Google flow
 * would otherwise look like an omission.
 *
 * The response is a URL for the client to navigate to rather than a 302: a
 * fetch cannot follow a redirect to facebook.com, and the caller needs to be
 * able to render an error instead.
 */
export async function POST(request: Request) {
  const auth = await requireWorkspace(request);
  if (auth instanceof Response) return auth;
  const userId = auth.session.staffUserId;

  {
    const workspace = auth.workspace;

    let app;
    try {
      app = loadMetaOAuthApp();
    } catch (err) {
      // OUR configuration. Reported as 503, not 400: the caller did nothing
      // wrong. The message names the missing variables and no values.
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Meta is not configured." },
        { status: 503 },
      );
    }

    const redirect = checkConfiguredRedirectUri(app.redirectUri, {
      envName: "META_OAUTH_REDIRECT_URI",
      console: "Meta app dashboard (Facebook Login → Valid OAuth Redirect URIs)",
      requiredPath: META_CALLBACK_PATH,
    });
    if (!redirect.ok) {
      await appendAuditLog({
        workspaceId: workspace._id,
        userId,
        action: "connection.connect_started",
        outcome: "refused",
        platform: "meta",
        detail: { flow: "meta", failure: redirect.code },
      });
      return NextResponse.json({ error: redirect.message }, { status: 503 });
    }

    // The Meta URL is built FIRST (an identity scope throws before anything is stored),
    // then the flow row is written, then the launch URL is handed out.
    //
    // NO PKCE on Meta: `codeVerifier` is required by the model, so a fresh random value
    // is stored and never used. The equivalent protections are the signed shop-bound
    // state, the launch cookie, the single-use nonce and `appsecret_proof`.
    let launchUrl: string;
    try {
      ({ launchUrl } = await beginOAuthFlow(
        {
          workspaceId: workspace._id,
          shop: workspace.shopDomain,
          userId,
          flow: "meta",
          redirectUri: redirect.uri,
          requestedScopes: META_REQUIRED_SCOPES,
          codeVerifier: randomBytes(32).toString("base64url"),
          buildAuthUrl: (state) => buildMetaAuthUrl({ app: { ...app, redirectUri: redirect.uri }, state }),
          secret: loadOAuthStateSecret(),
          now: Date.now(),
        },
        recordOAuthFlow,
      ));
    } catch (err) {
      if (err instanceof MetaScopeError) {
        // An identity scope was requested. Refused before a URL existed.
        return NextResponse.json({ error: err.message }, { status: 500 });
      }
      throw err;
    }

    await appendAuditLog({
      workspaceId: workspace._id,
      userId,
      action: "connection.connect_started",
      outcome: "success",
      platform: "meta",
      detail: { flow: "meta", requestedScopes: [...META_REQUIRED_SCOPES] },
    });

    return NextResponse.json({ launchUrl });
  }
}
