import { claimOAuthNonce } from "@/lib/db/repo/oauth-flows";
import {
  upsertGoogleAdsCredential,
  upsertGoogleMerchantCredential,
  findGoogleConnection,
} from "@/lib/db/repo/connections";
import { findInstalledWorkspaceByShop } from "@/lib/db/repo/workspaces";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { loadOAuthStateSecret } from "@/lib/oauth/session-secret";
import { assertExactRedirectUri, checkConfiguredRedirectUri } from "@/lib/oauth/redirect-uri";
import { resolveScopesAfterReconnect } from "@/lib/oauth/scopes";
import { gateOAuthCallback, type CallbackStyle } from "@/lib/oauth/callback";
import { exchangeCodeForTokens, loadGoogleOAuthApp } from "@/lib/google-ads/oauth";
import { encryptGoogleRefreshToken } from "@/lib/google-ads/credentials";
import { loadShopifyAppConfig } from "@/lib/shopify-auth/app-config";

// ─────────────────────────────────────────────────────────────────────────────
// THE ONE REGISTERED GOOGLE REDIRECT URI, for both Google flows (Ads + Merchant).
//
// Ported from ../adpilot-saas/app/api/oauth/google/callback/route.ts (Phase 6).
// CHANGED FOR S7: this is a TOP-LEVEL request with no Shopify session token and no
// login cookie, so the SaaS steps 1–5 (session, state + user binding, workspace access,
// nonce claim) are replaced by `gateOAuthCallback` (lib/oauth/callback.ts): the state's
// signature/expiry/flow, the first-party launch cookie, the shop still installed, and the
// atomic nonce claim cross-checked on workspace + shop + flow. Step 6 (the redirect URI,
// byte-for-byte), the exchange, the scope handling, encryption and auditing are
// unchanged. Every outcome returns the merchant INTO the Shopify admin
// (`https://{shop}/admin/apps/{client_id}/app/...`), which reopens the app embedded.
//
// IT CARRIES NO WORKSPACE OR SHOP IN ITS PATH: the binding lives in the SIGNED STATE.
// A failure says "start again" and nothing more precise; only codes are logged.
// ─────────────────────────────────────────────────────────────────────────────

export const dynamic = "force-dynamic";

const STYLE: CallbackStyle = { param: "connect", invalid: "invalid", declined: () => "cancelled" };

function plain(status: number, message: string): Response {
  return new Response(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  let secret: string;
  let clientId: string;
  try {
    secret = loadOAuthStateSecret();
    clientId = loadShopifyAppConfig().apiKey;
  } catch {
    console.error("[oauth] google callback: app not configured");
    return plain(503, "AutoAds AI is not fully configured. Nothing was changed. Open AutoAds AI from your Shopify admin.");
  }

  // ── 1–5. state, launch cookie, installed shop, single-use nonce ─────────────
  const gate = await gateOAuthCallback(request, ["google_ads", "google_merchant"], STYLE, {
    secret,
    clientId,
    now: new Date(),
    findInstalledWorkspaceByShop,
    claimOAuthNonce,
  });
  if (!gate.ok) {
    // A CODE is logged, never the state, the code parameter or a cookie.
    console.warn(`[oauth] google callback refused: ${gate.code}`);
    return gate.response;
  }

  const { payload, storedFlow, finish } = gate;
  const { workspaceId, flow, userId } = payload;

  // ── 6. redirect URI, byte-for-byte ────────────────────────────────────────
  const configured = checkConfiguredRedirectUri(process.env.GOOGLE_OAUTH_REDIRECT_URI);
  if (!configured.ok) {
    console.error(`[oauth] callback with bad configuration: ${configured.code}`);
    return finish("/app/settings", { connect: "misconfigured" });
  }

  // The stored value is what was SENT in the authorization request. A variable that
  // changed while a flow was in flight is refused here with a clear outcome.
  const exact = assertExactRedirectUri(storedFlow.redirectUri, configured.uri);
  if (!exact.ok) {
    console.error("[oauth] stored redirect URI no longer matches the configured one");
    return finish("/app/settings", { connect: "misconfigured" });
  }

  // ── exchange ──────────────────────────────────────────────────────────────
  let app;
  try {
    app = loadGoogleOAuthApp();
  } catch {
    return finish("/app/settings", { connect: "misconfigured" });
  }

  const exchanged = await exchangeCodeForTokens({
    app,
    code: gate.code,
    codeVerifier: storedFlow.codeVerifier,
    redirectUri: storedFlow.redirectUri,
    requestedScopes: storedFlow.requestedScopes,
  });

  if (!exchanged.ok) {
    // A CODE is logged, never the payload.
    console.warn(`[oauth] token exchange failed: ${exchanged.code}`);
    await appendAuditLog({
      workspaceId,
      userId,
      action: "connection.connected",
      outcome: "failure",
      platform: "google",
      detail: { flow, failure: exchanged.code },
    });
    return finish("/app/settings", { connect: "failed", reason: exchanged.message });
  }

  const now = new Date();

  // What the PREVIOUS consent had, so a reconnect can report what was lost.
  const previous = await findGoogleConnection(workspaceId);

  if (flow === "google_ads") {
    // RECONNECT REPLACES, NEVER MERGES: the recorded scopes become exactly what this
    // consent granted, and anything lost is reported.
    const { scopes, lost } = resolveScopesAfterReconnect({
      previous: previous?.scopes ?? [],
      granted: exchanged.scopes.granted,
    });

    await upsertGoogleAdsCredential({
      workspaceId,
      refreshTokenEnc: encryptGoogleRefreshToken(exchanged.refreshToken, workspaceId, "refreshTokenEnc"),
      scopes,
      connectedByUserId: userId,
      now,
    });

    await appendAuditLog({
      workspaceId,
      userId,
      action: previous ? "connection.reconnected" : "connection.connected",
      outcome: "success",
      platform: "google",
      detail: {
        flow,
        grantedScopes: scopes,
        lostScopes: lost,
        // Reported so a wider-than-requested grant is never silent.
        unexpectedScopes: exchanged.scopes.unexpected,
      },
    });

    // The account picker is the next step, as in the SaaS.
    return finish("/app/connections/google", { connect: "granted" });
  }

  // flow === "google_merchant" — a SEPARATE credential in a separate field.
  await upsertGoogleMerchantCredential({
    workspaceId,
    merchantRefreshTokenEnc: encryptGoogleRefreshToken(exchanged.refreshToken, workspaceId, "merchantRefreshTokenEnc"),
    merchantScopes: exchanged.scopes.granted,
    now,
  });

  await appendAuditLog({
    workspaceId,
    userId,
    action: "connection.connected",
    outcome: "success",
    platform: "google",
    detail: {
      flow,
      grantedScopes: exchanged.scopes.granted,
      unexpectedScopes: exchanged.scopes.unexpected,
    },
  });

  return finish("/app/settings", { connect: "merchant_granted" });
}
