import {
  assertNoIdentityScopes,
  evaluateGrantedScopes,
  type ScopeOutcome,
} from "../oauth/scopes";

// ─────────────────────────────────────────────────────────────────────────────
// Google's OAuth 2.0 endpoints. Plain `fetch` — no SDK, because the three calls
// this needs are form posts and pulling a library in would drag its transitive
// tree into route bundles for no benefit.
//
// NOTHING IN THIS MODULE LOGS. Every function returns a discriminated result
// and the CALLER decides what to record — and the caller records a classified
// code, never a payload. A token endpoint's request body contains the client
// secret and its response contains a refresh token; a single well-meaning
// `console.error(response)` here would put both in a log aggregator forever.
//
// ─── THE ONE DELIBERATE DIVERGENCE FROM GOOGLE'S CONVENIENCE PATTERN ────────
//
// `include_granted_scopes` IS NOT USED. Google's "incremental authorization"
// pattern sets it so a second consent returns ONE token carrying both the old
// and new scopes. This project instead keeps TWO INDEPENDENT TOKENS — an
// `adwords` one and a `content` one — because:
//
//   · the model has two separate encrypted fields, and one merged token would
//     make `merchantRefreshTokenEnc` a copy of `refreshTokenEnc` rather than a
//     separate authorization;
//   · requirement 12 / spec §3.3.4: a reconnect must never SILENTLY MERGE
//     scopes, and a merged token is precisely a silent merge performed by
//     Google on our behalf;
//   · disconnecting Merchant Center should not revoke Google Ads access. With
//     one merged token it necessarily would.
//
// The cost is one extra consent screen for a Workspace that wants Shopping.
// That is the correct trade for keeping the two authorizations separable.
// ─────────────────────────────────────────────────────────────────────────────

const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";

export interface GoogleOAuthAppConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

/**
 * Read the APPLICATION's Google identity from the environment.
 *
 * These identify OUR APP to Google. They are not any merchant's credentials —
 * that distinction is the whole of spec §3.2.5, and it is why this function
 * exists rather than routes reading `process.env` directly.
 */
export function loadGoogleOAuthApp(): GoogleOAuthAppConfig {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim();
  const redirectUri = process.env.GOOGLE_OAUTH_REDIRECT_URI?.trim();

  const missing = [
    !clientId && "GOOGLE_OAUTH_CLIENT_ID",
    !clientSecret && "GOOGLE_OAUTH_CLIENT_SECRET",
    !redirectUri && "GOOGLE_OAUTH_REDIRECT_URI",
  ].filter(Boolean) as string[];

  if (missing.length > 0) {
    // Names the variables, never a value.
    throw new Error(
      `Google OAuth is not configured. Missing: ${missing.join(", ")}. These identify ` +
        "this application to Google and are not any merchant's credentials.",
    );
  }

  return {
    clientId: clientId as string,
    clientSecret: clientSecret as string,
    redirectUri: redirectUri as string,
  };
}

export interface BuildAuthUrlInput {
  app: GoogleOAuthAppConfig;
  scopes: readonly string[];
  state: string;
  codeChallenge: string;
  /** Optional; Google prefills the consent account chooser with it. */
  loginHint?: string;
  /**
   * Show Google's account chooser BEFORE the consent screen. Used when a merchant
   * re-authenticates: `prompt=consent` alone makes Google reuse whichever account
   * the browser is signed in to, so someone who connected the wrong Google
   * account could never pick another one.
   */
  selectAccount?: boolean;
}

/**
 * Build the authorization URL.
 *
 * `assertNoIdentityScopes` runs FIRST, before a URL exists, so an identity
 * scope can never reach a consent screen.
 *
 * `access_type=offline` + `prompt=consent` together are what guarantee a
 * refresh token comes back. Without `prompt=consent`, a second authorization
 * for an already-granted scope returns an access token and NO refresh token —
 * which would make "reconnect" silently produce a connection that dies at the
 * first cron run. Since a reconnect is defined as a full re-consent
 * (requirement 12), forcing the screen is the correct behaviour rather than a
 * user-experience compromise.
 */
export function buildGoogleAuthUrl(input: BuildAuthUrlInput): string {
  assertNoIdentityScopes(input.scopes);

  const params = new URLSearchParams({
    client_id: input.app.clientId,
    redirect_uri: input.app.redirectUri,
    response_type: "code",
    scope: input.scopes.join(" "),
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: "S256",
    access_type: "offline",
    // `consent` is ALWAYS present (it is what guarantees the refresh token);
    // `select_account` is only ever added to it, never a replacement.
    prompt: input.selectAccount ? "select_account consent" : "consent",
    // include_granted_scopes is deliberately ABSENT — see the header.
  });

  if (input.loginHint) params.set("login_hint", input.loginHint);

  return `${AUTH_ENDPOINT}?${params.toString()}`;
}

export type TokenExchangeFailureCode =
  | "invalid_grant"
  | "invalid_client"
  | "unauthorized_client"
  | "invalid_request"
  | "network"
  | "no_refresh_token"
  | "insufficient_scope"
  | "unknown";

export interface TokenExchangeSuccess {
  ok: true;
  /** The durable credential. Encrypted by the caller before it is stored. */
  refreshToken: string;
  /** TRANSIENT. Never persisted. */
  accessToken: string;
  expiresInSeconds: number;
  scopes: ScopeOutcome;
}

export interface TokenExchangeFailure {
  ok: false;
  code: TokenExchangeFailureCode;
  /** Safe to show a user. Derived from Google's error CODE, never its payload. */
  message: string;
}

export type TokenExchangeResult = TokenExchangeSuccess | TokenExchangeFailure;

/**
 * Exchange an authorization code for tokens.
 *
 * `redirectUri` is passed in rather than read from the config, because it must
 * be the value that was sent in the AUTHORIZATION request — which is stored on
 * the flow row. Re-reading the environment here would silently break every
 * in-flight flow the moment that variable changed.
 */
export async function exchangeCodeForTokens(input: {
  app: GoogleOAuthAppConfig;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  requestedScopes: readonly string[];
}): Promise<TokenExchangeResult> {
  let response: Response;
  try {
    response = await fetch(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: input.app.clientId,
        client_secret: input.app.clientSecret,
        code: input.code,
        code_verifier: input.codeVerifier,
        grant_type: "authorization_code",
        redirect_uri: input.redirectUri,
      }),
    });
  } catch {
    return {
      ok: false,
      code: "network",
      message: "Could not reach Google to complete the connection. Try again.",
    };
  }

  const body = (await response.json().catch(() => null)) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    error?: string;
  } | null;

  if (!response.ok || !body?.access_token) {
    return classifyTokenError(body?.error);
  }

  // Scopes AS GRANTED, evaluated against what was requested.
  const scopes = evaluateGrantedScopes(input.requestedScopes, body.scope);

  if (!scopes.sufficient) {
    return {
      ok: false,
      code: "insufficient_scope",
      message:
        "The permissions needed were not granted. Connect again and approve the " +
        "requested access.",
    };
  }

  if (!body.refresh_token) {
    // With access_type=offline and prompt=consent this should not happen. If it
    // does, storing the connection anyway would produce one that works until
    // the access token expires and then fails inside a cron with no user
    // present — so it is refused here instead.
    return {
      ok: false,
      code: "no_refresh_token",
      message:
        "Google did not return the long-lived permission this connection needs. " +
        "Connect again and approve access when prompted.",
    };
  }

  return {
    ok: true,
    refreshToken: body.refresh_token,
    accessToken: body.access_token,
    expiresInSeconds: typeof body.expires_in === "number" ? body.expires_in : 3600,
    scopes,
  };
}

export interface AccessTokenSuccess {
  ok: true;
  /** TRANSIENT. Held in a local for one call and never written anywhere. */
  accessToken: string;
  expiresInSeconds: number;
  scopes: string[];
}

export type AccessTokenResult = AccessTokenSuccess | TokenExchangeFailure;

/** Mint a short-lived access token from a refresh token. */
export async function refreshAccessToken(input: {
  app: GoogleOAuthAppConfig;
  refreshToken: string;
}): Promise<AccessTokenResult> {
  let response: Response;
  try {
    response = await fetch(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: input.app.clientId,
        client_secret: input.app.clientSecret,
        refresh_token: input.refreshToken,
        grant_type: "refresh_token",
      }),
    });
  } catch {
    return { ok: false, code: "network", message: "Could not reach Google." };
  }

  const body = (await response.json().catch(() => null)) as {
    access_token?: string;
    expires_in?: number;
    scope?: string;
    error?: string;
  } | null;

  if (!response.ok || !body?.access_token) {
    return classifyTokenError(body?.error);
  }

  return {
    ok: true,
    accessToken: body.access_token,
    expiresInSeconds: typeof body.expires_in === "number" ? body.expires_in : 3600,
    scopes: (body.scope ?? "").split(/\s+/).filter(Boolean),
  };
}

/**
 * Ask Google to revoke a refresh token.
 *
 * BEST EFFORT, and the caller must not make local destruction conditional on
 * it. If Google is unreachable the right outcome is still that we no longer
 * hold the credential — spec §3.4's disconnect stage says exactly this.
 */
export async function revokeRefreshToken(input: {
  refreshToken: string;
}): Promise<{ revoked: boolean }> {
  try {
    const response = await fetch(REVOKE_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: input.refreshToken }),
    });
    // Google answers 200 on success and 400 for an already-invalid token, which
    // is also a fine outcome — the credential is not usable either way.
    return { revoked: response.ok || response.status === 400 };
  } catch {
    return { revoked: false };
  }
}

/**
 * Map Google's `error` CODE to our own closed set and a user-safe sentence.
 *
 * The payload is deliberately not inspected beyond this one field, and is never
 * returned or logged. `error_description` can echo request parameters.
 */
function classifyTokenError(error: string | undefined): TokenExchangeFailure {
  switch (error) {
    case "invalid_grant":
      return {
        ok: false,
        code: "invalid_grant",
        message:
          "Google rejected this connection — the permission was withdrawn or has " +
          "expired. Connect again.",
      };
    case "invalid_client":
      return {
        ok: false,
        code: "invalid_client",
        message:
          "This application's Google credentials were rejected. This is a server " +
          "configuration problem, not a problem with your account.",
      };
    case "unauthorized_client":
      // The stored refresh token was issued to a different OAuth client than the
      // one configured now (the client was replaced or deleted). Only a fresh
      // consent under the current client fixes it, so this is a reconnect.
      return {
        ok: false,
        code: "unauthorized_client",
        message:
          "This connection was made with an older Google app configuration and can " +
          "no longer be used. Reconnect to continue.",
      };
    case "invalid_request":
    case "unsupported_grant_type":
      return {
        ok: false,
        code: "invalid_request",
        message: "That connection attempt was not valid. Start again.",
      };
    default:
      return {
        ok: false,
        code: "unknown",
        message: "Google could not complete the connection. Try again.",
      };
  }
}
