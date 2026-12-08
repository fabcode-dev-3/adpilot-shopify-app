import type { PublicGoogleConnection } from "./serialize";
import { GOOGLE_ADWORDS_SCOPE, GOOGLE_CONTENT_SCOPE } from "../oauth/scopes";

// ─────────────────────────────────────────────────────────────────────────────
// THE CONNECTION STATE MACHINE (spec §5.1), as a pure function.
//
//   absent ──connect──▶ connected ──API error──▶ error ──reconnect──▶ connected
//                           │                      │
//                           └──user disconnect─────┴──▶ revoked ──reconnect──▶
//
// Two rules this encodes, both of them the reference projects' hard-won ones:
//
//   1. `available` NEVER COMES WITHOUT `reason`. A disabled control with
//      nothing explaining it is the state this pattern exists to remove, and a
//      test asserts `reason` is non-null on exactly the unavailable answers.
//
//   2. A FAILED READ IS NOT A FINDING. `error` means "we could not use this
//      connection", never "this account has nothing". The copy says so, and
//      `needsAttention` is separated from `needsReconnect` so an outage does
//      not tell a user to re-authorize something that is fine.
//
// NO CAMPAIGN TYPES HERE. Deciding which campaign types a Workspace may create
// is Step 5's job and needs the objective/conversion layer that does not exist
// yet. This answers only "what is the state of this connection, and what can
// the user do about it".
//
// PURE: no I/O, no DB, no clock.
// ─────────────────────────────────────────────────────────────────────────────

export type GoogleConnectionState =
  | "absent"
  | "connected_no_account"
  | "connected"
  | "error"
  | "revoked";

export type MerchantAccessState =
  | "absent"
  | "id_only_no_consent"
  | "consent_only_no_id"
  | "connected"
  | "error"
  | "revoked";

export interface Availability {
  available: boolean;
  /** Non-null on EXACTLY the unavailable answers. Rendered visibly, not in a tooltip. */
  reason: string | null;
}

export interface GoogleConnectionView {
  state: GoogleConnectionState;
  headline: string;
  detail: string;
  /** The credential is dead or missing — a re-consent is the fix. */
  needsReconnect: boolean;
  /** Something is wrong, but re-authorizing is NOT necessarily the fix. */
  needsAttention: boolean;
  /** Can the user pick (or re-pick) which Ads account this workspace uses? */
  accountPicker: Availability;
  merchant: {
    state: MerchantAccessState;
    headline: string;
    detail: string;
    /** Can product-feed access be requested right now? */
    consent: Availability;
  };
}

export function describeGoogleConnection(
  connection: PublicGoogleConnection | null,
): GoogleConnectionView {
  if (connection === null) {
    return {
      state: "absent",
      headline: "Not connected",
      detail:
        "Google campaigns are unavailable until a Google Ads account is connected. " +
        "Connecting asks only for permission to manage your campaigns.",
      needsReconnect: false,
      needsAttention: false,
      accountPicker: {
        available: false,
        reason: "Connect a Google Ads account first.",
      },
      merchant: {
        state: "absent",
        headline: "Not available yet",
        detail:
          "Product-feed access is a separate, optional step. It becomes available once " +
          "Google Ads is connected, and is only needed for Shopping and Performance Max.",
        consent: {
          available: false,
          reason: "Connect a Google Ads account first.",
        },
      },
    };
  }

  const merchant = describeMerchantAccess(connection);

  if (connection.status === "revoked") {
    return {
      state: "revoked",
      headline: "Disconnected",
      detail:
        "This workspace's Google permission was removed. Reconnect to manage campaigns again.",
      needsReconnect: true,
      needsAttention: true,
      accountPicker: {
        available: false,
        reason: "Reconnect the Google account first.",
      },
      merchant,
    };
  }

  if (connection.status === "error") {
    // `lastErrorCode` decides the WORDING, but the state is `error` either way.
    // A rate limit and a revoked grant are both "we could not use this" — they
    // differ in what the user should do, which is why the two flags are separate.
    const reconnect = errorRequiresReconnect(connection.lastErrorCode);
    return {
      state: "error",
      headline: reconnect ? "Reconnect needed" : "Temporarily unavailable",
      detail: reconnect
        ? "Google rejected this connection's permission. Reconnect to continue."
        : "Google could not be read recently. Nothing about this account has been " +
          "concluded from that — it will be retried.",
      needsReconnect: reconnect,
      needsAttention: true,
      accountPicker: reconnect
        ? { available: false, reason: "Reconnect the Google account first." }
        : { available: true, reason: null },
      merchant,
    };
  }

  // status === "connected"
  if (!connection.hasCredential) {
    // A row with no envelope. Reachable if a disconnect cleared the credential
    // without moving the status, so it is handled rather than assumed away.
    return {
      state: "revoked",
      headline: "Reconnect needed",
      detail: "No stored Google permission was found for this workspace.",
      needsReconnect: true,
      needsAttention: true,
      accountPicker: { available: false, reason: "Reconnect the Google account first." },
      merchant,
    };
  }

  if (connection.customerId.length === 0) {
    // A REAL, EXPECTED STATE: consent is granted but no account has been picked
    // yet. The picker is a separate, workspace-bound step.
    return {
      state: "connected_no_account",
      headline: "Choose an Ads account",
      detail:
        "Google access is granted. Pick which Ads account this workspace should use.",
      needsReconnect: false,
      needsAttention: true,
      accountPicker: { available: true, reason: null },
      merchant,
    };
  }

  return {
    state: "connected",
    headline: "Connected",
    detail: connection.accountName
      ? `Managing ${connection.accountName}.`
      : "Google Ads account connected.",
    needsReconnect: false,
    needsAttention: false,
    accountPicker: { available: true, reason: null },
    merchant,
  };
}

function describeMerchantAccess(
  connection: PublicGoogleConnection,
): GoogleConnectionView["merchant"] {
  const hasId = Boolean(connection.merchantCenterId);
  const hasConsent =
    connection.hasMerchantCredential && connection.merchantScopes.includes(GOOGLE_CONTENT_SCOPE);

  const adsUsable =
    connection.status === "connected" &&
    connection.hasCredential &&
    connection.scopes.includes(GOOGLE_ADWORDS_SCOPE);

  const consent: Availability = adsUsable
    ? { available: true, reason: null }
    : {
        available: false,
        reason: "The Google Ads connection must be working before product-feed access can be granted.",
      };

  if (connection.merchantStatus === "revoked") {
    return {
      state: "revoked",
      headline: "Product-feed access removed",
      detail:
        "Shopping and Performance Max are unavailable. Google Ads itself is unaffected — " +
        "the two permissions are stored separately.",
      consent,
    };
  }

  if (connection.merchantStatus === "error") {
    // The GRANT failing and the feed being briefly unreachable need different
    // actions, so they are worded differently — the state is `error` either way.
    return errorRequiresReconnect(connection.merchantLastErrorCode)
      ? {
          state: "error",
          headline: "Re-grant product-feed access",
          detail:
            "Google rejected this business's product-feed permission. Grant it again to use " +
            "Shopping and Performance Max. Google Ads itself and Search campaigns are unaffected.",
          consent,
        }
      : {
          state: "error",
          headline: "Product feed temporarily unreadable",
          detail:
            "The feed could not be read recently. Nothing has been concluded about its contents.",
          consent,
        };
  }

  if (hasId && hasConsent) {
    return {
      state: "connected",
      headline: "Product feed connected",
      // "Linked" only when a live detection CONFIRMED it for this Ads account.
      detail: connection.merchantLinkVerifiedAt
        ? `Merchant Center ${connection.merchantCenterId} is linked to this Ads account and ` +
          "product-feed access is granted."
        : `Merchant Center ${connection.merchantCenterId} is recorded and product-feed access ` +
          "is granted. Its link to this Ads account has not been confirmed.",
      consent,
    };
  }

  if (hasId && !hasConsent) {
    // The distinction that matters: knowing the id is not the same as being
    // able to read the feed. Shopping must not look available against a
    // credential that cannot serve it.
    return {
      state: "id_only_no_consent",
      headline: "Product-feed access not granted",
      detail:
        `Merchant Center ${connection.merchantCenterId} is recorded, but permission to read ` +
        "its product feed has not been granted. Shopping and Performance Max need it.",
      consent,
    };
  }

  if (!hasId && hasConsent) {
    return {
      state: "consent_only_no_id",
      headline: "Choose a Merchant Center account",
      detail:
        "Permission to read a product feed was granted. Which Merchant Center account " +
        "should this workspace use?",
      consent,
    };
  }

  return {
    state: "absent",
    headline: "No product feed",
    detail:
      "Search campaigns work without one. Shopping and Performance Max need a Merchant " +
      "Center product feed, which is a separate, optional permission.",
    consent,
  };
}

/**
 * Does this classified code mean the credential itself is dead?
 *
 * The default is FALSE. An unrecognised code must not tell a user to
 * re-authorize — that is advice derived from something we could not read.
 */
export function errorRequiresReconnect(code: string | null): boolean {
  switch (code) {
    case "invalid_grant":
    case "insufficient_scope":
    case "unauthenticated":
    case "permission_denied":
      return true;
    default:
      return false;
  }
}
