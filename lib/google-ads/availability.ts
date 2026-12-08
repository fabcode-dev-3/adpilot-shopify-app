import { CAMPAIGN_TYPE_VALUES, type CampaignType } from "../domain/vocabulary";
import type {
  GoogleConnectionView,
  GoogleConnectionState,
  MerchantAccessState,
} from "../workspace/connection-state";

// ─────────────────────────────────────────────────────────────────────────────
// WHAT CAN THIS WORKSPACE BUILD, AND IF NOT, WHY NOT.
//
// Ported from `google-adsPilot/lib/google-ads/merchant-center.ts`, which the
// spec (§4) names as "the exact mechanism that should decide Shopping/PMax
// availability per Workspace". Three things changed in the port, and each is
// the whole point of this project:
//
//   1. IT READS A WORKSPACE, NOT AN ENVIRONMENT. The reference asked
//      `isMerchantIdConfigured(process.env.GOOGLE_ADS_MERCHANT_ID)` — one
//      global answer for one merchant. Here the answer is per Workspace, from
//      what is actually connected to it.
//   2. THERE IS NO SANDBOX BYPASS. The reference returned an explicit yes when
//      `isSandboxMode()`, which is correct single-tenant and forbidden here
//      (D6): a process-wide mock switch returns fabricated Google data to real
//      tenants.
//   3. `content` CONSENT IS A SECOND GATE. A `merchantCenterId` alone is not
//      enough — the Merchant API needs the separate `content` grant (D3), and a
//      Workspace can have the id recorded and the grant absent. The reference
//      had one credential and so had one question to ask.
//
// THE INVARIANT THIS MODULE EXISTS FOR: `reason` is non-null EXACTLY when
// `available` is false. The reference's own test asserts it and so does this
// one. A disabled control with nothing explaining it is the state this pattern
// removes, and it is also why the reason strings live here rather than in the
// UI — the sentence a merchant reads is byte-identical to the one the API
// refuses with, so a support thread cannot start over two different wordings.
//
// PURE. No I/O, no clock, no env read, no `process.env`. It takes the resolved
// connection view and returns a verdict, which is what lets a client component
// import the vocabulary while the database read stays on the server.
// ─────────────────────────────────────────────────────────────────────────────

/** The types that cannot be offered without a product feed. */
export const MERCHANT_CENTER_CAMPAIGN_TYPES: readonly CampaignType[] = ["shopping", "pmax"];

export function requiresMerchantCenter(type: CampaignType): boolean {
  return MERCHANT_CENTER_CAMPAIGN_TYPES.includes(type);
}

/**
 * Re-exported from the connection state machine rather than redeclared.
 *
 * Step 3 built `Availability` with the invariant this module depends on —
 * `reason` non-null on exactly the unavailable answers — and its tests assert
 * it across every state. A second identical interface here would be a second
 * thing to keep true.
 */
export type { Availability } from "../workspace/connection-state";

import type { Availability as AvailabilityShape } from "../workspace/connection-state";

const AVAILABLE: AvailabilityShape = { available: true, reason: null };

const TYPE_LABELS: Readonly<Record<CampaignType, string>> = {
  rsa: "Search",
  shopping: "Shopping",
  pmax: "Performance Max",
  app: "App",
  local: "Local store visits",
  youtube: "YouTube",
};

export function campaignTypeLabel(type: CampaignType): string {
  return TYPE_LABELS[type];
}

/**
 * Why Google Ads itself blocks EVERY type, per connection state.
 *
 * KEYED ON THE STEP-3 STATE MACHINE, not on fields of our own. That machine is
 * already the single definition of what a connection's state means, and its
 * table in CLAUDE.md ("Connection state machine") is what this mirrors:
 *
 *   absent               → none for that platform
 *   connected_no_account → nothing to build against until an account is picked
 *   error                → none; existing campaigns show a read-failure banner,
 *                          NOT a finding about the account
 *   revoked              → none
 *
 * `error` returning unavailable is the "a failed read is never a finding" rule
 * applied at the right altitude: we refuse to BUILD because we cannot trust the
 * account read, and we say exactly that — we do not tell the merchant anything
 * about their account.
 */
function googleAdsGate(state: GoogleConnectionState, type: CampaignType): AvailabilityShape {
  switch (state) {
    case "connected":
      return AVAILABLE;
    case "absent":
      return {
        available: false,
        reason:
          `Connect a Google Ads account to this workspace before building a ` +
          `${TYPE_LABELS[type]} campaign.`,
      };
    case "connected_no_account":
      return {
        available: false,
        reason:
          "Choose which Google Ads account this workspace should use. The connection " +
          "is authorized but no account has been selected yet.",
      };
    case "error":
      return {
        available: false,
        reason:
          "This workspace's Google Ads connection could not be read, so new campaigns " +
          "are on hold until it works again. Nothing has been concluded about the " +
          "account itself.",
      };
    case "revoked":
      return {
        available: false,
        reason:
          "This workspace's Google Ads permission has been removed. Reconnect the " +
          "account to build campaigns again.",
      };
  }
}

/**
 * Why Merchant Center blocks Shopping and PMax, per merchant state.
 *
 * FIVE DISTINCT REFUSALS, because the merchant's next action differs in each
 * and a generic "Merchant Center required" would be actionable in none. The two
 * halves — an id and the `content` consent (D3) — are genuinely independent:
 * a Workspace can have the id recorded with no grant, or the grant with no id,
 * and those are different problems with different fixes.
 */
function merchantGate(state: MerchantAccessState, type: CampaignType): AvailabilityShape {
  const label = TYPE_LABELS[type];
  switch (state) {
    case "connected":
      return AVAILABLE;
    case "absent":
      return {
        available: false,
        reason:
          `${label} campaigns need a Google Merchant Center account, and this workspace ` +
          `has none linked. Search campaigns work without it.`,
      };
    case "id_only_no_consent":
      return {
        available: false,
        reason:
          `${label} campaigns need permission to read this workspace's product feed. ` +
          `Merchant Center is a separate authorization from Google Ads — grant it in ` +
          `workspace settings. Search campaigns are unaffected.`,
      };
    case "consent_only_no_id":
      return {
        available: false,
        reason:
          `Product-feed access is granted, but this workspace has no Merchant Center ID ` +
          `recorded. Add it in workspace settings to build ${label} campaigns. Search ` +
          `campaigns work without it.`,
      };
    case "error":
      return {
        available: false,
        reason:
          `This workspace's product feed could not be read, so ${label} campaigns are on ` +
          `hold. Google Ads itself is unaffected and Search campaigns still work.`,
      };
    case "revoked":
      return {
        available: false,
        reason:
          `Permission to read this workspace's product feed has been removed. Grant it ` +
          `again to build ${label} campaigns. Google Ads itself is unaffected and Search ` +
          `campaigns still work.`,
      };
  }
}

/**
 * Is this campaign type buildable for this Workspace right now?
 *
 * CHECKED LIVE, NEVER CACHED FROM ONBOARDING. CLAUDE.md's rule: "A Workspace can
 * connect Merchant Center after onboarding; the campaign-type picker must
 * reflect that the moment it opens."
 *
 * GOOGLE ADS IS CHECKED FIRST, and the order is the message. A Workspace with
 * nothing connected asking for Shopping is told to connect Google Ads — not
 * told about Merchant Center, which it cannot act on yet. Each refusal names
 * the ONE next action.
 */
export function campaignTypeAvailability(
  type: CampaignType,
  connection: GoogleConnectionView,
): AvailabilityShape {
  const ads = googleAdsGate(connection.state, type);
  if (!ads.available) return ads;

  if (!requiresMerchantCenter(type)) return AVAILABLE;

  return merchantGate(connection.merchant.state, type);
}

/**
 * Every type with its verdict, for the picker.
 *
 * Returned as a LIST rather than "the available ones", so the UI renders a
 * DISABLED card carrying its reason instead of silently omitting an option. A
 * missing option teaches a merchant nothing, and this product's whole
 * Search-vs-Shopping story is something they need to be told.
 */
export function campaignTypeOptions(
  connection: GoogleConnectionView,
): { type: CampaignType; label: string; availability: AvailabilityShape }[] {
  return CAMPAIGN_TYPE_VALUES.map((type) => ({
    type,
    label: TYPE_LABELS[type],
    availability: campaignTypeAvailability(type, connection),
  }));
}

/** True when at least one type is buildable — "can this Workspace do anything". */
export function hasAnyBuildableCampaignType(connection: GoogleConnectionView): boolean {
  return campaignTypeOptions(connection).some((option) => option.availability.available);
}
