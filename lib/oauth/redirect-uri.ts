// ─────────────────────────────────────────────────────────────────────────────
// EXACT redirect-URI validation.
//
// Google matches the redirect URI exactly, and so does this module — but for a
// second reason: the configured value is also what the callback route trusts as
// its own identity. A wildcard, a path-prefix match, or a dynamically-built
// origin is how an open redirect becomes an authorization-code exfiltration.
//
// THERE IS ONE REDIRECT URI FOR THE WHOLE APP, and it carries no workspace id.
// That is the design, not a limitation: a per-workspace callback path would mean
// registering an unbounded set of URIs with Google, and the workspace binding
// belongs in the SIGNED STATE where it cannot be edited (see ./state.ts).
//
// PURE: no I/O, no env read of its own — the configured value is passed in.
// ─────────────────────────────────────────────────────────────────────────────

export type RedirectUriFailureCode =
  | "not_configured"
  | "unparseable"
  | "insecure_scheme"
  | "has_query"
  | "has_fragment"
  | "has_credentials"
  | "wrong_path"
  | "mismatch";

export type RedirectUriCheck =
  | { ok: true; uri: string }
  | { ok: false; code: RedirectUriFailureCode; message: string };

/**
 * Validate the CONFIGURED redirect URI at startup-of-flow time, so a
 * misconfiguration fails before a user is sent to Google rather than after.
 *
 * `http://localhost` is permitted because Google permits it for development and
 * a local loopback address cannot be intercepted off-host. Every other origin
 * must be https.
 */
export interface RedirectUriExpectations {
  /**
   * The environment variable being checked, so the message names the one the
   * operator has to edit. Defaults to Google's for the Step-3 call sites.
   */
  envName?: string;
  /** Where the value must be registered. Named for the same reason. */
  console?: string;
  /**
   * THE PATH THIS APPLICATION'S OWN CALLBACK LIVES AT, when the caller knows it.
   *
   * ADDED IN STEP 6a FOR A CONCRETE REASON. The Meta app credentials are shared
   * with another deployment, and the inherited `META_OAUTH_REDIRECT_URI` pointed
   * at THAT application's callback path (`…/api/meta/callback`) rather than this
   * one's. Without this check the flow would have been perfectly valid and sent
   * every merchant's authorization code to a different app — which is worse than
   * a failure, because it succeeds somewhere else. A path mismatch is now a
   * refusal before anyone reaches a consent screen.
   */
  requiredPath?: string;
}

export function checkConfiguredRedirectUri(
  configured: string | undefined | null,
  expectations: RedirectUriExpectations = {},
): RedirectUriCheck {
  const raw = configured?.trim();
  const envName = expectations.envName ?? "GOOGLE_OAUTH_REDIRECT_URI";
  const consoleName = expectations.console ?? "Google Cloud console";

  if (!raw) {
    return {
      ok: false,
      code: "not_configured",
      message:
        `${envName} is not set. Set it to this environment's exact callback URL and ` +
        `register the same value in the ${consoleName}.`,
    };
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return {
      ok: false,
      code: "unparseable",
      message: `${envName} is not a valid absolute URL.`,
    };
  }

  const isLoopback =
    url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";

  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
    return {
      ok: false,
      code: "insecure_scheme",
      message:
        `${envName} must use https (http is allowed only for localhost).`,
    };
  }

  if (url.username.length > 0 || url.password.length > 0) {
    return {
      ok: false,
      code: "has_credentials",
      message: `${envName} must not contain credentials.`,
    };
  }

  // Google refuses a registered URI with a query string, and a fragment is
  // never sent to the server at all — either one means the configured value
  // cannot be the one Google will match.
  if (url.search.length > 0) {
    return {
      ok: false,
      code: "has_query",
      message: `${envName} must not contain a query string.`,
    };
  }
  if (url.hash.length > 0) {
    return {
      ok: false,
      code: "has_fragment",
      message: `${envName} must not contain a fragment.`,
    };
  }

  // THE PATH CHECK. See `requiredPath` for the incident it exists for: a value
  // inherited from a sibling deployment pointed at that app's own callback, and
  // a flow built on it would have sent every merchant's authorization code
  // somewhere else — succeeding, silently, in the wrong application.
  if (expectations.requiredPath !== undefined && url.pathname !== expectations.requiredPath) {
    return {
      ok: false,
      code: "wrong_path",
      message:
        `${envName} does not point at this application's callback. Its path must be ` +
        `exactly "${expectations.requiredPath}". A value copied from another ` +
        "deployment would send authorization codes to that application instead.",
    };
  }

  return { ok: true, uri: url.toString() };
}

/**
 * Is this URI byte-for-byte the configured one?
 *
 * A STRING COMPARISON, on purpose. Normalizing first — lowercasing, stripping a
 * trailing slash, resolving a default port — would accept values Google will
 * reject, so the app would send users into a flow that fails at the consent
 * screen. Exact means exact, and a mismatch is a configuration error to fix
 * rather than paper over.
 */
export function isExactRedirectUri(candidate: string, configured: string): boolean {
  return typeof candidate === "string" && candidate === configured;
}

export function assertExactRedirectUri(
  candidate: string,
  configured: string,
  envName = "GOOGLE_OAUTH_REDIRECT_URI",
): RedirectUriCheck {
  if (!isExactRedirectUri(candidate, configured)) {
    return {
      ok: false,
      code: "mismatch",
      message:
        `The callback URL does not exactly match ${envName}. It must match byte for ` +
        "byte, including scheme, host, port and path.",
    };
  }
  return { ok: true, uri: candidate };
}
