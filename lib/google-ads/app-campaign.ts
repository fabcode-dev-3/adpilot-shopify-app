import type { AppStore } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// GOOGLE APP CAMPAIGNS (APP PROMOTION) — THE PURE RULES.
//
// Facts from the Google Ads API "App campaigns" guide (create-campaign and
// create-ad-group pages, read 2026-12-02, v26 content; NOT yet confirmed
// against a live request):
//
//   · advertising_channel_type     = MULTI_CHANNEL
//   · advertising_channel_sub_type = APP_CAMPAIGN            (installs)
//   · app_campaign_setting { app_id, app_store, bidding_strategy_goal_type }
//       app_id    — Google Play package name (com.example.app) or the Apple
//                   App Store NUMERIC id. Immutable once created.
//       app_store — GOOGLE_APP_STORE | APPLE_APP_STORE. Immutable.
//   · Bidding: OPTIMIZE_INSTALLS_WITHOUT_TARGET_INSTALL_COST with
//     `maximize_conversions` and NO target_cpa_micros (Google rejects one on
//     MULTI_CHANNEL). This is the goal that needs no target cost, which is why
//     it is the one built first: a target cost per install is a promise that
//     needs install history to keep.
//   · Budget: daily, explicitly_shared = false (shared budgets fail).
//   · Ad group: `type` left UNSET; at most one ad per ad group.
//   · Ad: `app_ad` with 2–5 headlines and 1–5 descriptions. Images and YouTube
//     videos are optional per the guide.
//
// NOT STATED by the pages read, and therefore recorded as assumptions:
//   · Character limits. 30 per headline and 90 per description are Google
//     Ads' published App campaign text limits in its Help Center; the API
//     pages did not repeat them. Counted in CODE POINTS (D38).
//   · That a text-only app ad is accepted. The guide marks images and videos
//     optional; Google may still serve fewer formats without them, and the
//     review screen says so rather than blocking.
//
// PURE: no I/O, no clock, no env.
// ─────────────────────────────────────────────────────────────────────────────

export const APP_AD_MIN_HEADLINES = 2;
export const APP_AD_MAX_HEADLINES = 5;
export const APP_AD_MIN_DESCRIPTIONS = 1;
export const APP_AD_MAX_DESCRIPTIONS = 5;
export const APP_HEADLINE_MAX_CHARS = 30;
export const APP_DESCRIPTION_MAX_CHARS = 90;

/** Google's own goal enum for the one App bidding mode AutoAds AI builds. */
export const APP_BIDDING_GOAL = "OPTIMIZE_INSTALLS_WITHOUT_TARGET_INSTALL_COST";

/** Our store vocabulary → Google's `AppCampaignAppStore`. The one mapping. */
export function googleAppStore(store: AppStore): "GOOGLE_APP_STORE" | "APPLE_APP_STORE" {
  return store === "google_play" ? "GOOGLE_APP_STORE" : "APPLE_APP_STORE";
}

export function appStoreLabel(store: AppStore): string {
  return store === "google_play" ? "Google Play" : "Apple App Store";
}

/** A Play package name: dotted segments, each starting with a letter. */
const PLAY_PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
/** An Apple App Store id: digits only. */
const APPLE_ID = /^\d{1,15}$/;

/** Is this a valid app id FOR THIS STORE? Refuses, never rewrites. */
export function appIdProblem(store: AppStore, appId: string): string | null {
  const id = appId.trim();
  if (!id) return "Enter your app's ID.";
  if (store === "google_play") {
    if (id.length > 255 || !PLAY_PACKAGE.test(id)) {
      return (
        "That is not a Google Play package name. It looks like com.yourcompany.yourapp — " +
        "you can paste your app's Play Store link instead."
      );
    }
    return null;
  }
  if (!APPLE_ID.test(id)) {
    return (
      "That is not an Apple App Store ID. It is the number in your app's App Store link " +
      "(…/id123456789) — you can paste the link instead."
    );
  }
  return null;
}

/**
 * Read a store LINK or a bare id into `{store, appId}`.
 *
 * Extraction, not sanitising: a link is parsed by its own structure and an
 * input that is neither a recognised link nor a valid id for the chosen store
 * is refused. The store in a link wins over the chosen one, because a Play
 * link is a statement about which store the app is in.
 */
export function parseAppStoreInput(
  input: string,
  chosenStore: AppStore,
): { ok: true; store: AppStore; appId: string } | { ok: false; reason: string } {
  const raw = input.trim();
  if (!raw) return { ok: false, reason: "Enter your app's ID or its store link." };

  if (/^https?:\/\//i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return { ok: false, reason: "That link could not be read." };
    }
    const host = url.hostname.toLowerCase();
    if (host === "play.google.com") {
      const id = url.searchParams.get("id") ?? "";
      const problem = appIdProblem("google_play", id);
      return problem
        ? { ok: false, reason: "That Play Store link does not name an app (no ?id=…)." }
        : { ok: true, store: "google_play", appId: id.trim() };
    }
    if (host === "apps.apple.com" || host === "itunes.apple.com") {
      const match = /\/id(\d{1,15})(?:$|[/?#])/.exec(url.pathname + "/");
      return match
        ? { ok: true, store: "apple_app_store", appId: match[1] }
        : { ok: false, reason: "That App Store link does not contain an app ID (…/id123456789)." };
    }
    return {
      ok: false,
      reason: "Paste a link from play.google.com or apps.apple.com, or type the app ID.",
    };
  }

  const problem = appIdProblem(chosenStore, raw);
  return problem ? { ok: false, reason: problem } : { ok: true, store: chosenStore, appId: raw };
}

/** Code points, not UTF-16 units (D38). */
function charCount(text: string): number {
  return [...text].length;
}

export interface AppAdProblem {
  field: "headlines" | "descriptions";
  message: string;
}

/**
 * Is this text sendable as an App ad? Refuses with every reason at once and
 * NEVER truncates or drops — the merchant chose these lines.
 */
export function validateAppAd(headlines: readonly string[], descriptions: readonly string[]): AppAdProblem[] {
  const problems: AppAdProblem[] = [];
  const check = (
    field: AppAdProblem["field"],
    lines: readonly string[],
    min: number,
    max: number,
    maxChars: number,
    noun: string,
  ) => {
    const filled = lines.map((line) => line.trim()).filter(Boolean);
    if (filled.length < min) {
      problems.push({ field, message: `An app ad needs at least ${min} ${noun}s; this has ${filled.length}.` });
    }
    if (filled.length > max) {
      problems.push({ field, message: `An app ad takes at most ${max} ${noun}s; this has ${filled.length}.` });
    }
    const seen = new Set<string>();
    for (const line of filled) {
      if (charCount(line) > maxChars) {
        problems.push({
          field,
          message: `The ${noun} "${line}" is ${charCount(line)} characters; the limit is ${maxChars}.`,
        });
      }
      const key = line.toLowerCase().replace(/\s+/g, " ");
      if (seen.has(key)) problems.push({ field, message: `The ${noun} "${line}" is repeated.` });
      seen.add(key);
    }
  };
  check("headlines", headlines, APP_AD_MIN_HEADLINES, APP_AD_MAX_HEADLINES, APP_HEADLINE_MAX_CHARS, "headline");
  check(
    "descriptions",
    descriptions,
    APP_AD_MIN_DESCRIPTIONS,
    APP_AD_MAX_DESCRIPTIONS,
    APP_DESCRIPTION_MAX_CHARS,
    "description",
  );
  return problems;
}
