import { withGoogleAccessToken, type GoogleAdsCallContext } from "./credentials";
import { classifyGoogleError, googleRefusedError, refusalCodesOf, refusalLocationsFromBody, UNKNOWN_GOOGLE_ERROR, type ClassifiedGoogleError } from "./error-details";
import { consumeRateLimit, type RateLimitedResource } from "../queue/rate-limit";
import { redisRateLimitStore } from "../queue/rate-limit-redis";
import { reserveWorkspaceCost, releaseWorkspaceCost, type CostVerdict } from "../queue/cost";
import { mongoCostLedger } from "../db/repo/usage";
import { googleAdsApiVersion } from "./accounts";
import type { MutateRequestBody } from "./campaign-plan";

// ─────────────────────────────────────────────────────────────────────────────
// THE METERED GOOGLE ADS TRANSPORT. **EVERY** Google Ads API call in this
// project goes through this module, and that is the point of it existing.
//
// CLAUDE.md measures the delta this project adds: `google-adsPilot`'s
// `client.ts` calls `getCustomer()` — six `process.env.GOOGLE_ADS_*` reads —
// from roughly FIFTY call sites, each of which becomes a workspace-scoped
// credential resolution here. Fifty places that must each resolve a credential,
// meter a rate limit, account for a cost and classify an error is fifty places
// to get one of those wrong. So there is one.
//
// WHAT EVERY CALL DOES, IN THIS ORDER, WITH NO WAY AROUND IT:
//
//   1. RATE LIMIT — per workspace, per resource, BEFORE the credential is even
//      resolved. Checked first deliberately: a throttled workspace should not
//      cause a token refresh, and refusing before touching the credential
//      boundary keeps a hot loop from hammering Google's token endpoint.
//   2. COST / OPERATION RESERVATION — per workspace, day and month. Google Ads
//      calls cost no money and are still metered, because the app-level
//      developer-token allowance is the scarce shared resource (register item
//      **V1**, whose "meanwhile" asks for exactly these counters).
//   3. CREDENTIAL RESOLUTION — through `withGoogleAccessToken`, which is the
//      ONLY module that decrypts. This function never sees a refresh token and
//      holds an access token only inside the callback.
//   4. THE REQUEST — REST, not the `google-ads-api` package (decision D21).
//   5. CLASSIFICATION — a closed error code. The provider's own payload never
//      escapes, is never logged and is never returned.
//   6. RELEASE — a reservation for a call that failed before it could spend is
//      given back, so a network blip does not permanently consume a workspace's
//      allowance.
//
// NOTHING HERE LOGS. Not the request (it carries an `Authorization` header and
// a developer token), not the response (a GAQL response body is raw Google
// data, which §3.5 prohibits logging), and not the error object. This is the
// same rule `lib/google-ads/oauth.ts` follows, asserted by the same kind of
// static test.
//
// REST, AND WHY IT IS AN ADVANTAGE HERE. `googleAds:mutate` with
// `mutateOperations` is ATOMIC when `partialFailure` is false, and the same
// body with `validateOnly: true` is a real Google dry run that creates nothing.
// The `google-ads-api` package's sequential per-service creates cannot do
// either, and D21 already removed it for handing a refresh token out of the
// credential boundary.
// ─────────────────────────────────────────────────────────────────────────────

const HOST = "https://googleads.googleapis.com";

/** How long a single Google Ads request may take before we abandon it. */
export const REQUEST_TIMEOUT_MS = 30_000;

export type GoogleAdsFailureCode =
  | "rate_limited_locally"
  | "cost_ceiling"
  | "credential"
  | "http"
  | "network"
  | "timeout"
  | "malformed_response";

export interface GoogleAdsFailure {
  ok: false;
  code: GoogleAdsFailureCode;
  /** The closed classification. Never a provider payload. */
  classified: ClassifiedGoogleError;
  /** A sentence for the merchant. Ours, never Google's. */
  message: string;
  /** Set on a local rate limit, so a job can be re-scheduled precisely. */
  retryAfterMs?: number;
}

export type GoogleAdsResult<T> = { ok: true; value: T } | GoogleAdsFailure;

/**
 * Which developer-token operation class a call belongs to.
 *
 * Reads and mutates are metered SEPARATELY because they exhaust different
 * things: a read burns the developer token's operation allowance, a mutate
 * changes a merchant's account. The rate limits differ accordingly.
 */
export type GoogleAdsOperation = "read" | "mutate";

const RATE_RESOURCE: Readonly<Record<GoogleAdsOperation, RateLimitedResource>> = {
  read: "google_ads_read",
  // Mutates ride the same per-workspace counter deliberately: they are the
  // scarcer and more consequential operation, and a workspace that has just
  // done 60 reads should not also get a fresh mutate allowance in the same
  // minute. One counter is one thing to reason about.
  mutate: "google_ads_read",
};

export interface CallOptions {
  workspaceId: string;
  /** `"ads"` uses the `adwords` grant. Mapped to a field inside the boundary. */
  grant?: "ads" | "merchant";
  operation: GoogleAdsOperation;
  /**
   * How many developer-token operations this call represents, for V1's counters.
   * A mutate batch of 200 keywords is 200 operations, not one.
   */
  operationUnits?: number;
  /** Skips the cost reservation's ceiling check for work already in progress. */
  inProgress?: boolean;
}

/**
 * Run one metered, credential-resolved Google Ads REST call.
 *
 * The single door. `search` and `mutate` below are thin wrappers, and nothing
 * else in the project constructs a Google Ads request — a static test asserts
 * that `googleads.googleapis.com` appears in this file and the account picker
 * only.
 */
export async function callGoogleAds<T>(
  options: CallOptions,
  request: (ctx: GoogleAdsCallContext) => { path: string; body: unknown },
  parse: (payload: unknown) => T,
): Promise<GoogleAdsResult<T>> {
  const units = Math.max(1, Math.round(options.operationUnits ?? 1));

  // ── 1. the per-workspace rate limit, before the credential ──────────────
  const limit = await consumeRateLimit(redisRateLimitStore, {
    workspaceId: options.workspaceId,
    resource: RATE_RESOURCE[options.operation],
  });

  if (!limit.allowed) {
    return {
      ok: false,
      code: "rate_limited_locally",
      classified: { code: "rate_limited", message: limit.message, requiresReconnect: false },
      message: limit.message,
      retryAfterMs: limit.retryAfterMs,
    };
  }

  // ── 2. the per-workspace cost / operation reservation ───────────────────
  const reservation: CostVerdict = await reserveWorkspaceCost(mongoCostLedger, {
    workspaceId: options.workspaceId,
    provider: "google_ads",
    units,
    mode: options.inProgress ? "record" : "reserve",
  });

  if (!reservation.allowed) {
    return {
      ok: false,
      code: "cost_ceiling",
      classified: {
        code: "rate_limited",
        message: reservation.message,
        requiresReconnect: false,
      },
      message: reservation.message,
    };
  }

  let spent = false;

  try {
    // ── 3. the credential boundary — the only module that decrypts ─────────
    const outcome = await withGoogleAccessToken(
      options.workspaceId,
      options.grant === "merchant" ? "merchantRefreshTokenEnc" : "refreshTokenEnc",
      async (ctx) => {
        const { path, body } = request(ctx);
        spent = true;
        return sendRequest(ctx, path, body);
      },
    );

    if (!outcome.ok) {
      return {
        ok: false,
        code: "credential",
        classified: outcome.classified,
        message: outcome.classified.message,
      };
    }

    // ── 5. parse — and a malformed response is a failure, not a guess ──────
    try {
      return { ok: true, value: parse(outcome.value) };
    } catch {
      return {
        ok: false,
        code: "malformed_response",
        classified: {
          code: "unknown",
          message:
            "Google returned a response this app could not read. Nothing has been " +
            "concluded about the account.",
          requiresReconnect: false,
        },
        message:
          "Google returned a response this app could not read. Nothing was changed and " +
          "nothing has been concluded about the account.",
      };
    }
  } finally {
    // ── 6. release a reservation for a call that never reached Google ──────
    //
    // Only when the request was never sent. A call that WAS sent consumed a
    // developer-token operation whether or not it succeeded, so refunding it
    // would understate V1's figures — and understating the number we will apply
    // for access with is worse than a small over-count.
    if (!spent) {
      await releaseWorkspaceCost(mongoCostLedger, {
        workspaceId: options.workspaceId,
        provider: "google_ads",
        units,
      }).catch(() => undefined);
    }
  }
}

/**
 * The HTTP call. Throws on anything non-2xx so `withGoogleAccessToken`'s own
 * catch classifies it and degrades the connection — one place decides what an
 * auth failure means.
 *
 * THE THROWN ERROR CARRIES A CLASSIFIED CODE AND NOTHING ELSE. Google's error
 * body commonly echoes the request, which for a mutate is the merchant's own
 * campaign data, and for any call includes headers. So the body is read (the
 * `error.status` / `details[].reason` is what the classifier needs), passed to
 * the classifier, and DISCARDED — it is never attached to the error, never
 * logged and never returned.
 */
async function sendRequest(
  ctx: GoogleAdsCallContext,
  path: string,
  body: unknown,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(`${HOST}/${googleAdsApiVersion()}/${path}`, {
      method: "POST",
      headers: googleAdsHeaders(ctx),
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      // Read for CLASSIFICATION ONLY. Nothing from it survives this block.
      let reason: unknown = { code: String(response.status) };
      try {
        reason = await response.json();
      } catch {
        // A non-JSON error body (an HTML 502 from a proxy) classifies by status.
      }
      let classified = classifyGoogleError(reason);
      // A 400 whose reason we cannot name is Google REFUSING the request, not Google
      // being unreachable. The reason is passed on only as Google's enum names, never its prose.
      if (response.status === 400 && classified === UNKNOWN_GOOGLE_ERROR) classified = googleRefusedError(refusalCodesOf(reason), refusalLocationsFromBody(reason));
      throw new GoogleAdsRequestError(classified, response.status);
    }

    return await response.json();
  } catch (err) {
    if (err instanceof GoogleAdsRequestError) throw err;
    if (controller.signal.aborted) {
      throw new GoogleAdsRequestError(
        classifyGoogleError({ code: "NETWORK" }),
        null,
        "timeout",
      );
    }
    // A DNS or socket error. Its message can contain the host and, in some
    // runtimes, the request; it is classified and dropped.
    throw new GoogleAdsRequestError(classifyGoogleError({ code: "NETWORK" }), null, "network");
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The headers. Built here so `developer-token` has one reader.
 *
 * `login-customer-id` is sent ONLY when the account sits under an MCC. Sending
 * it unconditionally (as the account's own id) is accepted by Google and is
 * wrong: it tells Google to authenticate as a manager of itself, and on a
 * direct account it produces a permission error that reads like a revoked grant.
 */
function googleAdsHeaders(ctx: GoogleAdsCallContext): Record<string, string> {
  // OPTIONAL SINCE GOOGLE SUNSET DEVELOPER TOKENS (2026-09-09): API access is now
  // granted to the Google Cloud project that owns the OAuth client, and a token
  // sent with a request is ignored. It is still sent when configured so nothing
  // changes for an installation that has one, and omitted when it does not.
  const developerToken = process.env.GOOGLE_ADS_DEVELOPER_TOKEN?.trim();

  const headers: Record<string, string> = {
    Authorization: `Bearer ${ctx.accessToken}`,
    "Content-Type": "application/json",
  };
  if (developerToken) headers["developer-token"] = developerToken;
  if (ctx.loginCustomerId) headers["login-customer-id"] = ctx.loginCustomerId;
  return headers;
}

/** Carries a CLASSIFIED code. Never a provider message, never a payload. */
export class GoogleAdsRequestError extends Error {
  readonly classified: ClassifiedGoogleError;
  readonly httpStatus: number | null;
  readonly kind: "http" | "network" | "timeout";

  constructor(
    classified: ClassifiedGoogleError,
    httpStatus: number | null,
    kind: "http" | "network" | "timeout" = "http",
  ) {
    // The MESSAGE is our own classified sentence, so even an accidental
    // `String(err)` in a future log line cannot leak Google's text.
    super(classified.message);
    this.name = "GoogleAdsRequestError";
    this.classified = classified;
    this.httpStatus = httpStatus;
    this.kind = kind;
  }
}

// ── the two operations this project performs ────────────────────────────────

export interface SearchPage {
  results: Record<string, unknown>[];
  nextPageToken: string | null;
}

/**
 * Run a GAQL query. **The rows are TRANSIENT** — read, derive, discard.
 *
 * §3.5.1 rule 3 prohibits a raw-response cache or a query-keyed store, so this
 * returns rows to the caller and keeps nothing. Every caller derives the small
 * bounded aggregate it needs and lets the rows go.
 */
export async function searchGoogleAds(
  options: Omit<CallOptions, "operation">,
  input: { customerId: string; query: string; pageToken?: string },
): Promise<GoogleAdsResult<SearchPage>> {
  return callGoogleAds(
    { ...options, operation: "read" },
    () => ({
      path: `customers/${input.customerId}/googleAds:search`,
      // ── NO `pageSize`. MEASURED, NOT ASSUMED. ──
      //
      // v25 REFUSES it outright:
      //
      //   HTTP 400  PAGE_SIZE_NOT_SUPPORTED
      //   "Setting the page size is not supported. Search Responses will have
      //    fixed page size of '10000' rows."
      //
      // Sending it made EVERY GAQL read in this project fail — the campaign
      // presence check, the structure reconcile, the launch's adopt read and
      // the stats sync. The visible damage was the worst kind, because nothing
      // errored where anyone could see it: `readCampaignPresence` classified
      // the 400 as `unavailableReason`, which is `verified: false`, which the
      // reconcile route correctly records as `unknown` — so a campaign the
      // merchant had DELETED in Google Ads kept reporting "status has not been
      // confirmed yet" forever, and the relaunch it gates could never be
      // offered. A refusal that degrades to "we do not know" is exactly the
      // safe behaviour, and it is also what hid this for so long.
      //
      // The row cap belongs in the GAQL instead — `LIMIT n`, which every caller
      // that needs one already passes. There is no request-level page size to
      // set, so the parameter is GONE rather than ignored: a parameter that
      // silently does nothing is how a caller comes to believe it is bounded.
      body: {
        query: input.query,
        ...(input.pageToken ? { pageToken: input.pageToken } : {}),
      },
    }),
    (payload) => {
      const page = payload as { results?: unknown; nextPageToken?: unknown };
      return {
        results: Array.isArray(page.results)
          ? (page.results as Record<string, unknown>[])
          : [],
        nextPageToken:
          typeof page.nextPageToken === "string" && page.nextPageToken.length > 0
            ? page.nextPageToken
            : null,
      };
    },
  );
}

export interface MutateResult {
  /** Resource names, in operation order. `RESOURCE_NAME_ONLY` — ids, not objects. */
  resourceNames: string[];
}

/**
 * Send a mutate batch — or validate it without creating anything.
 *
 * `operationUnits` defaults to the batch size, because a 200-operation mutate
 * consumes 200 developer-token operations and counting it as one would
 * understate the figure register item V1 exists to gather.
 *
 * A VALIDATE-ONLY CALL IS STILL METERED. It is a real request against the
 * developer token's allowance, so pretending it is free would be the same
 * under-count. It is metered as a `read`, since it changes nothing.
 */
export async function mutateGoogleAds(
  options: Omit<CallOptions, "operation" | "operationUnits">,
  input: { customerId: string; body: MutateRequestBody },
): Promise<GoogleAdsResult<MutateResult>> {
  const operationCount = input.body.mutateOperations.length;

  return callGoogleAds(
    {
      ...options,
      operation: input.body.validateOnly ? "read" : "mutate",
      operationUnits: operationCount,
    },
    () => ({
      path: `customers/${input.customerId}/googleAds:mutate`,
      body: input.body,
    }),
    (payload) => {
      const response = payload as { mutateOperationResponses?: unknown[] };
      const responses = Array.isArray(response.mutateOperationResponses)
        ? response.mutateOperationResponses
        : [];

      // Each entry is `{ <resource>Result: { resourceName } }`. The resource key
      // varies per operation type, so the name is pulled out structurally
      // rather than by guessing the key — and NOTHING ELSE from the response is
      // read, which is what keeps this from becoming a Google-object store.
      const resourceNames = responses.flatMap((entry) => {
        if (entry === null || typeof entry !== "object") return [];
        for (const value of Object.values(entry as Record<string, unknown>)) {
          if (value !== null && typeof value === "object") {
            const name = (value as { resourceName?: unknown }).resourceName;
            if (typeof name === "string") return [name];
          }
        }
        return [];
      });

      return { resourceNames };
    },
  );
}

/** The trailing id of a Google resource name, or null. Never throws. */
export function resourceId(resourceName: string | null | undefined): string | null {
  if (typeof resourceName !== "string") return null;
  const id = resourceName.split("/").pop();
  return id && /^\d+$/.test(id) ? id : null;
}
