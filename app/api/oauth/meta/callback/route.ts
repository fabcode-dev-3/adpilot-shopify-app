import { claimOAuthNonce } from "@/lib/db/repo/oauth-flows";
import { upsertMetaCredential } from "@/lib/db/repo/connections";
import { findInstalledWorkspaceByShop } from "@/lib/db/repo/workspaces";
import { appendAuditLog } from "@/lib/db/repo/audit";
import { loadOAuthStateSecret } from "@/lib/oauth/session-secret";
import { assertExactRedirectUri, checkConfiguredRedirectUri } from "@/lib/oauth/redirect-uri";
import { gateOAuthCallback, type CallbackStyle } from "@/lib/oauth/callback";
import { assessGrantedScopes } from "@/lib/meta-ads/scopes";
import {
  exchangeCodeForLongLivedToken,
  inspectToken,
  loadMetaOAuthApp,
  META_CALLBACK_PATH,
} from "@/lib/meta-ads/oauth";
import { encryptMetaAccessToken } from "@/lib/meta-ads/credentials";
import { loadShopifyAppConfig } from "@/lib/shopify-auth/app-config";

// ─────────────────────────────────────────────────────────────────────────────
// THIS PROJECT'S OWN META CALLBACK — `/api/oauth/meta/callback`.
//
// Ported from ../adpilot-saas/app/api/oauth/meta/callback/route.ts (Phase 6).
//
// A SEPARATE PATH FROM THE SIBLING DEPLOYMENT'S ON PURPOSE. The Meta app credentials
// are shared, and another consumer's callback is `/api/meta/callback`.
// `checkConfiguredRedirectUri`'s `requiredPath` refuses a configured value that points
// there. It carries NO WORKSPACE OR SHOP in its path: the binding is in the SIGNED STATE.
//
// CHANGED FOR S7: a top-level request with no Shopify session, so the SaaS steps 1–5
// (session, state + user binding, workspace access, nonce claim) are replaced by
// `gateOAuthCallback` (lib/oauth/callback.ts): state signature/expiry/flow, the
// first-party launch cookie, the shop still installed, and the atomic nonce claim
// cross-checked on workspace + shop + flow. Refusals are audited with their CODE, as in
// the SaaS. Steps 6–8 are unchanged:
//
//   6. the redirect URI, byte-for-byte against the configured value;
//   7. THE SECOND TOKEN EXCHANGE (short-lived → ~60-day token). Both or neither;
//   8. `debug_token`, TO LEARN THE GRANTED SCOPES — Meta's consent screen has
//      per-permission toggles, so the requested set is not the granted set.
//
// Every outcome returns the merchant INTO the Shopify admin, at Settings.
// ─────────────────────────────────────────────────────────────────────────────

export const dynamic = "force-dynamic";

// Meta reports a declined consent as `error=access_denied`. That is a USER CHOICE, not a
// failure, and it is not audited as one.
const STYLE: CallbackStyle = {
  param: "meta",
  invalid: "failed",
  declined: (error) => (error === "access_denied" ? "cancelled" : "failed"),
};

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
    console.error("[oauth] meta callback: app not configured");
    return plain(503, "AutoAds AI is not fully configured. Nothing was changed. Open AutoAds AI from your Shopify admin.");
  }

  // ── 1–5. state, launch cookie, installed shop, single-use nonce ─────────────
  const gate = await gateOAuthCallback(request, ["meta"], STYLE, {
    secret,
    clientId,
    now: new Date(),
    findInstalledWorkspaceByShop,
    claimOAuthNonce,
  });
  if (!gate.ok) {
    // Audited with the CODE only, as the SaaS did. A decline is a choice, not a refusal;
    // an unsigned state names no workspace we could attribute it to.
    if (gate.code !== "provider_error" && gate.workspaceId) {
      await appendAuditLog({
        workspaceId: gate.workspaceId,
        userId: gate.userId,
        action: "connection.connected",
        outcome: "refused",
        platform: "meta",
        detail: { flow: "meta", failure: gate.code },
      });
    }
    return gate.response;
  }

  const { payload, storedFlow, finish } = gate;
  const { workspaceId, userId } = payload;
  const claim = { flow: storedFlow };

  // ── 6. the redirect URI, byte-for-byte ──────────────────────────────────
  let app;
  try {
    app = loadMetaOAuthApp();
  } catch {
    return finish("/app/settings", { meta: "not_configured" });
  }

  const configured = checkConfiguredRedirectUri(app.redirectUri, {
    envName: "META_OAUTH_REDIRECT_URI",
    requiredPath: META_CALLBACK_PATH,
  });
  if (!configured.ok) return finish("/app/settings", { meta: "not_configured" });

  // The URI the flow was STARTED with, from the stored row — not re-read from the
  // environment, which would break every in-flight flow the moment it changed.
  const exact = assertExactRedirectUri(claim.flow.redirectUri, configured.uri, "META_OAUTH_REDIRECT_URI");
  if (!exact.ok) {
    await appendAuditLog({
      workspaceId,
      userId,
      action: "connection.connected",
      outcome: "refused",
      platform: "meta",
      detail: { flow: "meta", failure: "redirect_uri_mismatch" },
    });
    return finish("/app/settings", { meta: "failed" });
  }

  // ── 7. the TWO-STEP exchange. Both or neither. ──────────────────────────
  const exchanged = await exchangeCodeForLongLivedToken({
    app: { ...app, redirectUri: claim.flow.redirectUri },
    code: gate.code,
  });

  if (!exchanged.ok) {
    await appendAuditLog({
      workspaceId,
      userId,
      action: "connection.connected",
      outcome: "failure",
      platform: "meta",
      // The classified CODE and which STEP failed. No provider payload.
      detail: { flow: "meta", failure: exchanged.code, code: exchanged.classified.code },
    });
    return finish("/app/settings", { meta: "failed" });
  }

  // ── 8. the granted scopes, from Meta rather than from what we asked ─────
  const inspection = await inspectToken({ app, accessToken: exchanged.accessToken });

  // A FAILED INSPECTION DOES NOT FAIL THE CONNECT. The scope list is recorded as EMPTY,
  // which the state machine reports as `insufficient_scope` and a verify repairs. An
  // empty list is honest; the requested list would be a claim.
  const grantedScopes = inspection.ok ? inspection.scopes : [];
  const assessment = assessGrantedScopes(grantedScopes);

  const tokenExpiresAt =
    inspection.ok && inspection.expiresAt !== null
      ? new Date(inspection.expiresAt * 1000)
      : exchanged.expiresInSeconds !== null
        ? new Date(Date.now() + exchanged.expiresInSeconds * 1000)
        : null;

  const now = new Date();
  await upsertMetaCredential({
    workspaceId,
    accessTokenEnc: encryptMetaAccessToken(exchanged.accessToken, workspaceId),
    scopes: grantedScopes,
    tokenExpiresAt,
    connectedByUserId: userId,
    now,
  });

  await appendAuditLog({
    workspaceId,
    userId,
    action: "connection.connected",
    outcome: "success",
    platform: "meta",
    detail: {
      flow: "meta",
      // GRANTED, never requested.
      grantedScopes,
      sufficient: assessment.sufficient,
      missingScopes: assessment.missing,
      // A WIDER grant than asked for is surfaced and audited rather than accepted silently.
      unexpectedScopes: assessment.unexpected,
      scopesReadFromProvider: inspection.ok,
    },
  });

  // Back to Settings, where the Meta panel offers the asset picker next.
  return finish("/app/settings", {
    meta: assessment.sufficient ? "connected" : "insufficient_scope",
  });
}
