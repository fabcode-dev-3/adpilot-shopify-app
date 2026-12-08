// ─────────────────────────────────────────────────────────────────────────────
// WHAT THIS APP ASKS A SHOPIFY STORE FOR.
//
// ── ONE SCOPE, AND THAT IS DELIBERATE ──
//
// Least privilege, spec §3.5 rule 1: request only what a built feature needs.
// The only reason to connect Shopify in this product is to read what the store
// SELLS, so `read_products` is the whole ask. Requesting `read_orders`,
// `read_customers` or `write_products` now — against features that do not
// exist — would be asking a merchant to grant access to their customer list on
// the strength of a plan.
//
// The cost of being narrow is that widening later needs a re-consent. That is
// the correct trade in both directions: a merchant who is asked again can see
// what changed, where a merchant who granted everything up front never gets to.
//
// ── NO IDENTITY SCOPE, AND NONE IS AVAILABLE TO ASK FOR ──
//
// D4 prohibits identity scopes on a platform-connect flow, and Shopify's admin
// OAuth has no equivalent to `openid`/`email`/`profile` — the granted scopes are
// all shop-resource scopes. `connectedByUserId` is our own `User._id`, as it is
// for both other platforms. There is therefore no `assertNoIdentityScopes`
// counterpart here: a guard against a category the provider does not offer
// would be a guard that can never fire, which this project treats as worse than
// none because it reads as protection.
// ─────────────────────────────────────────────────────────────────────────────

/** Read the store's products. The one thing this integration is for. */
export const SHOPIFY_REQUIRED_SCOPES = ["read_products"] as const;

export type ShopifyScope = (typeof SHOPIFY_REQUIRED_SCOPES)[number];

/** Shopify's `scope` parameter and its token response are both comma-separated. */
export function shopifyScopeParam(
  scopes: readonly string[] = SHOPIFY_REQUIRED_SCOPES,
): string {
  return scopes.join(",");
}

/**
 * Parse the granted scope list off a token response.
 *
 * AS GRANTED, NEVER AS REQUESTED — the same rule the Meta callback follows.
 * Shopify normally grants exactly what was asked for, but "normally" is not a
 * mechanism, and recording the requested list would be claiming an
 * authorization the token may not carry.
 */
export function parseGrantedScopes(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  return raw
    .split(",")
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);
}

export interface ScopeAssessment {
  sufficient: boolean;
  granted: string[];
  missing: string[];
  /** Granted but never asked for. Surfaced and audited, never accepted silently. */
  unexpected: string[];
}

/**
 * Compare what was granted against what this app needs.
 *
 * A WIDER GRANT IS REPORTED RATHER THAN IGNORED. Shopify can return an implied
 * scope — granting `write_products` implies `read_products` — so a wider list is
 * not automatically an escalation, but it IS something nobody here chose, and
 * the audit row is where that belongs.
 */
export function assessGrantedScopes(
  granted: readonly string[],
  required: readonly string[] = SHOPIFY_REQUIRED_SCOPES,
): ScopeAssessment {
  const have = new Set(granted);
  const want = new Set(required);
  return {
    sufficient: required.every((scope) => have.has(scope)),
    granted: [...granted],
    missing: required.filter((scope) => !have.has(scope)),
    unexpected: granted.filter((scope) => !want.has(scope)),
  };
}
