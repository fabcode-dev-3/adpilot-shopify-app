import type { ConnectionErrorCode } from "../domain/vocabulary";

// ─────────────────────────────────────────────────────────────────────────────
// META GRAPH ERRORS → THE CLOSED CODE SET. **NO PAYLOAD SURVIVES.**
//
// The same two rules as `lib/google-ads/error-details.ts`, for the same
// reasons, and they are worth restating because Meta's error bodies are worse:
//
//   1. THE PROVIDER'S TEXT NEVER ESCAPES. A Graph error carries
//      `error.message`, `error.error_user_msg`, `error.fbtrace_id` and often an
//      echo of the request — which for a campaign mutate is the merchant's own
//      targeting and budget. None of it is logged, stored or returned. The app
//      keeps a CODE from a closed set and writes its own sentence.
//   2. AN UNSEEN CODE IS NAMED, NEVER DIAGNOSED. It maps to `unknown`, which
//      blocks nothing and concludes nothing — "a failed read is never a
//      finding". Guessing that an unrecognised error means a dead token would
//      tell a merchant to re-authorize a connection that is fine.
//
// ── WHY THE MAPPING IS ON (code, subcode) AND NOT ON THE MESSAGE ──
//
// Meta's numeric codes are stable; its messages are localised and rewritten.
// `code: 190` alone is "access token problem", and only the SUBCODE says which:
// 458 means the user removed the app, 460 that the password changed, 463 that
// the token expired, 467 that it was invalidated. Those are four different
// sentences for a merchant, and collapsing them to "reconnect" loses the one
// piece of information that tells them why.
//
// PURE: no I/O, no logging, no throw. Junk in, `unknown` out.
// ─────────────────────────────────────────────────────────────────────────────

export interface ClassifiedMetaError {
  code: ConnectionErrorCode;
  /** OUR sentence for a merchant. Never Meta's. */
  message: string;
  /** Does the credential itself need replacing? */
  requiresReconnect: boolean;
  /**
   * Should the caller try again later? Distinct from `requiresReconnect`: a
   * rate limit is retryable and needs no reconnect; a removed app is the
   * reverse.
   */
  retryable: boolean;
}

export const UNKNOWN_META_ERROR: ClassifiedMetaError = {
  code: "unknown",
  message:
    "Meta returned an error this app does not recognise. Nothing about your account " +
    "has been concluded and nothing was changed. Try again shortly.",
  requiresReconnect: false,
  retryable: true,
};

const TOKEN_DEAD: Omit<ClassifiedMetaError, "message"> = {
  code: "invalid_grant",
  requiresReconnect: true,
  retryable: false,
};

/**
 * `code: 190` subcodes — the four distinct reasons a Meta token stops working.
 *
 * Each gets its own sentence because each has a different cause the merchant
 * can recognise, and "reconnect" is only half an answer without it.
 */
const TOKEN_SUBCODES: Readonly<Record<number, ClassifiedMetaError>> = {
  458: {
    ...TOKEN_DEAD,
    message:
      "This app's access was removed from your Facebook account, so its Meta connection " +
      "no longer works. Reconnect to restore it.",
  },
  459: {
    ...TOKEN_DEAD,
    message:
      "Facebook is asking you to re-verify your account before this connection can be " +
      "used again. Complete that on Facebook, then reconnect here.",
  },
  460: {
    ...TOKEN_DEAD,
    message:
      "Your Facebook password changed, which invalidates this connection. Reconnect to " +
      "restore it.",
  },
  463: {
    ...TOKEN_DEAD,
    message:
      "This Meta connection has expired. Meta access lasts about 60 days — reconnect to " +
      "restore it.",
  },
  464: {
    ...TOKEN_DEAD,
    message:
      "Your Facebook account is not confirmed, so this connection cannot be used. " +
      "Confirm it on Facebook, then reconnect here.",
  },
  467: {
    ...TOKEN_DEAD,
    message:
      "This Meta connection was invalidated by Facebook. Reconnect to restore it.",
  },
};

/** A request Meta refused for one of its SETTINGS. The connection is fine. */
const INVALID_REQUEST: ClassifiedMetaError = {
  code: "invalid_request",
  message:
    "Meta refused one of this campaign's settings, so it was not created. Your Meta " +
    "connection is fine — change the setting and launch again.",
  requiresReconnect: false,
  retryable: false,
};

/** An OAuthException with a code this app does not recognise. Not a token verdict. */
const UNKNOWN_REFUSAL: ClassifiedMetaError = {
  code: "unknown",
  message:
    "Meta refused this request for a reason this app does not recognise. Your connection " +
    "has not been marked as broken — try again, and if it repeats, check the campaign's settings.",
  requiresReconnect: false,
  retryable: false,
};

/**
 * `code: 100` subcodes this app recognises, each with OUR sentence.
 *
 * 1885272 measured live on 2026-09-24: an INR ad set at ₹25/day was refused
 * "Budget Is Too Low" (Meta's minimum there was ₹96.33). The minimum depends on
 * the account's currency and the optimisation goal, so no figure is stated.
 */
const PARAMETER_SUBCODES: Readonly<Record<number, ClassifiedMetaError>> = {
  // MEASURED LIVE 2026-12-11 with a validate-only ad creative: Meta answered #100 / 1885183,
  // "Ads creative post was created by an app that is in development mode". The campaign
  // validated; only the Page-post creative was refused. It is the APP's mode, not the merchant's
  // settings or connection, so it is not a reconnect verdict and says exactly what to change.
  1885183: {
    code: "app_in_development",
    message:
      "Meta will not create this ad yet, because the Meta app AutoAds AI connects through is " +
      "still in Development mode — Meta only lets a Live app create an ad from a Page post. " +
      "Nothing was created, and your connection and ad settings are fine. In Meta for " +
      "Developers, open this app, switch App Mode to Live (its Basic settings must be " +
      "complete first), then validate and launch again.",
    requiresReconnect: false,
    retryable: false,
  },
  1885272: {
    code: "budget_too_low",
    message:
      "Meta refused the ad set because its daily budget is below Meta's minimum for this " +
      "ad account. Raise the daily budget on the Campaign step, then launch again — the " +
      "campaign already created on Meta is reused, not duplicated.",
    requiresReconnect: false,
    retryable: false,
  },
};

/**
 * PERMISSION SUBCODES (#200). Scoped to code 200 like the others are to theirs.
 *
 * 1487194 is Meta refusing to create an ad creative for the Page from this ad
 * account. MEASURED 2026-09-24 on a connection holding all five required
 * permissions, full Page tasks (ADVERTISE included) and the Page listed in the
 * ad account's `promote_pages`: a minimal validate-only creative was still
 * refused, while the Page and the ad account sat in two different Business
 * Managers. A reconnect cannot change that, so this is NOT a reconnect verdict
 * and does not mark the connection broken.
 */
const PERMISSION_SUBCODES: Readonly<Record<number, ClassifiedMetaError>> = {
  1487194: {
    code: "permission_denied",
    message:
      // Re-measured 2026-09-25: the same refusal came back for a Page in the ad
      // account's OWN Business while the account was unsettled — so a business
      // mismatch is one cause, not the cause, and the sentence says both.
      "Meta will not let this ad account create ads for your Facebook Page. If Check " +
      "connection shows every permission granted, reconnecting will not fix this. It " +
      "usually means one of two things: the ad account is not in good standing (for " +
      "example it has an unpaid balance), or the Page is not shared with the ad account's " +
      "Meta Business. Settle the account in Meta Ads Manager, or in Meta Business settings " +
      "give the ad account's business access to the Page, then press Validate with Meta " +
      "again.",
    requiresReconnect: false,
    retryable: false,
  },
};

/**
 * Top-level Graph codes.
 *
 * `4`/`17`/`80004` are throttles and are RETRYABLE WITHOUT A RECONNECT — the
 * distinction that keeps a rate limit from being reported to a merchant as a
 * broken connection.
 */
const TOP_LEVEL: Readonly<Record<number, ClassifiedMetaError>> = {
  102: {
    ...TOKEN_DEAD,
    message: "This Meta connection is no longer valid. Reconnect to restore it.",
  },
  190: {
    ...TOKEN_DEAD,
    message: "This Meta connection is no longer valid. Reconnect to restore it.",
  },
  200: {
    code: "permission_denied",
    message:
      // THE AD ACCOUNT OR THE PAGE. A Page-backed creative refused for a missing
      // Page permission arrives as this same code (subcode 1487194), and naming
      // only the ad account sent a merchant with a full MANAGE role on it to
      // check the wrong thing.
      "Your Facebook account does not have permission for this action — on the ad " +
      "account, or on the Facebook Page the ad runs from. Reconnect and leave every " +
      "permission enabled, and check you can manage both.",
    requiresReconnect: true,
    retryable: false,
  },
  3: {
    code: "insufficient_scope",
    message:
      "This Meta connection is missing a permission it needs. Reconnect and leave every " +
      "permission enabled on the consent screen.",
    requiresReconnect: true,
    retryable: false,
  },
  4: {
    code: "rate_limited",
    message:
      "Meta is rate-limiting this app right now. Nothing was changed — this will be " +
      "retried automatically.",
    requiresReconnect: false,
    retryable: true,
  },
  17: {
    code: "rate_limited",
    message:
      "Meta is rate-limiting this ad account right now. Nothing was changed — this will " +
      "be retried automatically.",
    requiresReconnect: false,
    retryable: true,
  },
  32: {
    code: "rate_limited",
    message:
      "Meta is rate-limiting this Page right now. Nothing was changed — this will be " +
      "retried automatically.",
    requiresReconnect: false,
    retryable: true,
  },
  341: {
    code: "rate_limited",
    message:
      "Meta has temporarily limited this action. Nothing was changed — this will be " +
      "retried automatically.",
    requiresReconnect: false,
    retryable: true,
  },
  368: {
    code: "account_suspended",
    message:
      "Facebook has temporarily blocked this action on your account. This is a Facebook " +
      "restriction and it has to be resolved there; nothing was changed here.",
    requiresReconnect: false,
    retryable: false,
  },
  1487390: {
    code: "account_suspended",
    message:
      "This Meta ad account is disabled, so campaigns cannot be managed on it. That has " +
      "to be resolved in Meta Business Manager.",
    requiresReconnect: false,
    retryable: false,
  },
  2635: {
    code: "service_disabled",
    message:
      "This app is calling a Meta API version that is no longer supported. That is our " +
      "configuration, not your account — nothing about it has been concluded.",
    requiresReconnect: false,
    retryable: false,
  },
};

/**
 * Classify anything.
 *
 * Accepts a Graph error body, an `Error`, an HTTP status carrier, or junk. The
 * one guarantee: what comes out is from the closed set and contains no input.
 */
export function classifyMetaError(input: unknown): ClassifiedMetaError {
  // ── ALREADY CLASSIFIED? RETURN IT. ────────────────────────────────────────
  //
  // THIS UNWRAP IS A BUG FIX, NOT AN OPTIMISATION, AND IT WAS FOUND BY A LIVE
  // GRAPH CALL. `lib/meta-ads/api.ts` classifies a Graph error body correctly
  // and throws a `MetaGraphError` carrying the verdict — and the credential
  // boundary's own catch then called this function ON THE WRAPPER. A wrapper
  // has no `code`, no `error_subcode` and no `type`, so the correct
  // classification was computed and immediately discarded in favour of
  // `unknown`.
  //
  // `unknown` carries `requiresReconnect: false`, which meant **a revoked Meta
  // token never degraded the connection to `error` from an ordinary API call**
  // — it only did so through `verifyMetaConnection`, which has its own explicit
  // path. That is exactly the silent-failure class v1 §3.3 warns about: the app
  // discovers a dead credential when a cron fails rather than when it happens.
  //
  // Fixed HERE rather than in the boundary's catch, because the classifier is
  // the layer that owns "what does this failure mean" and every future caller
  // gets it for free.
  const preclassified = alreadyClassified(input);
  if (preclassified) return preclassified;

  const error = extractError(input);

  if (error === null) {
    // A network-level failure has no Graph body at all.
    if (isNetworkish(input)) {
      return {
        code: "network",
        message:
          "Meta could not be reached. Nothing was changed and nothing about your account " +
          "has been concluded.",
        requiresReconnect: false,
        retryable: true,
      };
    }
    return UNKNOWN_META_ERROR;
  }

  // The subcode is more specific than the code, so it wins where present.
  // TOKEN SUBCODES ONLY UNDER THE TOKEN CODES. A subcode is scoped to its code,
  // and reading one under an unrelated code would be guessing.
  if (typeof error.subcode === "number" && (error.code === 190 || error.code === 102 || error.code === undefined)) {
    const bySubcode = TOKEN_SUBCODES[error.subcode];
    if (bySubcode) return bySubcode;
  }

  // AN INVALID PARAMETER (#100) — the request, not the connection. The subcode
  // names which setting where it is one this app recognises.
  if (error.code === 100) {
    const bySubcode = typeof error.subcode === "number" ? PARAMETER_SUBCODES[error.subcode] : undefined;
    return bySubcode ?? INVALID_REQUEST;
  }

  if (error.code === 200 && typeof error.subcode === "number") {
    const bySubcode = PERMISSION_SUBCODES[error.subcode];
    if (bySubcode) return bySubcode;
  }

  if (typeof error.code === "number") {
    const byCode = TOP_LEVEL[error.code];
    if (byCode) return byCode;
  }

  // `type: "OAuthException"` with an unmapped code is still an auth failure —
  // the class is reliable even when the specific code is not.
  // `type: "OAuthException"` IS NOT A DEAD TOKEN. Meta returns that type for
  // nearly every error — an invalid parameter included — so treating it as one
  // turned "your budget is too low" (#100 / 1885272) into `invalid_grant`,
  // marked a working connection as broken and told the merchant to reconnect.
  // Only the token codes above (190, 102 and their subcodes) mean that. An
  // unrecognised OAuthException is NAMED as unrecognised, never diagnosed.
  if (error.type === "OAuthException") {
    return UNKNOWN_REFUSAL;
  }

  // HTTP status is the last resort, and only for the two unambiguous classes.
  if (error.status === 401 || error.status === 403) {
    return {
      code: "unauthenticated",
      message: "This Meta connection was rejected by Meta. Reconnect to restore it.",
      requiresReconnect: true,
      retryable: false,
    };
  }
  if (error.status === 429) {
    return {
      code: "rate_limited",
      message:
        "Meta is rate-limiting this app right now. Nothing was changed — this will be " +
        "retried automatically.",
      requiresReconnect: false,
      retryable: true,
    };
  }

  return UNKNOWN_META_ERROR;
}

/**
 * Recognise a verdict this module already produced.
 *
 * Duck-typed on the SHAPE rather than on `instanceof MetaGraphError`, so this
 * module keeps its zero imports and stays pure — and so it also unwraps a
 * verdict that travelled through a serialization boundary (a job payload, a
 * structured log) and is no longer the original class.
 */
function alreadyClassified(input: unknown): ClassifiedMetaError | null {
  if (input === null || typeof input !== "object") return null;
  const candidate = (input as { classified?: unknown }).classified;
  if (candidate === null || typeof candidate !== "object") return null;
  const c = candidate as Record<string, unknown>;
  const valid =
    typeof c.code === "string" &&
    typeof c.message === "string" &&
    typeof c.requiresReconnect === "boolean" &&
    typeof c.retryable === "boolean";
  return valid ? (candidate as ClassifiedMetaError) : null;
}

interface ExtractedError {
  code?: number;
  subcode?: number;
  type?: string;
  status?: number;
}

/**
 * Pull ONLY the numeric codes and the type out of whatever was passed.
 *
 * Deliberately narrow: `message`, `error_user_msg`, `error_user_title`,
 * `fbtrace_id` and any request echo are never read, so they cannot be
 * accidentally carried into the returned object by a future edit.
 */
function extractError(input: unknown): ExtractedError | null {
  if (input === null || typeof input !== "object") return null;

  const root = input as Record<string, unknown>;
  const body = (root.error ?? root) as Record<string, unknown>;

  const code = numberOrUndefined(body.code);
  const subcode = numberOrUndefined(body.error_subcode ?? body.subcode);
  const type = typeof body.type === "string" ? body.type : undefined;
  const status = numberOrUndefined(
    root.status ?? (root.$metadata as Record<string, unknown> | undefined)?.httpStatusCode,
  );

  if (code === undefined && subcode === undefined && type === undefined && status === undefined) {
    return null;
  }
  return { code, subcode, type, status };
}

function numberOrUndefined(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  // Graph sometimes serializes codes as strings.
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return undefined;
}

function isNetworkish(input: unknown): boolean {
  if (input instanceof Error) {
    return (
      input.name === "AbortError" ||
      input.name === "TypeError" ||
      /^(FetchError|MetaRequestError)$/.test(input.name)
    );
  }
  return false;
}

/** True when the classified failure means the stored credential is dead. */
export function metaErrorRequiresReconnect(classified: ClassifiedMetaError): boolean {
  return classified.requiresReconnect;
}

/**
 * OUR sentence for a STORED classified code — a pipeline's `lastErrorCode`.
 *
 * Only the code is ever persisted (never Meta's message), so the screen reads
 * the sentence back from here. An unrecognised code is named, not diagnosed.
 */
export function describeMetaFailureCode(code: string | null | undefined): string {
  switch (code) {
    case "budget_too_low":
      return PARAMETER_SUBCODES[1885272].message;
    case "app_in_development":
      return PARAMETER_SUBCODES[1885183].message;
    case "invalid_request":
      return INVALID_REQUEST.message;
    case "invalid_grant":
      return "Meta reported this connection's token as no longer valid. Reconnect, then launch again.";
    case "permission_denied":
      return TOP_LEVEL[200].message;
    case "insufficient_scope":
      return TOP_LEVEL[3].message;
    case "rate_limited":
      return "Meta was rate-limiting this ad account. Launch again in a few minutes.";
    case "assets":
      return (
        "Meta reported a problem with this campaign's ad account or Facebook Page — for " +
        "example an unpaid balance, or a Page this ad account cannot run ads from — so " +
        "nothing further was sent. Open Preview & launch to see exactly what, and fix it on " +
        "the Meta connection screen."
      );
    case "not_ready":
      return "The launch was stopped before anything was sent, because the campaign was no longer ready. Open the review to see why.";
    case null:
    case undefined:
    case "":
      return "The launch did not finish.";
    default:
      return `The launch failed with the classified code "${code}".`;
  }
}
