import { searchGoogleAds } from "./api";

// ─────────────────────────────────────────────────────────────────────────────
// DOES THIS GOOGLE ADS ACCOUNT HAVE STORE LOCATIONS?
//
// A Local store visits campaign needs the merchant's stores, which Google takes
// from location assets — created automatically when a Google Business Profile
// is linked to the Google Ads account (a LOCATION_SYNC asset set). Campaigns
// inherit customer-level location assets, so AutoAds AI only has to know whether
// any exist; it never links a profile itself (decision 2026-12-02).
//
// TRANSIENT, per §3.5.2: one row is read (LIMIT 1), the answer is a state, and
// nothing about the locations is stored or returned — no address, no name.
//
// A FAILED READ IS NEVER A FINDING. `unknown` is distinct from `none`: only a
// read that succeeded and returned nothing may tell a merchant "your account
// has no store locations".
// ─────────────────────────────────────────────────────────────────────────────

export type StoreLocationState = "found" | "none" | "unknown";

/** One line of GAQL, pure, so a test can pin it. Ids only; LIMIT 1. */
export const STORE_LOCATION_QUERY =
  "SELECT asset.id FROM asset WHERE asset.type = 'LOCATION' LIMIT 1";

export async function readStoreLocationState(input: {
  workspaceId: string;
  customerId: string;
}): Promise<StoreLocationState> {
  const found = await searchGoogleAds(
    { workspaceId: input.workspaceId },
    { customerId: input.customerId, query: STORE_LOCATION_QUERY },
  );
  if (!found.ok) return "unknown";
  return found.value.results.length > 0 ? "found" : "none";
}

/** The merchant-facing sentence for a state that blocks, or null. */
export function storeLocationProblem(state: StoreLocationState): string | null {
  switch (state) {
    case "found":
      return null;
    case "none":
      return (
        "This Google Ads account has no store locations, so a Local store visits campaign has " +
        "nowhere to send people. Link your Google Business Profile in Google Ads (Tools → " +
        "Data manager, or Assets → Locations), then launch again. Nothing was created."
      );
    case "unknown":
      return (
        "AutoAds AI could not check this account's store locations, so it did not launch. That " +
        "is a read failure, not a finding about your account — try again in a moment. Nothing " +
        "was created."
      );
  }
}
