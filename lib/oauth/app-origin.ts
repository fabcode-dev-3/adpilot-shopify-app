// PURE MODULE — no I/O, and the environment is read through a DEFAULT ARGUMENT
// rather than inside the function (the D15 pattern), so both branches are
// testable without reassigning `process.env`.
//
// ─────────────────────────────────────────────────────────────────────────────
// WHERE IS THIS APP, AS THE OUTSIDE WORLD SEES IT?
//
// A callback route has to send the browser back to one of our own pages, which
// means building an absolute URL. The obvious source — the incoming request's
// own origin — is wrong behind a proxy, and the Meta callback proved it:
//
//   NEXTAUTH_URL          https://unpicked-accustom-retorted.ngrok-free.dev
//   META_OAUTH_REDIRECT_URI  …ngrok-free.dev/api/oauth/meta/callback
//   final redirect        https://localhost:3000/workspaces/…/settings ← wrong
//
// Both configured values were right. The wrong host came from
// `new URL(request.url).origin`: a tunnel forwards to `localhost:3000` and
// rewrites the `Host` header to the local address, while setting
// `x-forwarded-proto: https` — which is exactly the `https://localhost:3000`
// hybrid that appeared. The merchant landed on a page their browser could not
// reach, after a connection that had actually succeeded.
//
// ── SO THE PUBLIC ORIGIN IS CONFIGURATION, NOT AN OBSERVATION ──
//
// `NEXTAUTH_URL` (or `AUTH_URL`) is already the app's declared public address —
// the one value you must set when serving through a tunnel, and the one
// NextAuth itself trusts for the same purpose. Preferring it is also strictly
// safer than the alternative: `Host` is a client-supplied header, so deriving a
// redirect target from it makes every absolute URL this app emits depend on
// something the caller controls.
//
// ── WHAT THIS IS NOT ──
//
// It is NOT the OAuth `redirect_uri`. That still comes from
// `META_OAUTH_REDIRECT_URI` alone, is still checked byte-for-byte by
// `lib/oauth/redirect-uri.ts`, and is not touched here — this decides only
// where OUR OWN UI redirect points after the exchange is finished. Nothing
// about the consent screen, the state, the nonce or the token exchange changes.
//
// ORIGIN ONLY. A configured value carrying a path, query or fragment
// contributes just its origin, because every path this app redirects to is
// already absolute from the root. A configured value that is unusable is
// ignored in favour of the request — a misconfigured variable must degrade to
// today's behaviour, not to a broken redirect.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Read once here so a caller cannot disagree about which variable wins.
 *
 * Phase 3: `SHOPIFY_APP_URL` replaces the SaaS `NEXTAUTH_URL`/`AUTH_URL` (NextAuth is not
 * part of this app, and check-env forbids those keys). It is the app's declared public
 * address. Phase 0b found the Shopify CLI does not inject it into the dev web process, so
 * an unset value falls back to the request, exactly as before. (Phase 6 re-points the
 * OAuth return at the Shopify admin, S7.)
 */
export function configuredAppUrl(): string | undefined {
  return process.env.SHOPIFY_APP_URL;
}

/**
 * The origin of a configured public URL, or null if there is none to use.
 *
 * Refuses anything that is not `http`/`https` with a host: a `file:` or
 * credential-bearing value is a configuration error, and using it would send a
 * merchant somewhere stranger than the localhost this exists to fix.
 */
export function publicOriginFrom(configuredUrl: string | undefined): string | null {
  if (typeof configuredUrl !== "string" || configuredUrl.trim().length === 0) return null;

  try {
    const url = new URL(configuredUrl.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.hostname.length === 0) return null;
    // Credentials in a configured app URL are never legitimate, and `origin`
    // would silently drop them — so refuse the value rather than half-use it.
    if (url.username.length > 0 || url.password.length > 0) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * The origin to build this app's own absolute URLs from.
 *
 * The configured public URL when there is a usable one; otherwise the request's
 * own origin, which is correct for localhost development and for any
 * deployment serving its real host.
 */
export function resolveAppOrigin(
  requestUrl: string,
  configuredUrl: string | undefined = configuredAppUrl(),
): string {
  return publicOriginFrom(configuredUrl) ?? new URL(requestUrl).origin;
}

/**
 * An absolute URL to one of this app's own pages, with query parameters.
 *
 * `path` is always one of OUR literal paths — never a value from the request —
 * so this cannot become an open redirect: a caller has no way to pass an
 * absolute URL through it. `new URL(path, origin)` would honour an absolute
 * `path` and ignore the origin entirely, which is why that is asserted by test
 * rather than left to convention.
 */
export function appUrl(
  requestUrl: string,
  path: string,
  params: Record<string, string> = {},
  configuredUrl: string | undefined = configuredAppUrl(),
): URL {
  const origin = resolveAppOrigin(requestUrl, configuredUrl);
  const url = new URL(path, origin);

  // A path that resolved to a different origin was not one of ours. Refusing
  // is right: the caller passed something it should not have, and quietly
  // redirecting off-site is the failure this check exists to make impossible.
  if (url.origin !== origin) {
    throw new Error("An app redirect path must be relative to this app's own origin.");
  }

  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url;
}

// Phase 6 (S7): the SaaS `checkOAuthReturnOrigin` start-route refusal was removed. It
// existed because the SaaS callback needed the login cookie of the host a flow started on;
// here the launch URL is built on the redirect URI's own origin (lib/oauth/launch.ts), so
// the nonce cookie and the callback are always on the same host by construction.
