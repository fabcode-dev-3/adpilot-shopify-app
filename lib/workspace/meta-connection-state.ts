import type { PublicMetaConnection } from "./serialize";
import type { Availability } from "./connection-state";
import { hasAdsManagement, hasPagesAccess, hasPageAdsAccess, assessGrantedScopes } from "../meta-ads/scopes";
import { tokenExpiryState, META_TOKEN_EXPIRY_WARNING_DAYS } from "../meta-ads/credentials";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT STATE IS THIS WORKSPACE'S META CONNECTION IN, AND WHAT MAY IT DO?
//
// The Meta half of Step 3's state machine. Same contract, and the contract is
// the point: **`reason` is non-null on EXACTLY the unavailable answers**, so a
// disabled control can never render with nothing explaining it. Asserted across
// every state by test, as on the Google side.
//
// ── WHY META NEEDS THREE STATES GOOGLE DOES NOT ──
//
// `connected_no_account` exists on both — an authorization with nothing picked.
// Meta adds:
//
//   · `connected_no_page` — a Meta ad REQUIRES a Page, and the ad account and
//     the Page are separate pickers. A merchant can finish one and not the
//     other, and telling them to "reconnect" would send them through a consent
//     screen that fixes nothing.
//   · `insufficient_scope` — Meta's consent screen lets a user UNTICK
//     individual permissions, so a successful connect can still be unusable.
//     Google's is all-or-nothing, so it has no equivalent. This is the state a
//     merchant reaches by declining `pages_show_list`, and the fix is a
//     reconnect with everything left enabled — which is why `auth_type=
//     rerequest` is set on the authorization URL.
//   · `expiring_soon` — Meta tokens last ~60 days. A connection that silently
//     stops working two months after setup is an outage; surfacing it a week
//     early makes it a prompt. Per §3.4 a stale connection is REPORTED, never
//     auto-disconnected.
//
// PURE: takes the public projection and a clock, returns a view. No I/O, so a
// client component can render it and every branch is testable.
// ─────────────────────────────────────────────────────────────────────────────

export type MetaConnectionState =
  | "absent"
  | "insufficient_scope"
  | "connected_no_account"
  | "connected_no_page"
  | "connected"
  | "expiring_soon"
  | "expired"
  | "error"
  | "revoked";

export interface MetaConnectionView {
  state: MetaConnectionState;
  headline: string;
  detail: string;
  /** The credential is dead or too narrow — a re-consent is the fix. */
  needsReconnect: boolean;
  /** Something needs a human, but re-authorizing is not necessarily the fix. */
  needsAttention: boolean;
  /** Can the merchant pick (or re-pick) the ad account? */
  accountPicker: Availability;
  /** Can the merchant pick (or re-pick) the Page? */
  pagePicker: Availability;
  /** May Meta campaigns be built? What Step 6c will gate on. */
  campaigns: Availability;
  /** Days until the token expires, when known. Null otherwise — never 0 as a stand-in. */
  daysUntilExpiry: number | null;
}

const AVAILABLE: Availability = { available: true, reason: null };

export function describeMetaConnection(
  connection: PublicMetaConnection | null,
  now: Date = new Date(),
): MetaConnectionView {
  if (connection === null) {
    return {
      state: "absent",
      headline: "Not connected",
      detail:
        "Meta campaigns are unavailable until a Meta account is connected. Connecting " +
        "asks only for permission to manage your ads and to list your Pages.",
      needsReconnect: false,
      needsAttention: false,
      accountPicker: unavailable(
        "Connect a Meta account first — the ad account list comes from that connection.",
      ),
      pagePicker: unavailable("Connect a Meta account first."),
      campaigns: unavailable(
        "Meta campaigns need a connected Meta account. Google campaigns are unaffected.",
      ),
      daysUntilExpiry: null,
    };
  }

  const expiry = tokenExpiryState(connection.tokenExpiresAt, now);
  const daysUntilExpiry =
    connection.tokenExpiresAt === null
      ? null
      : Math.max(
          0,
          Math.floor(
            (connection.tokenExpiresAt.getTime() - now.getTime()) / (24 * 60 * 60 * 1000),
          ),
        );

  // ── revoked and error come first: they describe the CREDENTIAL, and nothing
  //    downstream of a dead credential is worth reporting on.
  if (connection.status === "revoked" || !connection.hasCredential) {
    return {
      state: "revoked",
      headline: "Disconnected",
      detail:
        "This workspace's Meta permission has been removed. Reconnect to manage Meta " +
        "campaigns again. Any live Meta campaigns are still running and still spending.",
      needsReconnect: true,
      needsAttention: true,
      accountPicker: unavailable("Reconnect the Meta account first."),
      pagePicker: unavailable("Reconnect the Meta account first."),
      campaigns: unavailable(
        "Meta campaigns need a working Meta connection. Reconnect to continue.",
      ),
      daysUntilExpiry,
    };
  }

  if (expiry === "expired") {
    return {
      state: "expired",
      headline: "Connection expired",
      detail:
        "Meta access lasts about 60 days and this one has run out. Reconnect to restore " +
        "it. Nothing about your account has been concluded and any live campaigns are " +
        "still running.",
      needsReconnect: true,
      needsAttention: true,
      accountPicker: unavailable("Reconnect the Meta account first."),
      pagePicker: unavailable("Reconnect the Meta account first."),
      campaigns: unavailable("This Meta connection has expired. Reconnect to continue."),
      daysUntilExpiry: 0,
    };
  }

  if (connection.status === "error") {
    return {
      state: "error",
      headline: "Needs attention",
      detail:
        "The last Meta request for this workspace failed. Nothing about your account has " +
        "been concluded — this may be a temporary Meta problem. Existing campaigns are " +
        "unaffected and keep running.",
      needsReconnect: false,
      needsAttention: true,
      accountPicker: unavailable(
        "The Meta connection could not be read, so the ad account list is unavailable. " +
          "Try again shortly.",
      ),
      pagePicker: unavailable(
        "The Meta connection could not be read, so the Page list is unavailable. Try " +
          "again shortly.",
      ),
      campaigns: unavailable(
        "New Meta campaigns are on hold until this workspace's Meta connection can be " +
          "read again. Google campaigns are unaffected.",
      ),
      daysUntilExpiry,
    };
  }

  // ── the grant itself. A connect can SUCCEED and still be unusable, because
  //    Meta's consent screen has per-permission toggles.
  const assessment = assessGrantedScopes(connection.scopes);
  if (!assessment.sufficient) {
    const missingPages = !hasPagesAccess(connection.scopes);
    const missingAds = !hasAdsManagement(connection.scopes);
    const missingPageAds = !hasPageAdsAccess(connection.scopes);
    return {
      state: "insufficient_scope",
      headline: "Missing permissions",
      detail:
        "This Meta connection was made without every permission it needs" +
        (missingAds ? ", including permission to manage ads" : "") +
        (missingPages ? ", including permission to list your Pages" : "") +
        (missingPageAds ? ", including permission to run ads from your Page" : "") +
        ". Reconnect and leave every permission enabled on the Facebook screen — " +
        "unticking one is what produces this.",
      needsReconnect: true,
      needsAttention: true,
      accountPicker: missingAds
        ? unavailable(
            "Listing ad accounts needs permission to manage ads, which was not granted. " +
              "Reconnect with every permission enabled.",
          )
        : AVAILABLE,
      pagePicker: missingPages
        ? unavailable(
            "Listing your Pages needs the Pages permission, which was not granted. " +
              "Reconnect with every permission enabled.",
          )
        : AVAILABLE,
      campaigns: unavailable(
        "Meta campaigns need every Meta permission. Reconnect with all of them enabled.",
      ),
      daysUntilExpiry,
    };
  }

  // ── the two pickers ─────────────────────────────────────────────────────
  //
  // BOTH ARE AVAILABLE ON A FRESHLY CONNECTED WORKSPACE, and the first version
  // of this branch got that wrong in a way that deadlocked the whole flow.
  //
  // It said `pagePicker: unavailable("Choose an ad account first.")` — a
  // sequencing rule, written as though the two pickers were completed one
  // after the other. But the ONLY writer, `connections/meta/select`, records
  // both ids in ONE atomic write and requires both, and the `connections/meta/
  // pages` route gates its list on this very answer. So on every freshly
  // connected Workspace: no Pages could be listed → no Page could be chosen →
  // `select` could never be called → **nothing was ever saved**, and Settings
  // kept showing "not chosen yet" after a connect that had actually succeeded.
  // The evidence was that no `connection.account_selected` audit row existed
  // at all: the route was never reached, rather than reached and refused.
  //
  // Availability is also the truthful answer on its own terms: Pages come from
  // the CREDENTIAL (`pages_show_list`), not from an ad account, so listing
  // them never needed one. `connected_no_page` below still exists for the
  // Workspace that has an account and no Page — a re-pick can still leave that
  // state, and it is reported rather than treated as an anomaly.
  if (!connection.adAccountId) {
    return {
      state: "connected_no_account",
      headline: "Choose an ad account",
      detail:
        "Meta is connected. Pick which ad account this workspace should use — a Meta " +
        "user often has several, and campaigns are created on the one you choose. " +
        "Choose the Facebook Page your ads run from at the same time; both are saved " +
        "together.",
      needsReconnect: false,
      needsAttention: false,
      accountPicker: AVAILABLE,
      pagePicker: AVAILABLE,
      campaigns: unavailable(
        "Choose which Meta ad account this workspace should use before building campaigns.",
      ),
      daysUntilExpiry,
    };
  }

  if (!connection.pageId) {
    return {
      state: "connected_no_page",
      headline: "Choose a Page",
      detail:
        "A Meta ad runs from a Facebook Page. Pick which Page this workspace's ads " +
        "should come from — the ad account is already set.",
      needsReconnect: false,
      needsAttention: false,
      accountPicker: AVAILABLE,
      pagePicker: AVAILABLE,
      campaigns: unavailable(
        "Choose which Page this workspace's Meta ads run from before building campaigns.",
      ),
      daysUntilExpiry,
    };
  }

  if (expiry === "expiring_soon") {
    return {
      state: "expiring_soon",
      headline: "Reconnect soon",
      detail:
        `This Meta connection expires in ${daysUntilExpiry ?? 0} day(s). Meta access ` +
        `lasts about 60 days. Reconnect before it runs out — campaigns keep working ` +
        "until then, and nothing is paused automatically.",
      needsReconnect: false,
      // Attention, NOT reconnect-required: it still works. Marking it broken a
      // week early would be a finding we do not have.
      needsAttention: true,
      accountPicker: AVAILABLE,
      pagePicker: AVAILABLE,
      // STILL AVAILABLE. A campaign built today works; refusing now would cost
      // the merchant a week of use to prevent nothing.
      campaigns: AVAILABLE,
      daysUntilExpiry,
    };
  }

  return {
    state: "connected",
    headline: connection.accountName
      ? `Connected — ${connection.accountName}`
      : "Connected",
    detail:
      connection.tokenExpiresAt === null
        ? "Meta is connected and an ad account and Page are set. Meta did not report an " +
          "expiry for this connection."
        : `Meta is connected and an ad account and Page are set. This connection is ` +
          `valid for about ${daysUntilExpiry} more day(s).`,
    needsReconnect: false,
    needsAttention: false,
    accountPicker: AVAILABLE,
    pagePicker: AVAILABLE,
    campaigns: AVAILABLE,
    daysUntilExpiry,
  };
}

function unavailable(reason: string): Availability {
  return { available: false, reason };
}

export { META_TOKEN_EXPIRY_WARNING_DAYS };
