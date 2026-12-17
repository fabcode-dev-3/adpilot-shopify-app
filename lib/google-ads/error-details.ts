import type { ConnectionErrorCode } from "../domain/vocabulary";
import { refusalLocationsOf, type RefusalLocation } from "./refusal-location";

// ─────────────────────────────────────────────────────────────────────────────
// Classify a Google failure into OUR closed code set, and produce a sentence
// safe to show a user.
//
// PURE: no I/O, no `google-ads-api` import — so it is testable and importable
// from anywhere, including a client bundle.
//
// TWO RULES, both from `google-adsPilot`'s own SERVICE_DISABLED entry:
//
//   1. AN UNRECOGNISED REASON IS NAMED, NEVER DIAGNOSED. Inventing a cause for
//      a code we have not seen is how a support thread starts with the wrong
//      premise. Unknown maps to `unknown`, which — per the standing rule — must
//      block nothing and recommend nothing.
//
//   2. THE RAW PAYLOAD NEVER SURVIVES. Only a code and our own sentence come
//      out of here. A provider's `error_description` can echo request
//      parameters, and `metadata` values can be objects that render as
//      `[object Object]` in front of a user.
//
// The reference recovered its own diagnosis by patching the library's decoder
// and dumping the payload. That TECHNIQUE is not ported — only the lesson.
// ─────────────────────────────────────────────────────────────────────────────

export interface ClassifiedGoogleError {
  code: ConnectionErrorCode;
  /** Safe to show a user. */
  message: string;
  /**
   * Does this failure mean the CREDENTIAL is dead, so the Workspace must
   * reconnect? Distinguished from a transient or configuration failure, because
   * telling a user to reconnect over a rate limit is wrong advice and telling
   * them nothing over a revoked token leaves a silently broken connection.
   */
  requiresReconnect: boolean;
  /**
   * Google READ the request and said no (an HTTP 400 with a body we could not name).
   * A flag only: the reason itself is never passed on. It separates "Google refused
   * this" from "Google could not be reached", which need different headings.
   */
  googleRefused?: boolean;
  /** Enum names Google reported with a refusal (identifiers only, never its prose). */
  refusalCodes?: string[];
  /** What the user can change to get past this refusal. */
  refusalFixes?: string[];
  /** Where in our request Google objected: positions and field names only. */
  refusalLocations?: RefusalLocation[];
}

/** A failure we could not read at all. Blocks nothing, diagnoses nothing. */
export const UNKNOWN_GOOGLE_ERROR: ClassifiedGoogleError = {
  code: "unknown",
  message:
    "Google could not be read just now. Nothing about this account has been " +
    "changed or concluded — try again shortly.",
  requiresReconnect: false,
};

/** Shown for any reason we have not written guidance for. */
export const GENERIC_REFUSAL_FIXES: string[] = [
  "Check the campaign's name, daily budget, keywords and ad copy for anything unusual (symbols, very long text, empty fields).",
  "Fix what you find, then press Validate with Google again.",
  "If you cannot see the cause, press “Ask the assistant what this means” below and include the reason code.",
];

/** Google answered 400 with a reason we do not recognise: it read the request and refused it. */
export const GOOGLE_REFUSED_ERROR: ClassifiedGoogleError = {
  code: "unknown",
  message:
    "Google reviewed this campaign and did not accept it, so nothing was created or changed. " +
    "The reason comes from Google and is not shown here. Check the campaign's name, budget, " +
    "keywords and ad copy for anything unusual, then check again.",
  requiresReconnect: false,
  googleRefused: true,
  refusalFixes: GENERIC_REFUSAL_FIXES,
};

const ENUM_NAME = /^[A-Z][A-Z0-9_]{2,80}$/;

/**
 * What a refusal means and what to change, for reasons we are sure about. A reason not
 * listed is shown by its code with the generic steps below, never guessed at.
 */
const REFUSAL_GUIDE: Record<string, { meaning: string; fix: string }> = {
  DUPLICATE_CAMPAIGN_NAME: {
    meaning: "A campaign with this name already exists on the Google Ads account (a removed campaign keeps its name).",
    fix: "Rename the campaign (Edit on the campaign) so the name is new, then check again.",
  },
  REQUIRED: {
    meaning: "A setting Google requires was left empty.",
    fix: "Look at “Where Google found it” to see which setting. If it is one you fill in (a name, budget, text or feed label), fill it in. If it is a setting AutoAds AI sets for you, it is a gap in AutoAds AI, not something you did wrong: send us this message.",
  },
  RESOURCE_NOT_FOUND: {
    meaning: "An item points at something Google did not create.",
    fix: "This is usually a knock-on effect of another problem in the same list, because Google stops at the first failure. Fix the other reasons first and check again.",
  },
  DUPLICATE_ADGROUP_NAME: {
    meaning: "Two ad groups have the same name.",
    fix: "Rename one of the ad groups on the Keywords step so every ad group has its own name.",
  },
  DUPLICATE_ELEMENT: {
    meaning: "The same headline, description or keyword appears more than once.",
    fix: "On the Ad copy step make every headline and every description different, then check again.",
  },
  TOO_LONG: {
    meaning: "A piece of text is longer than Google allows.",
    fix: "Shorten your headlines (30 characters max) and descriptions (90 characters max) on the Ad copy step.",
  },
  TOO_SHORT: {
    meaning: "A piece of text is shorter than Google allows.",
    fix: "Make sure every headline and description has real text in it on the Ad copy step.",
  },
  POLICY_FINDING: {
    meaning: "Part of the ad breaks one of Google's advertising policies.",
    fix: "Re-read your ad copy for claims Google dislikes (best, guaranteed, free, medical or money promises), rewrite them plainly, and run the policy review on the Ad copy step.",
  },
  POLICY_ERROR: {
    meaning: "Part of the ad breaks one of Google's advertising policies.",
    fix: "Re-read your ad copy for claims Google dislikes (best, guaranteed, free, medical or money promises), rewrite them plainly, and run the policy review on the Ad copy step.",
  },
  KEYWORD_HAS_INVALID_CHARS: {
    meaning: "A keyword contains a character Google does not accept.",
    fix: "On the Keywords step remove symbols such as ! @ % ^ * ( ) from your keywords, leaving only letters, numbers and spaces.",
  },
  KEYWORD_HAS_TOO_MANY_WORDS: {
    meaning: "A keyword has too many words (the limit is 10).",
    fix: "On the Keywords step shorten the longest keywords to 10 words or fewer.",
  },
  INVALID_KEYWORD_TEXT: {
    meaning: "A keyword has text Google does not accept.",
    fix: "On the Keywords step check your keywords for symbols or empty entries and remove them.",
  },
  RESOURCE_LIMIT: {
    meaning: "The Google Ads account has reached a limit on how many of something it can hold.",
    fix: "Remove old campaigns, ad groups or keywords you no longer use in Google Ads, then check again.",
  },
};


/**
 * Enum names from a Google error body's `errors[].errorCode`, capped at 5. Only values
 * shaped like an enum identifier survive, so none of Google's free text can pass.
 */
export function refusalCodesOf(body: unknown): string[] {
  if (body === null || typeof body !== "object") return [];
  const root = unwrapGoogleErrorEnvelope(body as Record<string, unknown>);
  const lists: unknown[] = [root.errors];
  if (Array.isArray(root.details)) {
    for (const d of root.details) {
      if (d !== null && typeof d === "object") lists.push((d as Record<string, unknown>).errors);
    }
  }
  const out: string[] = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const code = (item as { errorCode?: unknown } | null)?.errorCode;
      if (code === null || typeof code !== "object") continue;
      for (const value of Object.values(code as Record<string, unknown>)) {
        if (typeof value === "string" && ENUM_NAME.test(value) && !out.includes(value)) out.push(value);
      }
    }
  }
  return out.slice(0, 5);
}

/** The field paths Google reported, sanitised to positions and field names. */
export function refusalLocationsFromBody(body: unknown): RefusalLocation[] {
  if (body === null || typeof body !== "object") return [];
  const root = unwrapGoogleErrorEnvelope(body as Record<string, unknown>);
  const lists: unknown[] = [root.errors];
  if (Array.isArray(root.details)) {
    for (const d of root.details) {
      if (d !== null && typeof d === "object") lists.push((d as Record<string, unknown>).errors);
    }
  }
  const out: RefusalLocation[] = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const loc = refusalLocationsOf(item);
      if (loc) out.push(loc);
    }
  }
  return out.slice(0, 10);
}

/** The refusal classification: Google's reason in plain words, and what to change. */
export function googleRefusedError(codes: string[], locations: RefusalLocation[] = []): ClassifiedGoogleError {
  if (codes.length === 0) return GOOGLE_REFUSED_ERROR;

  // AN APP GOOGLE CANNOT FIND. Google looks the app up in the chosen store and
  // answers RESOURCE_NOT_FOUND on `app_campaign_setting.app_id`; every other
  // RESOURCE_NOT_FOUND in the same answer is only the rest of the batch pointing
  // at the campaign that was therefore never made. Measured 2026-12-02 against a
  // draft whose app id was `com.example.app`. Said plainly, because the generic
  // "points at something Google did not create" sends a merchant hunting.
  if (
    locations.some(
      (location) => location.code === "RESOURCE_NOT_FOUND" && location.path[location.path.length - 1] === "app_id",
    )
  ) {
    return {
      ...GOOGLE_REFUSED_ERROR,
      message:
        "Google could not find this app in the store you chose, so nothing was created or changed. " +
        "Check the app ID: it must be an app that is published in that store (an Android package " +
        "name such as com.company.app, or the number from an App Store link). (RESOURCE_NOT_FOUND)",
      refusalCodes: codes,
      refusalLocations: locations,
      refusalFixes: [
        "Open the app's page in Google Play or the App Store and copy its link — that link always works.",
        "On the Campaigns page press Edit on this campaign, paste the link into “App ID or store link” (and pick the right store), save, then check again.",
        "An app that is not yet published cannot be promoted with an App campaign.",
      ],
    };
  }

  const known = codes.filter((c) => REFUSAL_GUIDE[c]);
  const reasons = codes.map((c) => (REFUSAL_GUIDE[c] ? `${REFUSAL_GUIDE[c].meaning} (${c})` : c));
  const fixes = [...new Set(known.map((c) => REFUSAL_GUIDE[c].fix))];
  return {
    ...GOOGLE_REFUSED_ERROR,
    message:
      "Google did not accept this campaign, so nothing was created or changed. " +
      `Reason from Google: ${reasons.join(" ")}`,
    refusalCodes: codes,
    refusalLocations: locations,
    // Unlisted reasons get the generic steps as well, so there is always something to do.
    refusalFixes: known.length === codes.length ? fixes : [...fixes, ...GENERIC_REFUSAL_FIXES],
  };
}

/**
 * Classify from an error-ish value.
 *
 * Reads only a small number of NAMED string fields, never the whole object, and
 * matches on stable identifiers rather than on prose.
 */
export function classifyGoogleError(err: unknown): ClassifiedGoogleError {
  // ── ALREADY CLASSIFIED? RETURN IT. ────────────────────────────────────────
  //
  // THE SAME BUG FIX AS `lib/meta-ads/error-details.ts`, found the same way and
  // present here since `lib/google-ads/api.ts` was written in Step 5.
  // `sendRequest` classifies a Google error body and throws a
  // `GoogleAdsRequestError` carrying the verdict; `withGoogleAccessToken`'s
  // catch then re-classified THE WRAPPER, which has no `code`, `reason` or
  // `status` — so the right answer was computed and thrown away for `unknown`.
  //
  // `unknown` has `requiresReconnect: false`, so **a revoked refresh token
  // never degraded the connection to `error` from an ordinary Ads API call.**
  // Duck-typed on the shape so this module keeps its purity and also unwraps a
  // verdict that has been through a serialization boundary.
  if (err !== null && typeof err === "object") {
    const candidate = (err as { classified?: unknown }).classified;
    if (candidate !== null && typeof candidate === "object") {
      const c = candidate as Record<string, unknown>;
      if (
        typeof c.code === "string" &&
        typeof c.message === "string" &&
        typeof c.requiresReconnect === "boolean"
      ) {
        return candidate as ClassifiedGoogleError;
      }
    }
  }

  const reason = extractReason(err);

  switch (reason) {
    case "invalid_grant":
      return {
        code: "invalid_grant",
        message:
          "This Google connection is no longer authorized — the permission was " +
          "withdrawn in the Google account, or it expired. Reconnect to continue.",
        requiresReconnect: true,
      };

    case "insufficient_scope":
    case "ACCESS_TOKEN_SCOPE_INSUFFICIENT":
      return {
        code: "insufficient_scope",
        message:
          "This connection was not granted the access this feature needs. " +
          "Reconnect and approve the requested permission.",
        requiresReconnect: true,
      };

    case "unauthorized_client":
      return {
        code: "invalid_grant",
        message:
          "This connection was made with an older Google app configuration and can " +
          "no longer be used. Reconnect to continue.",
        requiresReconnect: true,
      };

    case "UNAUTHENTICATED":
    case "invalid_client":
      return {
        code: "unauthenticated",
        message:
          "Google rejected this request's credentials. Reconnect the account; if it " +
          "keeps happening this is a server configuration problem.",
        requiresReconnect: true,
      };

    case "PERMISSION_DENIED":
    case "USER_PERMISSION_DENIED":
      return {
        code: "permission_denied",
        message:
          "The connected Google account does not have permission for this Ads " +
          "account. Reconnect with an account that does.",
        requiresReconnect: true,
      };

    case "SERVICE_DISABLED":
      return {
        code: "service_disabled",
        // Deliberately does NOT include the activation URL or the project
        // number: those come from the provider's payload, and this project does
        // not pass provider payloads to users. The server log carries the code;
        // an operator looks it up.
        message:
          "The Google Ads API is not enabled for this application. This is a server " +
          "configuration problem — nothing is wrong with your Google account or your " +
          "campaign data.",
        requiresReconnect: false,
      };

    case "CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION":
      return {
        // Reuses `service_disabled`: like a disabled API this is a SERVER
        // configuration problem, not a connection one — reconnecting changes nothing.
        code: "service_disabled",
        message:
          "Google has not approved this application's Google Cloud project to work on real " +
          "Google Ads accounts yet. This is a server setup problem: the project that owns the " +
          "OAuth client needs Basic access (applied for in the Google Cloud console, under " +
          "Google Ads API). Nothing is wrong with your Google account or your campaign.",
        requiresReconnect: false,
      };

    case "RESOURCE_EXHAUSTED":
    case "RATE_EXCEEDED":
    case "rate_limit_exceeded":
      return {
        code: "rate_limited",
        message: "Google is rate-limiting requests right now. Try again shortly.",
        requiresReconnect: false,
      };

    case "CUSTOMER_NOT_ENABLED":
    case "ACCOUNT_SUSPENDED":
      return {
        code: "account_suspended",
        message:
          "Google reports this Ads account as not active. Check the account's status " +
          "in Google Ads.",
        requiresReconnect: false,
      };

    case "NETWORK":
      return {
        code: "network",
        message: "Could not reach Google. Try again shortly.",
        requiresReconnect: false,
      };

    default:
      return UNKNOWN_GOOGLE_ERROR;
  }
}

/**
 * Google's REST error body is always `{ error: {...} }`. Accept either that
 * envelope or the already-unwrapped inner object, so a caller need not know
 * which shape it is holding.
 *
 * FOUND BY RUNNING THE ACCOUNT PICKER AGAINST A REAL DEVELOPER TOKEN: every
 * real Google error — `sendRequest`'s own parsed `response.json()` body
 * included — carries the `error` wrapper. `extractReason` below never opened
 * it, so `e.reason` / `e.errors` were checked against the WRAPPER, which has
 * neither, and every real failure fell through to `unknown` regardless of
 * what Google actually said. Unwrapping first is what makes the fields below
 * reachable at all.
 */
function unwrapGoogleErrorEnvelope(e: Record<string, unknown>): Record<string, unknown> {
  const inner = e.error;
  return inner !== null && typeof inner === "object" && !Array.isArray(inner)
    ? (inner as Record<string, unknown>)
    : e;
}

/**
 * Read a named `errorCode` value out of a Google Ads `errors[]` array —
 * the shape carried by the `GoogleAdsFailure` error detail (e.g.
 * `errors[0].errorCode.authorizationError`).
 */
function namedErrorCode(errors: unknown): string | null {
  if (!Array.isArray(errors) || errors.length === 0) return null;
  const first = errors[0] as Record<string, unknown> | undefined;
  const errorCode = first?.errorCode;
  if (errorCode && typeof errorCode === "object") {
    const values = Object.values(errorCode as Record<string, unknown>);
    const named = values.find((v) => typeof v === "string" && v.length > 0);
    if (typeof named === "string") return named;
  }
  return null;
}

/**
 * Pull a stable reason identifier out of an error, looking only at named
 * fields.
 *
 * Recognises: our own OAuth `code`; a `google.rpc.ErrorInfo` `reason`, either
 * directly on the (unwrapped) error or nested one level inside `details[]`;
 * a `google.ads.googleads.*.errors.GoogleAdsFailure` detail's `errors[]`
 * array, either nested inside `details[]` or, for a caller that already
 * unwrapped one, directly on the object; the bare RPC `status` name as a last
 * resort; and the upstream library's masking TypeError — the reference
 * documented `service.js` reading `error.metadata.internalRepr.get(...)`
 * without an optional chain, which replaces Google's actionable message with
 * an opaque TypeError on any error whose `metadata` is a plain object.
 */
function extractReason(err: unknown): string | null {
  if (err === null || err === undefined) return null;

  if (typeof err === "string") return err;

  if (typeof err !== "object") return null;

  const e = unwrapGoogleErrorEnvelope(err as Record<string, unknown>);

  // Our own OAuth classification, passed through.
  if (typeof e.code === "string" && e.code.length > 0) return e.code;

  // google.rpc.ErrorInfo
  if (typeof e.reason === "string" && e.reason.length > 0) return e.reason;

  // The upstream library's masking TypeError. Recognised so it degrades to
  // `unknown` with an honest message rather than surfacing as raw JS noise.
  if (
    e.name === "TypeError" &&
    typeof e.message === "string" &&
    /reading 'get'/.test(e.message)
  ) {
    return null;
  }

  // Both error-detail shapes Google sends can be nested one level inside
  // `details[]`: `google.rpc.ErrorInfo` (a `reason` field) and
  // `GoogleAdsFailure` (an `errors[]` array).
  const details = e.details;
  if (Array.isArray(details)) {
    for (const d of details) {
      if (d === null || typeof d !== "object") continue;
      const detail = d as Record<string, unknown>;
      if (typeof detail.reason === "string" && detail.reason.length > 0) return detail.reason;
      const named = namedErrorCode(detail.errors);
      if (named) return named;
    }
  }

  // Nested error arrays directly on the object, for a caller that already
  // unwrapped a GoogleAdsFailure detail before calling this.
  const named = namedErrorCode(e.errors);
  if (named) return named;

  // Last resort: the bare RPC status name (`UNAUTHENTICATED`,
  // `PERMISSION_DENIED`, …), present even when there is no `details` array.
  if (typeof e.status === "string" && e.status.length > 0) return e.status;

  return null;
}
