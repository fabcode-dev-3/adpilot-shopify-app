import type { OAuthFlowStateAttrs, WorkspaceAttrs } from "../db/models";
import type { ClaimResult } from "../db/repo/oauth-flows";
import { describeStateFailure, signedStateFields, verifyOAuthState, type OAuthFlow, type OAuthStatePayload } from "./state";
import { adminAppUrl, clearNonceCookieHeader, cookieMatchesNonce, nonceCookieName, readCookie } from "./launch";

// ─────────────────────────────────────────────────────────────────────────────
// THE GATE EVERY GOOGLE/META CALLBACK PASSES BEFORE IT EXCHANGES A CODE (S7, Phase 6).
//
// Replaces steps 1–5 of the SaaS callbacks, whose step 1 was "the signed-in session".
// A top-level callback here has no Shopify session token, so the checks are, in order:
//
//   1. the state's SIGNATURE, expiry and flow (lib/oauth/state.ts);
//   2. the FIRST-PARTY NONCE COOKIE set by /oauth/launch equals hash(state nonce) —
//      the browser finishing the flow is the one that started it;
//   3. the shop is STILL INSTALLED and still maps to the state's workspace — the state
//      is a 10-minute-old snapshot, and an uninstall in between must win;
//   4. the nonce, claimed ATOMICALLY (single use), and the stored flow's workspace, shop
//      and flow cross-checked against the state.
//
// Only after all four does the route exchange the code. Every outcome expires the
// cookie. Every refusal says "start again" and nothing more precise. The provider's
// own `error` (the merchant declined) is checked after the signature, so a decline
// returns the merchant to THEIR admin — never to a shop named by an unsigned value.
//
// DEPENDENCY-INJECTED so the order is testable without a database.
// ─────────────────────────────────────────────────────────────────────────────

export interface CallbackDeps {
  secret: string;
  /** This app's Shopify client id (SHOPIFY_API_KEY): the admin return URL needs it. */
  clientId: string;
  now: Date;
  findInstalledWorkspaceByShop: (shop: string) => Promise<WorkspaceAttrs | null>;
  claimOAuthNonce: (input: {
    nonce: string;
    expectWorkspaceId: string;
    expectShop: string;
    expectFlow: OAuthFlow;
    now: Date;
  }) => Promise<ClaimResult>;
}

/**
 * How a platform's callback reports itself in the return URL. Kept per platform so the
 * settings page reads the same query values the SaaS pages did (`connect=` for Google,
 * `meta=` for Meta).
 */
export interface CallbackStyle {
  param: "connect" | "meta";
  /** The value for every refusal. */
  invalid: string;
  /** The value for a provider `error` (the merchant declined, or the provider failed). */
  declined: (providerError: string) => string;
}

export type CallbackGate =
  | {
      ok: false;
      response: Response;
      /** A classified refusal code for the audit / log line. Never a value from the request. */
      code: string;
      /** The state's workspace, when the state's SIGNATURE verified; else null. */
      workspaceId: string | null;
      userId: string | null;
    }
  | {
      ok: true;
      code: string;
      payload: OAuthStatePayload;
      workspace: WorkspaceAttrs;
      storedFlow: OAuthFlowStateAttrs;
      /** Back into the admin at `appPath`, cookie expired. */
      finish: (appPath: string, params: Record<string, string>) => Response;
    };

function redirectResponse(location: string, cookies: string[]): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}

/**
 * The answer when there is no SIGNED shop to return to. Plain text, not a page: a
 * request that reaches this has no verified tenant, so no UI belongs to it.
 */
function plainRefusal(cookies: string[]): Response {
  const headers = new Headers({ "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(
    "This connection link is not valid. Open AutoAds AI from your Shopify admin and start the connection again from Settings.",
    { status: 400, headers },
  );
}

export async function gateOAuthCallback(
  request: Request,
  flows: readonly OAuthFlow[],
  style: CallbackStyle,
  deps: CallbackDeps,
): Promise<CallbackGate> {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const providerError = url.searchParams.get("error");
  const clearAll = flows.map((flow) => clearNonceCookieHeader(flow));

  // Only a state WE signed may choose where the merchant is sent.
  const signed = signedStateFields(state, deps.secret);
  if (!signed) {
    return { ok: false, code: "unsigned_state", workspaceId: null, userId: null, response: plainRefusal(clearAll) };
  }

  const back = (value: string, code: string, reason?: string): CallbackGate => ({
    ok: false,
    code,
    workspaceId: signed.workspaceId,
    userId: signed.userId,
    response: redirectResponse(
      adminAppUrl(signed.shop, deps.clientId, "/app/settings", {
        [style.param]: value,
        ...(reason ? { reason } : {}),
      }),
      clearAll,
    ),
  });

  // The merchant declining at the consent screen is an ordinary outcome, not a fault.
  if (providerError !== null) return back(style.declined(providerError), "provider_error");
  if (!code || !state) return back(style.invalid, "missing_code");

  // ── 1. state: signature, expiry, flow ──────────────────────────────────────
  const verified = verifyOAuthState(state, { secret: deps.secret, now: deps.now.getTime(), expectFlow: flows });
  if (!verified.ok) return back(style.invalid, `state_${verified.code}`, describeStateFailure(verified.code));
  const payload = verified.payload;

  // ── 2. the browser that finishes is the browser that started ───────────────
  const cookie = readCookie(request.headers.get("cookie"), nonceCookieName(payload.flow));
  if (!cookieMatchesNonce(cookie, payload.nonce)) {
    return back(
      style.invalid,
      "cookie_mismatch",
      "That connection was started in a different browser, or it has expired. Start again.",
    );
  }

  // ── 3. the shop is still installed, and is still this workspace ────────────
  const workspace = await deps.findInstalledWorkspaceByShop(payload.shop);
  if (!workspace || workspace._id !== payload.workspaceId) {
    return back(style.invalid, "workspace_gone");
  }

  // ── 4. the nonce, once ─────────────────────────────────────────────────────
  const claim = await deps.claimOAuthNonce({
    nonce: payload.nonce,
    expectWorkspaceId: payload.workspaceId,
    expectShop: payload.shop,
    expectFlow: payload.flow,
    now: deps.now,
  });
  if (!claim.ok) {
    return back(style.invalid, `claim_${claim.code}`, "That connection link has already been used. Start again.");
  }

  return {
    ok: true,
    code,
    payload,
    workspace,
    storedFlow: claim.flow,
    finish: (appPath, params) => redirectResponse(adminAppUrl(payload.shop, deps.clientId, appPath, params), clearAll),
  };
}
