import { classifyMetaError, type ClassifiedMetaError } from "./error-details";
import { metaScopeParam, META_REQUIRED_SCOPES } from "./scopes";

// ─────────────────────────────────────────────────────────────────────────────
// THE META OAUTH TRANSPORT. **THIS FILE LOGS NOTHING. NOT ONCE.**
//
// Its request bodies carry the app secret and its responses carry access
// tokens, so a single well-meaning diagnostic here would put both in a log
// aggregator forever. The same rule `lib/google-ads/oauth.ts` follows, asserted
// by the same static test — and that test strips comments first, because Step 3
// learned that a header explaining the rule otherwise trips it.
//
// ── HOW META DIFFERS FROM GOOGLE, WHICH SHAPES EVERYTHING BELOW ──
//
// **There is no refresh token.** Google gives a long-lived refresh token and a
// short-lived access token minted from it on demand; the stored credential is
// never itself usable against the API. Meta gives ONE long-lived access token
// (~60 days) which IS the credential and IS what calls the API. Consequences,
// each handled here or in credentials.ts:
//
//   · the code exchange returns a SHORT-lived token (~1-2 hours) which must be
//     exchanged AGAIN for the long-lived one. Skipping the second exchange
//     produces a connection that works for an hour and then dies — the exact
//     silent-failure class v1 §3.3 warns about;
//   · the stored token has an EXPIRY, so `tokenExpiresAt` is a real field and a
//     connection can be reported as expiring rather than only as broken;
//   · there is nothing to "refresh", so `withMetaAccessToken` hands out the
//     stored token itself. The boundary is therefore stricter, not looser: the
//     value it decrypts is live credential material, where Google's was not.
//
// **`appsecret_proof` is sent on every authenticated call.** An HMAC of the
// access token keyed by the app secret. Meta can require it per-app, and with
// it a stolen access token is unusable without the app secret as well. It costs
// one hash and closes the "token alone is enough" hole, so it is unconditional
// rather than an option.
// ─────────────────────────────────────────────────────────────────────────────

import { createHmac } from "node:crypto";

export interface MetaOAuthAppConfig {
  appId: string;
  appSecret: string;
  redirectUri: string;
  apiVersion: string;
}

/**
 * THIS APPLICATION'S OWN CALLBACK PATH.
 *
 * A CONSTANT, and `checkConfiguredRedirectUri` refuses a configured value whose
 * path differs. The Meta app credentials are shared with another deployment
 * whose callback is `/api/meta/callback`; a value inherited from it would send
 * every merchant's authorization code to that application instead — which
 * succeeds, silently, in the wrong place. This is the check that stops it.
 */
export const META_CALLBACK_PATH = "/api/oauth/meta/callback";

/** Default only if `META_API_VERSION` is unset. Register item V8's neighbour. */
export const DEFAULT_META_API_VERSION = "v23.0";

export function metaApiVersion(): string {
  const raw = process.env.META_API_VERSION?.trim();
  return raw && /^v\d+\.\d+$/.test(raw) ? raw : DEFAULT_META_API_VERSION;
}

/**
 * The app-level configuration. ONE READER, so a missing variable produces one
 * message naming what is missing rather than four different failures.
 *
 * These identify OUR APPLICATION to Meta. They are not any merchant's
 * credentials — that distinction is why they legitimately live in `.env` at all
 * (CLAUDE.md, Environment & database safety).
 */
export function loadMetaOAuthApp(): MetaOAuthAppConfig {
  const appId = process.env.META_APP_ID?.trim();
  const appSecret = process.env.META_APP_SECRET?.trim();
  const redirectUri = process.env.META_OAUTH_REDIRECT_URI?.trim();

  const missing: string[] = [];
  if (!appId) missing.push("META_APP_ID");
  if (!appSecret) missing.push("META_APP_SECRET");
  if (!redirectUri) missing.push("META_OAUTH_REDIRECT_URI");

  if (missing.length > 0) {
    // The NAMES of what is missing. Never a value, not even a length.
    throw new Error(
      `Meta is not configured for this environment: ${missing.join(", ")} ${
        missing.length === 1 ? "is" : "are"
      } unset. No Meta request was made.`,
    );
  }

  return {
    appId: appId as string,
    appSecret: appSecret as string,
    redirectUri: redirectUri as string,
    apiVersion: metaApiVersion(),
  };
}

function graphBase(apiVersion: string): string {
  return `https://graph.facebook.com/${apiVersion}`;
}

/**
 * `appsecret_proof` — HMAC-SHA256 of the access token, keyed by the app secret.
 *
 * Exported so `lib/meta-ads/api.ts` computes it the same way. The app secret is
 * the KEY, never the message, so the proof reveals nothing about it.
 */
export function appSecretProof(accessToken: string, appSecret: string): string {
  return createHmac("sha256", appSecret).update(accessToken).digest("hex");
}

// ── the authorization URL ───────────────────────────────────────────────────

export interface BuildMetaAuthUrlInput {
  app: MetaOAuthAppConfig;
  /** The signed, workspace-bound state from lib/oauth/state.ts. */
  state: string;
  scopes?: readonly string[];
}

/**
 * Where to send the merchant.
 *
 * `assertNoIdentityScopes` runs INSIDE `metaScopeParam`, so it runs before a URL
 * exists — the guard cannot be bypassed by a caller assembling its own list.
 *
 * `auth_type=rerequest` is deliberate. Meta's default silently re-approves a
 * previously-granted set, so a merchant who declined `pages_show_list` the first
 * time would never be asked again and "reconnect" would return the same
 * insufficient grant forever. `rerequest` re-presents the declined permissions —
 * the same reasoning as D20's `prompt=consent` on the Google side.
 */
export function buildMetaAuthUrl(input: BuildMetaAuthUrlInput): string {
  const url = new URL(`https://www.facebook.com/${input.app.apiVersion}/dialog/oauth`);
  url.searchParams.set("client_id", input.app.appId);
  url.searchParams.set("redirect_uri", input.app.redirectUri);
  url.searchParams.set("state", input.state);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", metaScopeParam(input.scopes ?? META_REQUIRED_SCOPES));
  url.searchParams.set("auth_type", "rerequest");
  return url.toString();
}

// ── the two-step token exchange ─────────────────────────────────────────────

export type MetaTokenFailureCode =
  | "exchange_failed"
  | "long_lived_exchange_failed"
  | "no_token_returned"
  | "network";

export interface MetaTokenSuccess {
  ok: true;
  accessToken: string;
  /** Seconds from now, when Meta reports one. Null when it does not. */
  expiresInSeconds: number | null;
}

export interface MetaTokenFailure {
  ok: false;
  code: MetaTokenFailureCode;
  classified: ClassifiedMetaError;
}

export type MetaTokenResult = MetaTokenSuccess | MetaTokenFailure;

/**
 * Authorization code → LONG-LIVED access token, in the two steps Meta requires.
 *
 * BOTH STEPS OR NEITHER. The first exchange yields a token valid for an hour or
 * two; storing it would produce a connection that works during the merchant's
 * session and is dead by the next cron run, with nothing in the app to explain
 * why. So a failure of the second exchange fails the whole connect rather than
 * falling back to the short-lived token.
 */
export async function exchangeCodeForLongLivedToken(input: {
  app: MetaOAuthAppConfig;
  code: string;
}): Promise<MetaTokenResult> {
  const shortLived = await requestToken(input.app, {
    client_id: input.app.appId,
    client_secret: input.app.appSecret,
    redirect_uri: input.app.redirectUri,
    code: input.code,
  });

  if (!shortLived.ok) {
    return { ok: false, code: "exchange_failed", classified: shortLived.classified };
  }

  const longLived = await requestToken(input.app, {
    grant_type: "fb_exchange_token",
    client_id: input.app.appId,
    client_secret: input.app.appSecret,
    fb_exchange_token: shortLived.accessToken,
  });

  if (!longLived.ok) {
    return {
      ok: false,
      code: "long_lived_exchange_failed",
      classified: longLived.classified,
    };
  }

  return longLived;
}

/**
 * One `GET /oauth/access_token`.
 *
 * PARAMETERS GO IN THE QUERY STRING because that is the only form Meta's token
 * endpoint accepts — which means the app secret is in a URL. It is therefore
 * never logged, never attached to an error, and the URL object is not returned.
 */
async function requestToken(
  app: MetaOAuthAppConfig,
  params: Record<string, string>,
): Promise<MetaTokenResult> {
  const url = new URL(`${graphBase(app.apiVersion)}/oauth/access_token`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

  let payload: unknown;
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    payload = await response.json().catch(() => null);

    if (!response.ok) {
      return {
        ok: false,
        code: "exchange_failed",
        // The body is classified and DISCARDED. Meta's token-endpoint errors
        // echo request parameters, which here include the app secret.
        classified: classifyMetaError(payload ?? { status: response.status }),
      };
    }
  } catch (err) {
    return { ok: false, code: "network", classified: classifyMetaError(err) };
  }

  const body = payload as { access_token?: unknown; expires_in?: unknown } | null;
  const accessToken = typeof body?.access_token === "string" ? body.access_token : null;

  if (accessToken === null || accessToken.length === 0) {
    return {
      ok: false,
      code: "no_token_returned",
      classified: classifyMetaError(payload),
    };
  }

  const expiresIn =
    typeof body?.expires_in === "number" && Number.isFinite(body.expires_in)
      ? body.expires_in
      : null;

  return { ok: true, accessToken, expiresInSeconds: expiresIn };
}

// ── inspection and revocation ───────────────────────────────────────────────

export interface TokenInspection {
  ok: true;
  /** Granted scopes AS META REPORTS THEM. Recorded, never assumed. */
  scopes: string[];
  /** Epoch seconds, or null for a token Meta reports as non-expiring. */
  expiresAt: number | null;
  valid: boolean;
}

export type TokenInspectionResult = TokenInspection | MetaTokenFailure;

/**
 * `GET /debug_token` — what this token actually permits.
 *
 * THE ONLY HONEST SOURCE OF THE GRANTED SCOPE LIST. The token exchange does not
 * return one, and Meta lets a user untick individual permissions on the consent
 * screen, so the requested list is not the granted list. Recording the
 * requested set would claim an authorization the connection may not have, and
 * the campaign path would then fail at its first mutate with no explanation.
 *
 * Uses an APP access token (`{app-id}|{app-secret}`) as the inspector, which is
 * what Meta requires here. That composite is a credential and is built inline,
 * never stored, never returned.
 */
export async function inspectToken(input: {
  app: MetaOAuthAppConfig;
  accessToken: string;
}): Promise<TokenInspectionResult> {
  const url = new URL(`${graphBase(input.app.apiVersion)}/debug_token`);
  url.searchParams.set("input_token", input.accessToken);
  url.searchParams.set("access_token", `${input.app.appId}|${input.app.appSecret}`);

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    const payload = await response.json().catch(() => null);

    if (!response.ok) {
      return {
        ok: false,
        code: "exchange_failed",
        classified: classifyMetaError(payload ?? { status: response.status }),
      };
    }

    const data = (payload as { data?: Record<string, unknown> } | null)?.data;
    if (!data) {
      return { ok: false, code: "no_token_returned", classified: classifyMetaError(payload) };
    }

    const scopes = Array.isArray(data.scopes)
      ? data.scopes.filter((scope): scope is string => typeof scope === "string")
      : [];
    const expiresAtRaw = data.expires_at;
    // Meta reports `0` for a token that does not expire. Treating that as an
    // epoch would date the connection to 1970 and report it as long expired.
    const expiresAt =
      typeof expiresAtRaw === "number" && expiresAtRaw > 0 ? expiresAtRaw : null;

    return { ok: true, scopes, expiresAt, valid: data.is_valid === true };
  } catch (err) {
    return { ok: false, code: "network", classified: classifyMetaError(err) };
  }
}

/**
 * Ask Meta to revoke this app's access. **BEST EFFORT BY DESIGN.**
 *
 * `DELETE /me/permissions` revokes every permission this app holds for that
 * user. The caller destroys the local copy regardless of the result: if Meta is
 * unreachable, the correct outcome is still that we no longer hold the
 * credential. Same contract as the Google side.
 */
export async function revokeMetaToken(input: {
  app: MetaOAuthAppConfig;
  accessToken: string;
}): Promise<{ revoked: boolean }> {
  const url = new URL(`${graphBase(input.app.apiVersion)}/me/permissions`);
  url.searchParams.set("access_token", input.accessToken);
  url.searchParams.set(
    "appsecret_proof",
    appSecretProof(input.accessToken, input.app.appSecret),
  );

  try {
    const response = await fetch(url, {
      method: "DELETE",
      signal: AbortSignal.timeout(15_000),
    });
    return { revoked: response.ok };
  } catch {
    // Nothing is logged and nothing is thrown: an unreachable Meta must not
    // stop the local destruction the caller is about to perform.
    return { revoked: false };
  }
}
