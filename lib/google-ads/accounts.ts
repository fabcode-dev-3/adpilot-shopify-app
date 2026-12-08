import { classifyGoogleError, type ClassifiedGoogleError } from "./error-details";

// ─────────────────────────────────────────────────────────────────────────────
// The Google Ads ACCOUNT PICKER's data source.
//
// ─── WHY REST AND NOT THE `google-ads-api` PACKAGE ──────────────────────────
//
// The package was installed, inspected and REMOVED again. Its
// `listAccessibleCustomers(refreshToken)` takes a REFRESH TOKEN and performs
// its own exchange internally over gRPC. Using it would have meant handing the
// refresh token out of `lib/google-ads/credentials.ts`, which is the one module
// permitted to hold one — breaking the boundary in order to call a convenience
// wrapper around a single GET. It would also have pulled grpc and
// google-auth-library into any route that imported it, which
// `google-adsPilot/CLAUDE.md` records costing 583ms cold and producing 45
// module-not-found errors when a value import reached a client bundle.
//
// So this is a plain `fetch` with the SHORT-LIVED ACCESS TOKEN the credential
// boundary already mints. No new dependency, no refresh token outside the
// boundary, nothing dragged into a bundle.
//
// ─── THE API VERSION IS A VERIFICATION ITEM, NOT AN ASSUMPTION ──────────────
//
// `GOOGLE_ADS_API_VERSION` is a NAMED, ENV-OVERRIDABLE constant rather than a
// literal in a URL, because which version is current and supported is a fact
// about Google's documentation that this codebase must not answer from memory.
// It is register item V11, and it is now CLOSED — see below.
//
// VERIFIED AGAINST THE LIVE ENDPOINT (2026-09-09), by calling
// `customers:listAccessibleCustomers` with a real developer token and access
// token once per candidate version:
//
//     v18 v19 v20 v21 → 404, and the body is an HTML error PAGE, not JSON
//     v22 v23 v24 v25 → 200
//     v26             → 404 `NOT_FOUND` (JSON; not yet served)
//     v27 v28         → 404 HTML
//
// The previous default, `v21`, was SUNSET. That is the whole of the account
// picker's "customers: [], readable: false": the request 404'd, the 404's body
// was HTML so `response.json()` threw and was caught to `null`, and
// `classifyGoogleError(null)` has no named field to read and so returned
// `unknown` — a correct answer to "what did Google say" given a null, and a
// completely uninformative one. `v25` is the newest version Google serves.
//
// The consequence of being wrong again is still bounded by design: the call
// fails, the failure classifies to `unknown`, and `unknown` BLOCKS NOTHING AND
// CONCLUDES NOTHING — the picker reports that it could not read the account
// list and offers manual entry, exactly as the Merchant Center id does. A
// failed read is not a finding. But it is now also LOGGED (see
// `listAccessibleCustomers`), so the next sunset is one grep away instead of
// being invisible.
// ─────────────────────────────────────────────────────────────────────────────

/** Register item V11 — VERIFIED 2026-09-09 against the live endpoint. Override via env. */
export const DEFAULT_GOOGLE_ADS_API_VERSION = "v25";

export function googleAdsApiVersion(): string {
  const raw = process.env.GOOGLE_ADS_API_VERSION?.trim();
  if (!raw) return DEFAULT_GOOGLE_ADS_API_VERSION;

  // A MALFORMED OVERRIDE IS ANNOUNCED, NOT SILENTLY DISCARDED. `v10.0` was set
  // in a real `.env`; it fails this test, so the default was substituted with
  // no trace, and the operator's belief about which version was in use was
  // wrong for as long as it took to read this file. The value is a version
  // string, not a secret, so naming it is safe and is the point.
  if (!/^v[0-9]+$/.test(raw)) {
    console.warn(
      `[google-ads] ignoring malformed GOOGLE_ADS_API_VERSION=${raw} ` +
        `(expected e.g. "v25"); using ${DEFAULT_GOOGLE_ADS_API_VERSION}`,
    );
    return DEFAULT_GOOGLE_ADS_API_VERSION;
  }

  return raw;
}

function apiBase(): string {
  return `https://googleads.googleapis.com/${googleAdsApiVersion()}`;
}

export interface AccessibleCustomer {
  /** Digits only, as the API returns it in `customers/{id}`. */
  customerId: string;
}

export type AccountListResult =
  | { ok: true; customers: AccessibleCustomer[] }
  | { ok: false; classified: ClassifiedGoogleError };

/**
 * The customer ids this authorization can reach.
 *
 * THE RESULT IS TRANSIENT. It is rendered into a picker and discarded; only the
 * chosen `customerId` is ever persisted. Storing the list would be a
 * Google-data dump with no product requirement — §3.5.2 item 14 classifies it
 * TRANSIENT for exactly that reason.
 */
export async function listAccessibleCustomers(input: {
  accessToken: string;
  /** Optional: Google no longer requires one. Sent when configured. */
  developerToken?: string | null;
}): Promise<AccountListResult> {
  let response: Response;
  try {
    response = await fetch(`${apiBase()}/customers:listAccessibleCustomers`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        ...(input.developerToken ? { "developer-token": input.developerToken } : {}),
      },
    });
  } catch {
    return { ok: false, classified: classifyGoogleError({ code: "NETWORK" }) };
  }

  if (!response.ok) {
    // Read the body FOR CLASSIFICATION ONLY, the same way `lib/google-ads/api.ts`'s
    // `sendRequest` does — `classifyGoogleError` is what unwraps Google's
    // `{ error: {...} } ` envelope and reads its named fields. It is never
    // returned, never logged and never shown; only the classified code and our
    // own sentence come back out.
    const body = await response.json().catch(() => null);
    const classified = classifyGoogleError(body);

    // THE SERVER LOG CARRIES THE FACTS THE USER'S SENTENCE CANNOT.
    //
    // This line is why the sunset `v21` default took a live probe to find: the
    // 404 was returned as an HTML page, `response.json()` threw, the catch
    // turned it into `null`, and `classifyGoogleError(null)` correctly produced
    // `unknown` — leaving a `readable: false` with a generic reason and no
    // record anywhere of an HTTP status, a URL or a version.
    //
    // Logged: the HTTP status, the API version in the path, and OUR classified
    // code. NOT logged: the access token, the developer token, or any part of
    // the provider's body — the module header's rule that the raw payload never
    // survives is unchanged.
    console.error(
      `[google-ads] listAccessibleCustomers failed: HTTP ${response.status} ` +
        `version=${googleAdsApiVersion()} classified=${classified.code}` +
        (body === null ? " (body was not JSON — check the API version)" : ""),
    );

    return { ok: false, classified };
  }

  const body = (await response.json().catch(() => null)) as
    | { resourceNames?: string[] }
    | null;

  const customers = (body?.resourceNames ?? [])
    .map((name) => name.split("/")[1] ?? "")
    .filter((id) => /^[0-9]+$/.test(id))
    .map((customerId) => ({ customerId }));

  return { ok: true, customers };
}

/**
 * Format a 10-digit customer id the way Google's own UI does.
 *
 * Display only. The stored value stays digits-only, so nothing downstream has
 * to strip separators before putting it in a header.
 */
export function formatCustomerId(customerId: string): string {
  if (!/^[0-9]{10}$/.test(customerId)) return customerId;
  return `${customerId.slice(0, 3)}-${customerId.slice(3, 6)}-${customerId.slice(6)}`;
}

/** Digits only, 1–20. Used to validate a manually-entered id. */
export function isPlausibleCustomerId(value: string): boolean {
  const digits = value.replace(/[\s-]/g, "");
  return /^[0-9]{1,20}$/.test(digits);
}

export function normalizeCustomerId(value: string): string {
  return value.replace(/[\s-]/g, "");
}

/** The app-level developer token. Named, never valued, in any error. */
export function loadDeveloperToken(): string | null {
  const raw = process.env.GOOGLE_ADS_DEVELOPER_TOKEN?.trim();
  return raw && raw.length > 0 ? raw : null;
}
