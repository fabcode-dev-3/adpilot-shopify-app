import {
  decryptCredential,
  encryptCredential,
  type CredentialEnvelope,
  type EnvelopeContext,
} from "../crypto/envelope";
import { loadGoogleOAuthApp, refreshAccessToken, revokeRefreshToken } from "./oauth";
import {
  findGoogleConnection,
  markGoogleAdsError,
  markGoogleAdsVerified,
  markGoogleMerchantError,
} from "../db/repo/connections";
import { classifyGoogleError, type ClassifiedGoogleError } from "./error-details";
import { GOOGLE_ADWORDS_SCOPE, GOOGLE_CONTENT_SCOPE } from "../oauth/scopes";

// ─────────────────────────────────────────────────────────────────────────────
// THE CREDENTIAL BOUNDARY.
//
// THIS IS THE ONLY MODULE IN THE PROJECT THAT DECRYPTS A GOOGLE CREDENTIAL.
// Nothing else imports `decryptCredential` for a Google field, and nothing
// outside this file ever holds a refresh token or an envelope.
//
// The shape that enforces it is `withGoogleAdsAccessToken(workspaceId, fn)`:
// the caller receives a SHORT-LIVED ACCESS TOKEN inside a callback and never
// gets the refresh token at all. There is no `getRefreshToken()` export,
// deliberately — an exported getter is how a token ends up in a log line, a
// queue payload or an error object six months later.
//
// The access token is transient: it exists in a local for the duration of one
// call, is not cached, is not stored, and is not returned to the caller after
// the callback resolves.
//
// AAD BINDING. Every decrypt passes `collection:workspaceId:field`, so a
// ciphertext copied from another Workspace's document fails authenticated
// decryption rather than working (decision D14). The tenancy invariant is
// cryptographic here, not merely reviewed.
// ─────────────────────────────────────────────────────────────────────────────

const COLLECTION = "google_ads_connections";

/**
 * Record a credential failure against the AUTHORIZATION that failed.
 *
 * The `content` grant failing used to be written to the Google Ads fields, so
 * an expired product-feed grant turned Google Ads itself to `error` — Search
 * campaigns blocked by a permission they do not use. Each grant now degrades
 * only its own state.
 */
function markCredentialError(
  field: GoogleCredentialField,
  input: Parameters<typeof markGoogleAdsError>[0],
): Promise<void> {
  return field === "refreshTokenEnc" ? markGoogleAdsError(input) : markGoogleMerchantError(input);
}

export type GoogleCredentialField = "refreshTokenEnc" | "merchantRefreshTokenEnc";

/** The AAD for a given Workspace's field. Exported only so the writers agree with the readers. */
export function googleEnvelopeContext(
  workspaceId: string,
  field: GoogleCredentialField,
): EnvelopeContext {
  return { collection: COLLECTION, workspaceId, field };
}

/** Encrypt a refresh token for storage. The only place a Google token is wrapped. */
export function encryptGoogleRefreshToken(
  plaintext: string,
  workspaceId: string,
  field: GoogleCredentialField,
): CredentialEnvelope {
  return encryptCredential(plaintext, googleEnvelopeContext(workspaceId, field));
}

export type CredentialFailureCode =
  | "no_connection"
  | "no_credential"
  | "decrypt_failed"
  | "token_refresh_failed";

export interface CredentialFailure {
  ok: false;
  code: CredentialFailureCode;
  classified: ClassifiedGoogleError;
}

/** What a caller is given: an access token and the account context, nothing more. */
export interface GoogleAdsCallContext {
  accessToken: string;
  customerId: string;
  loginCustomerId: string | null;
  grantedScopes: string[];
}

export type WithTokenResult<T> = { ok: true; value: T } | CredentialFailure;

/**
 * Run `fn` with a freshly-minted access token for this Workspace.
 *
 * `field` selects which authorization to use: the `adwords` credential for Ads
 * calls, the `content` one for Merchant calls. They are separate tokens
 * (decision D3) and using the wrong one produces a scope error rather than
 * silently working, which is the point of keeping them apart.
 *
 * On failure the connection is degraded per `classifyGoogleError` —
 * `requiresReconnect` decides whether `status` moves to `error`, so an outage
 * never presents as "you are disconnected".
 */
export async function withGoogleAccessToken<T>(
  workspaceId: string,
  field: GoogleCredentialField,
  fn: (ctx: GoogleAdsCallContext) => Promise<T>,
): Promise<WithTokenResult<T>> {
  const connection = await findGoogleConnection(workspaceId);

  if (!connection) {
    return {
      ok: false,
      code: "no_connection",
      classified: {
        code: "unknown",
        message: "No Google account is connected to this workspace.",
        requiresReconnect: false,
      },
    };
  }

  const envelope =
    field === "refreshTokenEnc"
      ? connection.refreshTokenEnc
      : connection.merchantRefreshTokenEnc;

  if (!envelope) {
    return {
      ok: false,
      code: "no_credential",
      classified: {
        code: "unknown",
        message:
          field === "refreshTokenEnc"
            ? "This workspace's Google connection has no stored permission. Reconnect it."
            : "Product-feed access has not been granted for this workspace.",
        requiresReconnect: field === "refreshTokenEnc",
      },
    };
  }

  // ── the one decryption in the project ──────────────────────────────────
  let refreshToken: string;
  try {
    refreshToken = decryptCredential(
      envelope as CredentialEnvelope,
      googleEnvelopeContext(workspaceId, field),
    );
  } catch {
    // The message from the envelope layer is deliberately identical for a wrong
    // key, a wrong AAD and tampering, and it is NOT propagated — only a code.
    await markCredentialError(field, {
      workspaceId,
      code: "unauthenticated",
      degradeStatus: true,
      now: new Date(),
    });
    return {
      ok: false,
      code: "decrypt_failed",
      classified: {
        code: "unauthenticated",
        message:
          "This workspace's stored Google permission could not be read. Reconnect the account.",
        requiresReconnect: true,
      },
    };
  }

  const app = loadGoogleOAuthApp();
  const minted = await refreshAccessToken({ app, refreshToken });

  if (!minted.ok) {
    const classified = classifyGoogleError({ code: minted.code });
    await markCredentialError(field, {
      workspaceId,
      code: classified.code,
      degradeStatus: classified.requiresReconnect,
      now: new Date(),
    });
    return { ok: false, code: "token_refresh_failed", classified };
  }

  try {
    const value = await fn({
      accessToken: minted.accessToken,
      customerId: connection.customerId,
      loginCustomerId: connection.loginCustomerId ?? null,
      grantedScopes: minted.scopes,
    });
    return { ok: true, value };
  } catch (err) {
    const classified = classifyGoogleError(err);
    await markCredentialError(field, {
      workspaceId,
      code: classified.code,
      degradeStatus: classified.requiresReconnect,
      now: new Date(),
    });
    return { ok: false, code: "token_refresh_failed", classified };
  }
  // `refreshToken` and `minted.accessToken` go out of scope here. Neither was
  // stored, cached, logged or returned.
}

/**
 * Prove a connection still works, and record it.
 *
 * The `verify` stage of the credential lifecycle (spec §3.4). Minting an access
 * token IS the proof — it is the operation a revoked or expired refresh token
 * fails — so this needs no Ads API call and therefore cannot be blocked by the
 * developer-token access level (register item V1).
 */
export async function verifyGoogleConnection(
  workspaceId: string,
  field: GoogleCredentialField = "refreshTokenEnc",
): Promise<{ ok: true; scopes: string[] } | CredentialFailure> {
  const result = await withGoogleAccessToken(workspaceId, field, async (ctx) => ctx.grantedScopes);

  if (!result.ok) return result;

  if (field === "refreshTokenEnc") {
    await markGoogleAdsVerified(workspaceId, new Date());
  }
  return { ok: true, scopes: result.value };
}

/** Which authorization a granted-scope list actually carries. */
export function describeGrantedAccess(scopes: readonly string[]): {
  ads: boolean;
  merchant: boolean;
} {
  return {
    ads: scopes.includes(GOOGLE_ADWORDS_SCOPE),
    merchant: scopes.includes(GOOGLE_CONTENT_SCOPE),
  };
}

/**
 * Ask Google to revoke this Workspace's stored credential.
 *
 * LIVES HERE, NOT IN THE ROUTE, and that is the point of the boundary. The
 * first version of the disconnect route called `decryptCredential` itself,
 * which made this module's own header ("the only module that decrypts a Google
 * credential") false — and a boundary that is documented but not true is worse
 * than none, because it stops people looking.
 *
 * BEST EFFORT BY DESIGN. The caller destroys the local copy regardless of what
 * this returns: if Google is unreachable, the correct outcome is still that we
 * no longer hold the credential. A decryption failure means the credential is
 * already unusable, so it reports `false` rather than throwing.
 *
 * The plaintext exists only as the argument to one call and is never assigned
 * to anything that outlives this function.
 */
export async function revokeGoogleCredentialAtProvider(
  workspaceId: string,
  field: GoogleCredentialField,
): Promise<{ revoked: boolean; reason: "revoked" | "no_credential" | "undecryptable" | "provider_refused" }> {
  const connection = await findGoogleConnection(workspaceId);
  if (!connection) return { revoked: false, reason: "no_credential" };

  const envelope =
    field === "refreshTokenEnc" ? connection.refreshTokenEnc : connection.merchantRefreshTokenEnc;

  if (!envelope) return { revoked: false, reason: "no_credential" };

  let plaintext: string;
  try {
    plaintext = decryptCredential(
      envelope as CredentialEnvelope,
      googleEnvelopeContext(workspaceId, field),
    );
  } catch {
    return { revoked: false, reason: "undecryptable" };
  }

  const result = await revokeRefreshToken({ refreshToken: plaintext });
  return {
    revoked: result.revoked,
    reason: result.revoked ? "revoked" : "provider_refused",
  };
}
