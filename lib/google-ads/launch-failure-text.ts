/**
 * What a stored launch-failure code means, in plain words.
 *
 * Two kinds of failure are stored as one `lastErrorCode` field and must not be
 * described the same way: AutoAds AI STOPPING a launch before anything was sent
 * (Google never saw it), and Google REFUSING one. Calling the first "the
 * platform refused it" sends a merchant looking at Google for a problem that
 * is in their own setup.
 *
 * Pure, so the banner's wording is testable.
 */
const STOPPED_BEFORE_SENDING: Readonly<Record<string, string>> = {
  no_store_locations:
    "Your Google Ads account has no store locations, and a Local store visits campaign needs them. Link your Google Business Profile in Google Ads (Tools → Data manager → Linked accounts → Google Business Profile), wait a few minutes, then check again.",
  store_locations_unknown:
    "AutoAds AI could not read your store locations from Google Ads, so it did not send the campaign. This is not a finding that you have none — check again in a moment.",
  images_unreadable:
    "One of this campaign's images could not be read back from storage. Check again; if it keeps failing, remove and re-add the image on the Images step.",
  group_copy_missing:
    "At least one ad group has no ad copy of its own. Write copy for every ad group on the Ad copy step, then check again.",
  no_copy: "This campaign has no ad copy yet. Add it on the Ad copy step, then check again.",
  no_connection:
    "This business has no usable Google Ads connection. Connect or reconnect Google Ads in Settings, then check again.",
  no_account: "No Google Ads account is chosen for this business yet. Choose one in Settings, then check again.",
  bad_final_url:
    "The landing page is not a public https address. Fix it with Edit on the Campaigns page, then check again.",
  plan_invalid: "Part of the campaign is not ready to send. The check below lists what to fix.",
};

export function describeLaunchFailure(code: string): { stoppedByAdsPilot: boolean; text: string } {
  const own = STOPPED_BEFORE_SENDING[code];
  if (own) return { stoppedByAdsPilot: true, text: own };
  return {
    stoppedByAdsPilot: false,
    text: "Google did not accept it. Nothing was created. Press Check & launch to see Google's reason and what to change.",
  };
}
