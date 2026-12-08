import {
  decryptCredential,
  encryptCredential,
  type CredentialEnvelope,
  type EnvelopeContext,
} from "../crypto/envelope";
import {
  loadMetaOAuthApp,
  inspectToken,
  revokeMetaToken,
  appSecretProof,
} from "./oauth";
import { classifyMetaError, type ClassifiedMetaError } from "./error-details";
import {
  findMetaConnection,
  markMetaError,
  markMetaVerified,
} from "../db/repo/connections";
import { assessGrantedScopes } from "./scopes";

// ─────────────────────────────────────────────────────────────────────────────
// THE META CREDENTIAL BOUNDARY.
//
// THIS IS THE ONLY MODULE IN THE PROJECT THAT DECRYPTS A META CREDENTIAL.
// Nothing else imports `decryptCredential` for a Meta field, and nothing
// outside this file ever holds a Meta access token or an envelope. A static
// test asserts exactly two files may call `decryptCredential` for Google, and
// this one is now the third name on that list — see the Step-3 lesson about a
// documented boundary that is not true being worse than none.
//
// ── WHY THIS BOUNDARY IS STRICTER THAN THE GOOGLE ONE, NOT LOOSER ──
//
// Google's stored credential is a REFRESH token: useless against the API on its
// own, and `withGoogleAccessToken` mints a short-lived access token from it and
// hands out only that. The refresh token never leaves this layer.
//
// **Meta has no refresh token.** The stored long-lived token IS the access
// token and IS what calls the Graph API. So the value this module decrypts is
// live credential material with ~60 days of validity, and there is no
// short-lived derivative to hand out instead. That changes what the callback
// shape is protecting:
//
//   · it still guarantees ONE code path resolves credentials (§3.6.1);
//   · it still guarantees no exported getter exists — `withMetaAccessToken`
//     hands the token into a callback and it is unreachable afterwards, which
//     is what stops it reaching a log line, a job payload or an error object;
//   · but the value in scope during that callback is the real credential, so
//     the callback must not persist it. `lib/meta-ads/api.ts` is the only
//     intended caller and it holds it for exactly one request.
//
// `appsecret_proof` IS ALWAYS PAIRED WITH IT. `withMetaAccessToken` hands the
// caller both, computed here, so a caller cannot use the token without the
// proof — and a stolen token is then unusable without the app secret too.
//
// AAD BINDING. Every decrypt passes `collection:workspaceId:field`, so a
// ciphertext copied from another Workspace's document fails authenticated
// decryption rather than working (decision D14). The tenancy invariant is
// cryptographic here, not merely reviewed.
// ─────────────────────────────────────────────────────────────────────────────

const COLLECTION = "meta_ads_connections";

export type MetaCredentialField = "accessTokenEnc";

/** The AAD for a Workspace's Meta field. Exported so writers agree with readers. */
export function metaEnvelopeContext(
  workspaceId: string,
  field: MetaCredentialField = "accessTokenEnc",
): EnvelopeContext {
  return { collection: COLLECTION, workspaceId, field };
}

/** Encrypt a long-lived token for storage. The only place a Meta token is wrapped. */
export function encryptMetaAccessToken(
  plaintext: string,
  workspaceId: string,
): CredentialEnvelope {
  return encryptCredential(plaintext, metaEnvelopeContext(workspaceId));
}

export type MetaCredentialFailureCode =
  | "no_connection"
  | "no_credential"
  | "decrypt_failed"
  | "not_configured"
  | "call_failed";

export interface MetaCredentialFailure {
  ok: false;
  code: MetaCredentialFailureCode;
  classified: ClassifiedMetaError;
}

/** What a caller is given: the token, its proof, and the account context. */
export interface MetaCallContext {
  accessToken: string;
  /** Paired with the token so it cannot be used without the app secret. */
  appSecretProof: string;
  apiVersion: string;
  /** Null until the picker has run. A caller needing it must check. */
  adAccountId: string | null;
  pageId: string | null;
  grantedScopes: string[];
}

export type WithMetaTokenResult<T> = { ok: true; value: T } | MetaCredentialFailure;

/**
 * Run `fn` with this Workspace's Meta credential.
 *
 * On failure the connection is degraded per `classifyMetaError` —
 * `requiresReconnect` decides whether `status` moves to `error`, so a rate
 * limit never presents to a merchant as "you are disconnected".
 */
export async function withMetaAccessToken<T>(
  workspaceId: string,
  fn: (ctx: MetaCallContext) => Promise<T>,
  options?: {
    /**
     * A PERMISSION refusal on THIS call says nothing about the connection as a
     * whole — e.g. the Meta user cannot see a Business-owned Pixel. Such a
     * failure is returned to the caller but does NOT mark the connection
     * `error`, so a Pixel read can never break the Traffic flow. A dead token
     * (190/102) still degrades the connection exactly as before.
     */
    localPermissionFailures?: boolean;
  },
): Promise<WithMetaTokenResult<T>> {
  const connection = await findMetaConnection(workspaceId);

  if (!connection) {
    return {
      ok: false,
      code: "no_connection",
      classified: {
        code: "unknown",
        message: "No Meta account is connected to this workspace.",
        requiresReconnect: false,
        retryable: false,
      },
    };
  }

  if (!connection.accessTokenEnc) {
    return {
      ok: false,
      code: "no_credential",
      classified: {
        code: "unknown",
        message:
          "This workspace's Meta connection has no stored permission. Reconnect it.",
        requiresReconnect: true,
        retryable: false,
      },
    };
  }

  let app;
  try {
    app = loadMetaOAuthApp();
  } catch {
    // OUR configuration, not the merchant's account. The message says so, and
    // the connection is NOT degraded — degrading it would blame the merchant
    // for a missing environment variable of ours.
    return {
      ok: false,
      code: "not_configured",
      classified: {
        code: "service_disabled",
        message:
          "This app is not configured to call Meta. Nothing about your account has been " +
          "concluded and nothing was changed.",
        requiresReconnect: false,
        retryable: false,
      },
    };
  }

  // ── the one decryption of a Meta credential in the project ──────────────
  let accessToken: string;
  try {
    accessToken = decryptCredential(
      connection.accessTokenEnc as CredentialEnvelope,
      metaEnvelopeContext(workspaceId),
    );
  } catch {
    // The envelope layer's message is deliberately identical for a wrong key, a
    // wrong AAD and tampering, and it is NOT propagated — only a code.
    await markMetaError({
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
          "This workspace's stored Meta permission could not be read. Reconnect the " +
          "account.",
        requiresReconnect: true,
        retryable: false,
      },
    };
  }

  try {
    const value = await fn({
      accessToken,
      appSecretProof: appSecretProof(accessToken, app.appSecret),
      apiVersion: app.apiVersion,
      adAccountId: connection.adAccountId ?? null,
      pageId: connection.pageId ?? null,
      grantedScopes: connection.scopes ?? [],
    });
    return { ok: true, value };
  } catch (err) {
    const classified = classifyMetaError(err);
    const local =
      options?.localPermissionFailures === true &&
      (classified.code === "permission_denied" || classified.code === "insufficient_scope");
    if (!local) {
      await markMetaError({
        workspaceId,
        code: classified.code,
        degradeStatus: classified.requiresReconnect,
        now: new Date(),
      });
    }
    return { ok: false, code: "call_failed", classified };
  }
  // `accessToken` and the proof go out of scope here. Neither was stored,
  // cached, logged or returned.
}

export interface MetaVerification {
  ok: true;
  scopes: string[];
  /** Epoch seconds, or null for a token Meta reports as non-expiring. */
  expiresAt: number | null;
  /** False when the grant is narrower than the campaign path needs. */
  sufficient: boolean;
  missingScopes: string[];
}

/**
 * Prove a Meta connection still works, and record it.
 *
 * `debug_token` IS THE VERIFICATION, and it is deliberately not a campaign
 * read: it is the call a revoked or expired token fails, it returns the granted
 * scope list — the only honest source of it — and it cannot be blocked by App
 * Review status (register item **V8**), so a connection can be verified before
 * `ads_management` is approved for public use.
 */
export async function verifyMetaConnection(
  workspaceId: string,
): Promise<MetaVerification | MetaCredentialFailure> {
  const result = await withMetaAccessToken(workspaceId, async (ctx) => {
    const app = loadMetaOAuthApp();
    return inspectToken({ app, accessToken: ctx.accessToken });
  });

  if (!result.ok) return result;

  const inspection = result.value;
  if (!inspection.ok) {
    await markMetaError({
      workspaceId,
      code: inspection.classified.code,
      degradeStatus: inspection.classified.requiresReconnect,
      now: new Date(),
    });
    return { ok: false, code: "call_failed", classified: inspection.classified };
  }

  if (!inspection.valid) {
    // Meta answered, and its answer is that the token is dead. That IS a
    // finding — unlike a failed read, which is not.
    await markMetaError({
      workspaceId,
      code: "invalid_grant",
      degradeStatus: true,
      now: new Date(),
    });
    return {
      ok: false,
      code: "call_failed",
      classified: {
        code: "invalid_grant",
        message: "Meta reports this connection is no longer valid. Reconnect to restore it.",
        requiresReconnect: true,
        retryable: false,
      },
    };
  }

  const assessment = assessGrantedScopes(inspection.scopes);
  await markMetaVerified(workspaceId, new Date());

  return {
    ok: true,
    scopes: assessment.granted,
    expiresAt: inspection.expiresAt,
    sufficient: assessment.sufficient,
    missingScopes: assessment.missing,
  };
}

/**
 * Ask Meta to revoke this Workspace's stored credential.
 *
 * LIVES HERE, NOT IN THE ROUTE, and that is the point of the boundary. Step 3's
 * first version of the Google disconnect route called `decryptCredential`
 * itself, which made that module's own header false. Same shape, same place.
 *
 * BEST EFFORT BY DESIGN: the caller destroys the local copy regardless. A
 * decryption failure means the credential is already unusable, so it reports
 * `false` rather than throwing.
 */
export async function revokeMetaCredentialAtProvider(
  workspaceId: string,
): Promise<{
  revoked: boolean;
  reason: "revoked" | "no_credential" | "undecryptable" | "not_configured" | "provider_refused";
}> {
  const connection = await findMetaConnection(workspaceId);
  if (!connection?.accessTokenEnc) {
    return { revoked: false, reason: "no_credential" };
  }

  let app;
  try {
    app = loadMetaOAuthApp();
  } catch {
    return { revoked: false, reason: "not_configured" };
  }

  let plaintext: string;
  try {
    plaintext = decryptCredential(
      connection.accessTokenEnc as CredentialEnvelope,
      metaEnvelopeContext(workspaceId),
    );
  } catch {
    return { revoked: false, reason: "undecryptable" };
  }

  const result = await revokeMetaToken({ app, accessToken: plaintext });
  return {
    revoked: result.revoked,
    reason: result.revoked ? "revoked" : "provider_refused",
  };
  // The plaintext existed only as an argument to one call and was never
  // assigned to anything that outlives this function.
}

/**
 * Is this connection's token close to expiring?
 *
 * Meta tokens last ~60 days, which means a connection silently stops working
 * two months after a merchant set it up. Surfacing it BEFORE it breaks is the
 * difference between a prompt and an outage — and per §3.4 a stale connection
 * is REPORTED, never auto-disconnected.
 */
export const META_TOKEN_EXPIRY_WARNING_DAYS = 7;

export function tokenExpiryState(
  tokenExpiresAt: Date | null | undefined,
  now: Date,
): "unknown" | "healthy" | "expiring_soon" | "expired" {
  // Absent is UNKNOWN, not healthy and not expired. Meta does not always report
  // an expiry, and "we were not told" is a different fact from "it is fine".
  if (!tokenExpiresAt) return "unknown";
  const msLeft = tokenExpiresAt.getTime() - now.getTime();
  if (msLeft <= 0) return "expired";
  if (msLeft <= META_TOKEN_EXPIRY_WARNING_DAYS * 24 * 60 * 60 * 1000) return "expiring_soon";
  return "healthy";
}
