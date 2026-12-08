// ─────────────────────────────────────────────────────────────────────────────
// THE SCOPE VOCABULARY, and the rules that stop it widening by accident.
//
// Three rules this module makes mechanical rather than remembered:
//
//   1. LEAST PRIVILEGE. The Google Ads connection requests `adwords` and
//      nothing else. Merchant Center's `content` is a SEPARATE, LATER consent
//      requested only when a Workspace opts into Shopping/PMax (spec §3.3.1,
//      decision D3) — because a refresh token's granted scopes are FIXED AT
//      CONSENT TIME and cannot be widened afterwards, so bundling them would
//      ask every services business for a scope it will never use.
//
//   2. NO IDENTITY SCOPES ON AN AD CONNECTION. `openid`, `email` and `profile`
//      are refused by `assertNoIdentityScopes`, which the authorization-URL
//      builder calls before it produces a URL. Connecting an ad account does
//      not require knowing who the human is at Google — human auth is
//      Credentials-only, and `connectedByUserId` is our own User id.
//
//   3. SCOPES ARE RECORDED AS GRANTED, NEVER AS REQUESTED. Google returns the
//      granted list on the token response and it can be NARROWER than what was
//      asked for. Storing the request would make the app believe it has an
//      authorization it does not, and the failure would surface later as a
//      confusing 403 rather than as "you did not grant this".
//
// PURE: no I/O, no env read.
// ─────────────────────────────────────────────────────────────────────────────

export const GOOGLE_ADWORDS_SCOPE = "https://www.googleapis.com/auth/adwords";
export const GOOGLE_CONTENT_SCOPE = "https://www.googleapis.com/auth/content";

/** The Google Ads connection. One scope. */
export const GOOGLE_ADS_SCOPES: readonly string[] = [GOOGLE_ADWORDS_SCOPE];

/** The Merchant Center connection. Requested only on the incremental flow. */
export const GOOGLE_MERCHANT_SCOPES: readonly string[] = [GOOGLE_CONTENT_SCOPE];

/**
 * Refused on every ad-platform flow. Prohibited in v1 (decision D4); adding one
 * requires a separately documented product requirement and a data-policy review,
 * because it turns an ad-account connection into a collection of personal data.
 */
export const FORBIDDEN_IDENTITY_SCOPES: readonly string[] = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
];

export class ScopeViolationError extends Error {
  readonly offending: string[];
  constructor(offending: string[]) {
    super(
      `Refusing to request identity scope(s) on an ad-account flow: ${offending.join(", ")}. ` +
        "Connecting an ad account does not require the person's Google identity — see " +
        "lib/oauth/scopes.ts and ADPILOT_SAAS_BUILD_SPEC.md §3.3.1.",
    );
    this.name = "ScopeViolationError";
    this.offending = offending;
  }
}

/** Called by the authorization-URL builder BEFORE a URL exists. */
export function assertNoIdentityScopes(scopes: readonly string[]): void {
  const normalized = scopes.map((s) => s.trim().toLowerCase());
  const offending = FORBIDDEN_IDENTITY_SCOPES.filter((forbidden) =>
    normalized.includes(forbidden.toLowerCase()),
  );
  if (offending.length > 0) throw new ScopeViolationError(offending);
}

/** Google returns a space-separated list. Absent means "nothing reported". */
export function parseGrantedScopes(raw: string | undefined | null): string[] {
  if (!raw) return [];
  return raw
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function hasScope(granted: readonly string[], scope: string): boolean {
  return granted.includes(scope);
}

export function hasAdwordsScope(granted: readonly string[]): boolean {
  return hasScope(granted, GOOGLE_ADWORDS_SCOPE);
}

export function hasContentScope(granted: readonly string[]): boolean {
  return hasScope(granted, GOOGLE_CONTENT_SCOPE);
}

/** Which of the requested scopes Google did NOT grant. */
export function missingScopes(
  requested: readonly string[],
  granted: readonly string[],
): string[] {
  return requested.filter((scope) => !granted.includes(scope));
}

/**
 * Scopes a token gained that were not requested.
 *
 * Reported, never accepted silently. Google should not return more than was
 * asked for, and if it ever did, the app storing it without comment would mean
 * the connection quietly holds an authorization nobody chose — which is the
 * definition of scope escalation. The route logs this and records only the
 * granted list; a human decides what it means.
 */
export function unexpectedScopes(
  requested: readonly string[],
  granted: readonly string[],
): string[] {
  return granted.filter((scope) => !requested.includes(scope));
}

export interface ScopeOutcome {
  granted: string[];
  missing: string[];
  unexpected: string[];
  /** Did we get everything the feature needs? */
  sufficient: boolean;
}

/**
 * Evaluate a token response's scopes against the request. `sufficient` is the
 * only thing a caller should branch on to decide whether the connection works.
 */
export function evaluateGrantedScopes(
  requested: readonly string[],
  rawGranted: string | undefined | null,
): ScopeOutcome {
  const granted = parseGrantedScopes(rawGranted);
  const missing = missingScopes(requested, granted);
  const unexpected = unexpectedScopes(requested, granted);
  return { granted, missing, unexpected, sufficient: missing.length === 0 };
}

/**
 * RECONNECT NEVER MERGES SCOPES (spec §3.3.4, requirement 12).
 *
 * A reconnect replaces the recorded scope list with what the new consent
 * actually granted. If `content` was granted before and is not granted now,
 * the Merchant half must DEGRADE with the reason stated — not keep looking
 * available against a token that cannot read the feed.
 *
 * This function exists so the rule is one named thing rather than an `??` in a
 * route: the previous list is an input purely so what was LOST can be reported.
 */
export function resolveScopesAfterReconnect(input: {
  previous: readonly string[];
  granted: readonly string[];
}): { scopes: string[]; lost: string[] } {
  const scopes = [...input.granted];
  const lost = input.previous.filter((scope) => !input.granted.includes(scope));
  return { scopes, lost };
}
