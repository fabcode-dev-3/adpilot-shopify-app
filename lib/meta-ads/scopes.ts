// ─────────────────────────────────────────────────────────────────────────────
// THE META SCOPE VOCABULARY, AND ONE HONEST DEVIATION FROM DECISION D4.
//
// What this project asks Meta for, and nothing else:
//
//   ads_management      create and manage campaigns on the merchant's ad account
//   pages_show_list     list the Pages they administer, so a Page can be PICKED
//   business_management read the Business the ad account belongs to
//
// Each is named in register item **V8** and each is required for the Step-6c
// campaign path. `ads_read` is NOT requested: `ads_management` subsumes it, and
// asking for both is asking twice for one thing.
//
// ── THE DEVIATION, STATED RATHER THAN QUIETLY ABSORBED ──
//
// D4 prohibits identity scopes on an ad-connect flow: "Connecting an ad account
// needs no human identity." That holds for Google, where `openid`/`email`/
// `profile` are opt-in and `assertNoIdentityScopes` refuses them outright.
//
// **Meta does not offer that choice.** Facebook Login grants `public_profile`
// unconditionally — it is not declinable, it is not listed in the `scope`
// parameter, and it appears in the granted-permission list whether or not it was
// requested. So the *letter* of D4 is unachievable here.
//
// The SPIRIT of D4 is achievable and is what this code enforces instead:
//
//   1. NO IDENTITY SCOPE IS EVER REQUESTED. `assertNoIdentityScopes` refuses
//      `email`, `public_profile`, `user_*` and friends in the requested set, so
//      the authorization URL never asks for one.
//   2. NOTHING FROM THE PROFILE IS EVER STORED. `MetaAdsConnection` has no
//      Meta user id, no name, no email, no picture — §3.5.2 classes all of it
//      AVOID, and the model's field list is the enforcement. `connectedByUserId`
//      is OUR OWN `User._id`, exactly as on the Google side.
//   3. `public_profile` ARRIVING UNREQUESTED IS EXPECTED, NOT AN ESCALATION.
//      `unexpectedScopes` filters it out, because flagging a permission Meta
//      grants to every app would make that signal noise — and the signal has a
//      job: a genuinely unexpected `ads_read` or `pages_manage_posts` must still
//      be surfaced and audited.
//
// PURE: no I/O, no env read. The vocabulary is importable by a client component.
// ─────────────────────────────────────────────────────────────────────────────

export const META_ADS_MANAGEMENT_SCOPE = "ads_management";
export const META_PAGES_SHOW_LIST_SCOPE = "pages_show_list";
export const META_BUSINESS_MANAGEMENT_SCOPE = "business_management";
/**
 * THE PAGE PERMISSIONS A PAGE-BACKED AD NEEDS. Every Meta ad this project
 * creates is an `object_story_spec` with a `page_id` — the ad runs FROM the
 * merchant's Page — and Meta refuses to create that creative for a user token
 * without them. Measured against the live Graph API on 2026-09-24 with a grant of
 * only the three scopes above, for a user holding MANAGE on the ad account:
 *
 *   POST act_<id>/campaigns  (validate_only) → OK
 *   GET  <page_id>                          → #100 "requires pages_read_engagement"
 *   POST act_<id>/adcreatives (validate_only) → #200, subcode 1487194
 *                                               "Permissions error"
 *
 * The single-tenant reference never hit this because its one configured token
 * already carried these; this project's consent screen never asked for them.
 */
export const META_PAGES_MANAGE_ADS_SCOPE = "pages_manage_ads";
export const META_PAGES_READ_ENGAGEMENT_SCOPE = "pages_read_engagement";

/** Exactly what the authorization URL asks for. Least privilege (§3.5.1 rule 1). */
export const META_REQUIRED_SCOPES: readonly string[] = [
  META_ADS_MANAGEMENT_SCOPE,
  META_PAGES_SHOW_LIST_SCOPE,
  META_BUSINESS_MANAGEMENT_SCOPE,
  META_PAGES_MANAGE_ADS_SCOPE,
  META_PAGES_READ_ENGAGEMENT_SCOPE,
];

/**
 * Granted to every Facebook Login app whether asked for or not.
 *
 * Listed so it can be EXCLUDED from the unexpected-scope signal. It is not an
 * allow-list for storage: nothing derived from a profile is stored either way.
 */
export const META_IMPLICIT_SCOPES: readonly string[] = ["public_profile"];

/**
 * Scopes this project must never REQUEST. Prefix-matched where Meta uses a
 * family (`user_birthday`, `user_hometown`, …) so a new member of the family is
 * refused without this list needing an edit.
 */
const PROHIBITED_SCOPE_PATTERNS: readonly RegExp[] = [
  /^email$/i,
  /^public_profile$/i,
  /^user_/i,
  /^openid$/i,
  /^profile$/i,
  /^instagram_basic$/i,
  /_birthday$/i,
];

export class MetaScopeError extends Error {
  readonly scope: string;
  constructor(scope: string) {
    super(
      `Refused to request the Meta permission "${scope}": connecting an ad account needs ` +
        "no human identity (decision D4). Meta grants public_profile unconditionally, " +
        "which is expected — but nothing identity-shaped is ever ASKED for, and no " +
        "profile field is ever stored. See lib/meta-ads/scopes.ts.",
    );
    this.name = "MetaScopeError";
    this.scope = scope;
  }
}

/**
 * Refuse an identity scope BEFORE an authorization URL exists.
 *
 * Called by `buildMetaAuthUrl` on the way in, so the guard cannot be bypassed
 * by a caller assembling its own scope list — the same shape as Google's
 * `assertNoIdentityScopes`.
 */
export function assertNoIdentityScopes(scopes: readonly string[]): void {
  for (const scope of scopes) {
    const trimmed = scope.trim();
    if (PROHIBITED_SCOPE_PATTERNS.some((pattern) => pattern.test(trimmed))) {
      throw new MetaScopeError(trimmed);
    }
  }
}

/** The `scope` query parameter. Comma-separated — Meta's format, not a space. */
export function metaScopeParam(scopes: readonly string[] = META_REQUIRED_SCOPES): string {
  assertNoIdentityScopes(scopes);
  return scopes.join(",");
}

export interface GrantedScopeAssessment {
  /** Every scope Meta reports as granted, verbatim. */
  granted: string[];
  /** Requested and NOT granted. A narrower grant than we asked for. */
  missing: string[];
  /**
   * Granted, not requested, and not implicit — i.e. a genuine surprise.
   *
   * Audited rather than accepted silently: a token quietly holding an
   * authorization nobody chose is the definition of scope escalation, and the
   * Step-3 rule applies unchanged.
   */
  unexpected: string[];
  /** Is every required scope present? What gates the campaign path. */
  sufficient: boolean;
}

/**
 * Compare what Meta granted against what we asked for.
 *
 * SCOPES ARE RECORDED AS GRANTED, NEVER AS REQUESTED — the Step-3 rule, and it
 * matters more on Meta: a user can untick individual permissions on the consent
 * screen, so a partial grant is a normal outcome rather than an anomaly. A
 * connection recorded with the requested list would claim an authorization it
 * does not have, and the campaign path would fail at the first mutate.
 */
export function assessGrantedScopes(
  granted: readonly string[],
  requested: readonly string[] = META_REQUIRED_SCOPES,
): GrantedScopeAssessment {
  const grantedSet = new Set(granted.map((scope) => scope.trim()).filter(Boolean));
  const requestedSet = new Set(requested.map((scope) => scope.trim()).filter(Boolean));
  const implicit = new Set(META_IMPLICIT_SCOPES);

  const missing = [...requestedSet].filter((scope) => !grantedSet.has(scope));
  const unexpected = [...grantedSet].filter(
    (scope) => !requestedSet.has(scope) && !implicit.has(scope),
  );

  return {
    granted: [...grantedSet],
    missing,
    unexpected,
    sufficient: missing.length === 0,
  };
}

/** Does this grant permit campaign management? */
export function hasAdsManagement(scopes: readonly string[]): boolean {
  return scopes.includes(META_ADS_MANAGEMENT_SCOPE);
}

/** Does this grant permit running an ad FROM the merchant's Page? Both are needed. */
export function hasPageAdsAccess(scopes: readonly string[]): boolean {
  return (
    scopes.includes(META_PAGES_MANAGE_ADS_SCOPE) &&
    scopes.includes(META_PAGES_READ_ENGAGEMENT_SCOPE)
  );
}

/** Does this grant permit listing the merchant's Pages, for the picker? */
export function hasPagesAccess(scopes: readonly string[]): boolean {
  return scopes.includes(META_PAGES_SHOW_LIST_SCOPE);
}

/**
 * A sentence for a merchant whose grant is too narrow.
 *
 * Names the MISSING permissions specifically, because "reconnect and grant
 * everything" is not actionable on a consent screen with individual toggles.
 */
export function describeInsufficientGrant(assessment: GrantedScopeAssessment): string {
  if (assessment.sufficient) return "";
  const labels = assessment.missing.map((scope) => SCOPE_LABELS[scope] ?? scope);
  return (
    `This Meta connection is missing ${labels.join(" and ")}. Reconnect and leave ` +
    "every permission enabled on the Facebook consent screen — unticking one is what " +
    "produces this."
  );
}

const SCOPE_LABELS: Readonly<Record<string, string>> = {
  [META_ADS_MANAGEMENT_SCOPE]: "permission to manage ads",
  [META_PAGES_SHOW_LIST_SCOPE]: "permission to list your Pages",
  [META_BUSINESS_MANAGEMENT_SCOPE]: "permission to read your Business account",
  [META_PAGES_MANAGE_ADS_SCOPE]: "permission to run ads from your Page",
  [META_PAGES_READ_ENGAGEMENT_SCOPE]: "permission to read your Page",
};
