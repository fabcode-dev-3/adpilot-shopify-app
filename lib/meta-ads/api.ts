import { withMetaAccessToken, type MetaCallContext } from "./credentials";
import { classifyMetaError, type ClassifiedMetaError } from "./error-details";
import { consumeRateLimit, type RateLimitedResource } from "../queue/rate-limit";
import { redisRateLimitStore } from "../queue/rate-limit-redis";
import { reserveWorkspaceCost, releaseWorkspaceCost } from "../queue/cost";
import { mongoCostLedger } from "../db/repo/usage";

// ─────────────────────────────────────────────────────────────────────────────
// THE METERED META GRAPH TRANSPORT. **EVERY** Graph call goes through here.
//
// The Meta counterpart of `lib/google-ads/api.ts`, and the same reasoning
// applies verbatim: `adpilot`'s `lib/meta-ads/client.ts` reads
// `META_ACCESS_TOKEN` from the environment — one global credential for one
// merchant — and v1 §4's porting note makes replacing that the whole point of
// this layer. Fifty call sites each resolving a credential, metering a rate
// limit, accounting for an operation and classifying an error is fifty places
// to get one wrong. So there is one.
//
// WHAT EVERY CALL DOES, IN THIS ORDER, WITH NO WAY AROUND IT:
//
//   1. RATE LIMIT — per workspace, and READS AND WRITES ARE SEPARATE COUNTERS.
//      A write changes a merchant's ad account and counts against Meta's much
//      stricter ad-creation throttles; sharing one counter would let a burst of
//      reads consume the allowance a launch needs.
//   2. OPERATION RESERVATION — per workspace, day and month. A Graph call costs
//      no money and is metered anyway, because the app-level rate allowance is
//      the scarce SHARED resource. The count is the instrumentation.
//   3. CREDENTIAL RESOLUTION — through `withMetaAccessToken`, the only module
//      that decrypts. This function never sees the stored envelope, and holds
//      the token only inside that callback.
//   4. THE REQUEST — with `appsecret_proof` on every call, so a stolen token is
//      unusable without the app secret as well.
//   5. CLASSIFICATION — a closed code. Meta's own text never escapes: a Graph
//      error body carries `error_user_msg`, `fbtrace_id` and frequently an echo
//      of the request, which for a campaign mutate is the merchant's targeting
//      and budget.
//   6. RELEASE — a reservation for a call that never reached Meta is given back.
//
// NOTHING HERE LOGS. Not the URL (it carries the access token and the proof in
// its query string, which is Meta's own design and not ours to fix), not the
// response, not the error. Asserted by static test.
//
// ── ONE DELIBERATE ABSENCE: THERE IS NO GENERIC `graphRequest(path)` EXPORT ──
//
// Step 6c will add campaign, ad-set and ad operations. Each gets a named
// function here, so the metering and the read/write classification are decided
// in this file rather than by whichever caller passes a method string. A
// generic escape hatch would make "is this a write?" a caller's judgement, and
// the first caller to get it wrong meters a campaign creation as a read.
// ─────────────────────────────────────────────────────────────────────────────

const GRAPH_HOST = "https://graph.facebook.com";

/** How long one Graph request may take before it is abandoned. */
export const META_REQUEST_TIMEOUT_MS = 30_000;

export type MetaApiFailureCode =
  | "rate_limited_locally"
  | "cost_ceiling"
  | "credential"
  | "http"
  | "network"
  | "timeout"
  | "malformed_response"
  | "no_ad_account";

export interface MetaApiFailure {
  ok: false;
  code: MetaApiFailureCode;
  classified: ClassifiedMetaError;
  /** OUR sentence for a merchant. Never Meta's. */
  message: string;
  /** Set on a local rate limit, so a job can be re-scheduled precisely. */
  retryAfterMs?: number;
}

export type MetaApiResult<T> = { ok: true; value: T } | MetaApiFailure;

/**
 * Read or write. Chooses the counter, and it is a REQUIRED argument rather than
 * inferred from the HTTP method — a `POST` to `/act_x/insights` is a read that
 * Meta happens to model as a POST, and inferring would mis-meter it.
 */
export type MetaOperationKind = "read" | "write";

const RATE_RESOURCE: Readonly<Record<MetaOperationKind, RateLimitedResource>> = {
  read: "meta_graph_read",
  write: "meta_graph_write",
};

/**
 * One Graph request, as data.
 *
 * `params` go in the QUERY STRING (Meta's own convention, even for POST);
 * `body` goes as JSON. **A body is required for nested objects** — `targeting`
 * and `object_story_spec` must stay real JSON, and flattening them into query
 * parameters is how a targeting spec silently arrives as "[object Object]".
 *
 * DECLARED AS A NAMED TYPE, not inlined, because the first version of the
 * Step-6c write functions returned a `body` the transport did not declare and
 * therefore silently DROPPED — the POST would have gone out with no parameters
 * at all. A named type makes that a compile error instead.
 */
export interface GraphRequestDescriptor {
  path: string;
  method: "GET" | "POST" | "DELETE";
  params?: Record<string, string>;
  body?: Record<string, unknown>;
}

export interface MetaCallOptions {
  workspaceId: string;
  operation: MetaOperationKind;
  /** Graph operations this call represents, for the per-workspace counters. */
  operationUnits?: number;
  /** Skips the ceiling check for work already in progress (§3.6.5). */
  inProgress?: boolean;
  /** See `withMetaAccessToken` — a permission refusal stays local to this call. */
  localPermissionFailures?: boolean;
}

/**
 * Run one metered, credential-resolved Graph call.
 *
 * The single door. Every named operation below is a thin wrapper, and nothing
 * else in the project constructs a Graph request — asserted by static test.
 */
export async function callMetaGraph<T>(
  options: MetaCallOptions,
  request: (ctx: MetaCallContext) => GraphRequestDescriptor,
  parse: (payload: unknown) => T,
): Promise<MetaApiResult<T>> {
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
      classified: {
        code: "rate_limited",
        message: limit.message,
        requiresReconnect: false,
        retryable: true,
      },
      message: limit.message,
      retryAfterMs: limit.retryAfterMs,
    };
  }

  // ── 2. the per-workspace operation reservation ──────────────────────────
  const reservation = await reserveWorkspaceCost(mongoCostLedger, {
    workspaceId: options.workspaceId,
    provider: "meta_graph",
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
        retryable: false,
      },
      message: reservation.message,
    };
  }

  let spent = false;

  try {
    // ── 3. the credential boundary — the only module that decrypts ─────────
    const outcome = await withMetaAccessToken(
      options.workspaceId,
      async (ctx) => {
        const built = request(ctx);
        spent = true;
        return sendGraphRequest(ctx, built);
      },
      { localPermissionFailures: options.localPermissionFailures },
    );

    if (!outcome.ok) {
      return {
        ok: false,
        code: "credential",
        classified: outcome.classified,
        message: outcome.classified.message,
      };
    }

    try {
      return { ok: true, value: parse(outcome.value) };
    } catch {
      return {
        ok: false,
        code: "malformed_response",
        classified: {
          code: "unknown",
          message:
            "Meta returned a response this app could not read. Nothing was changed and " +
            "nothing about your account has been concluded.",
          requiresReconnect: false,
          retryable: true,
        },
        message:
          "Meta returned a response this app could not read. Nothing was changed and " +
          "nothing about your account has been concluded.",
      };
    }
  } finally {
    // ── 6. release a reservation for a call that never reached Meta ────────
    //
    // Only when the request was never sent. A call that WAS sent consumed a
    // Graph operation whether or not it succeeded, so refunding it would
    // understate the per-workspace figures.
    if (!spent) {
      await releaseWorkspaceCost(mongoCostLedger, {
        workspaceId: options.workspaceId,
        provider: "meta_graph",
        units,
      }).catch(() => undefined);
    }
  }
}

/**
 * The HTTP call. Throws on non-2xx so `withMetaAccessToken`'s own catch
 * classifies it and degrades the connection — one place decides what an auth
 * failure means.
 *
 * THE ERROR CARRIES A CLASSIFIED CODE AND NOTHING ELSE. The body is read for
 * classification and discarded; it is never attached to the error, logged or
 * returned.
 */
async function sendGraphRequest(
  ctx: MetaCallContext,
  built: GraphRequestDescriptor,
): Promise<unknown> {
  const url = new URL(`${GRAPH_HOST}/${ctx.apiVersion}/${built.path.replace(/^\//, "")}`);

  // Meta takes parameters in the query string even for POST. The token and the
  // proof therefore live in a URL — which is why nothing here logs one.
  for (const [key, value] of Object.entries(built.params ?? {})) {
    url.searchParams.set(key, value);
  }
  url.searchParams.set("access_token", ctx.accessToken);
  url.searchParams.set("appsecret_proof", ctx.appSecretProof);

  try {
    const response = await fetch(url, {
      method: built.method,
      headers: built.body
        ? { Accept: "application/json", "Content-Type": "application/json" }
        : { Accept: "application/json" },
      body: built.body ? JSON.stringify(built.body) : undefined,
      signal: AbortSignal.timeout(META_REQUEST_TIMEOUT_MS),
    });

    const payload = await response.json().catch(() => null);

    if (!response.ok) {
      // Read for CLASSIFICATION ONLY. Nothing from it survives this block.
      throw new MetaGraphError(
        classifyMetaError(payload ?? { status: response.status }),
        response.status,
      );
    }

    return payload;
  } catch (err) {
    if (err instanceof MetaGraphError) throw err;
    throw new MetaGraphError(classifyMetaError(err), null);
  }
}

/** Carries a CLASSIFIED code. Never a provider message, never a payload. */
export class MetaGraphError extends Error {
  readonly classified: ClassifiedMetaError;
  readonly httpStatus: number | null;

  constructor(classified: ClassifiedMetaError, httpStatus: number | null) {
    // The MESSAGE is our own classified sentence, so even an accidental
    // `String(err)` in a future log line cannot leak Meta's text.
    super(classified.message);
    this.name = "MetaGraphError";
    this.classified = classified;
    this.httpStatus = httpStatus;
  }
}

// ── the named operations 6a needs (the pickers) ─────────────────────────────

export interface MetaAdAccount {
  /** `act_<id>`, as Meta returns it. Configuration, not a secret. */
  id: string;
  accountId: string;
  name: string | null;
  currencyCode: string | null;
  timeZone: string | null;
  /** Meta's numeric `account_status`. 1 = active. See `asset-compatibility.ts`. */
  status: number | null;
  /** Meta's numeric `disable_reason`; 0 = none. */
  disableReason: number | null;
  /**
   * The Business Manager that owns this ad account, as Meta reports it
   * (`business{id,name}`). Null for a personal ad account — measured
   * 2026-09-25: a personal account returns no `business` field at all.
   */
  business: MetaBusinessRef | null;
}

/** A Meta Business, by Meta's own id and name. Two businesses can share a name. */
export interface MetaBusinessRef {
  id: string;
  name: string | null;
}

function businessRef(value: unknown): MetaBusinessRef | null {
  if (value === null || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  return typeof v.id === "string" && /^\d{1,32}$/.test(v.id)
    ? { id: v.id, name: typeof v.name === "string" ? v.name : null }
    : null;
}

/** The fields every ad-account read asks for. Named, never `*`. */
const AD_ACCOUNT_FIELDS = "account_id,name,currency,timezone_name,account_status,disable_reason,business{id,name}";

function adAccountFrom(r: Record<string, unknown>, accountId: string): MetaAdAccount {
  return {
    id: `act_${accountId}`,
    accountId,
    name: typeof r.name === "string" ? r.name : null,
    currencyCode: typeof r.currency === "string" ? r.currency : null,
    timeZone: typeof r.timezone_name === "string" ? r.timezone_name : null,
    status: typeof r.account_status === "number" ? r.account_status : null,
    disableReason: typeof r.disable_reason === "number" ? r.disable_reason : null,
    business: businessRef(r.business),
  };
}

/**
 * The ad accounts this credential can manage. **TRANSIENT.**
 *
 * §3.5.2 classes the accessible-account list from a picker as transient on the
 * Google side, and the same applies here: fetch live, render the picker,
 * persist ONLY the chosen `adAccountId`. Storing the list would be a
 * platform-data dump with no product requirement.
 */
export async function listAdAccounts(
  workspaceId: string,
): Promise<MetaApiResult<MetaAdAccount[]>> {
  return callMetaGraph(
    { workspaceId, operation: "read" },
    () => ({
      path: "me/adaccounts",
      method: "GET",
      params: {
        // Named fields only — never `fields=*`. Least collection (§3.5.1).
        fields: AD_ACCOUNT_FIELDS,
        limit: "100",
      },
    }),
    (payload) => {
      const rows = (payload as { data?: unknown[] } | null)?.data;
      if (!Array.isArray(rows)) return [];
      return rows.flatMap((row) => {
        if (row === null || typeof row !== "object") return [];
        const r = row as Record<string, unknown>;
        const accountId = typeof r.account_id === "string" ? r.account_id : null;
        if (accountId === null) return [];
        return [adAccountFrom(r, accountId)];
      });
    },
  );
}

export interface MetaPage {
  id: string;
  name: string | null;
  /** The Business that owns the Page (`business{id,name}`), or null when it is in none. */
  business: MetaBusinessRef | null;
  /**
   * What THIS Meta user may do on the Page (`tasks` on `me/accounts`). An ad
   * runs from the Page, so `ADVERTISE` is the one that matters. Null when Meta
   * did not return the field — unknown, never read as "none".
   */
  tasks: string[] | null;
}

/**
 * The Pages this credential can use. **TRANSIENT**, same reasoning.
 *
 * `pages_show_list` is what permits this, and a merchant who declined it gets
 * an empty list rather than an error — which the picker must present as "no
 * Pages were returned, check the permission" rather than "you have no Pages".
 * A failed or empty read is never a finding.
 */
export async function listPages(workspaceId: string): Promise<MetaApiResult<MetaPage[]>> {
  return callMetaGraph(
    { workspaceId, operation: "read" },
    () => ({
      path: "me/accounts",
      method: "GET",
      // `access_token` is available on this edge and is deliberately NOT
      // requested: a Page access token is credential material this project has
      // no use for and would then be holding. `business` and `tasks` are what
      // the ad-account/Page compatibility check reads.
      params: { fields: "id,name,business{id,name},tasks", limit: "100" },
    }),
    (payload) => {
      const rows = (payload as { data?: unknown[] } | null)?.data;
      if (!Array.isArray(rows)) return [];
      return rows.flatMap((row) => {
        if (row === null || typeof row !== "object") return [];
        const r = row as Record<string, unknown>;
        return typeof r.id === "string"
          ? [
              {
                id: r.id,
                name: typeof r.name === "string" ? r.name : null,
                business: businessRef(r.business),
                tasks: Array.isArray(r.tasks) ? r.tasks.filter((t): t is string => typeof t === "string") : null,
              } satisfies MetaPage,
            ]
          : [];
      });
    },
  );
}

/**
 * Confirm the connected ad account is still readable, and refresh its cached
 * context. The Meta equivalent of a Google account verify.
 */
export async function readAdAccount(
  workspaceId: string,
  adAccountId: string,
): Promise<MetaApiResult<MetaAdAccount>> {
  return callMetaGraph(
    { workspaceId, operation: "read" },
    () => ({
      path: adAccountId.startsWith("act_") ? adAccountId : `act_${adAccountId}`,
      method: "GET",
      params: { fields: AD_ACCOUNT_FIELDS },
    }),
    (payload) => {
      const r = payload as Record<string, unknown> | null;
      const accountId = typeof r?.account_id === "string" ? r.account_id : null;
      if (accountId === null || r === null) throw new Error("no account_id in response");
      return adAccountFrom(r, accountId);
    },
  );
}

// ── ad-account ↔ Page relationship reads (TRANSIENT, never stored) ───────────
//
// Measured against the live Graph API on 2026-09-25, and chosen because each is
// META'S OWN answer rather than an inference:
//
//   · `act_<id>/promote_pages` — the Pages Meta says this ad account can promote;
//   · `<business>/owned_pages` and `<business>/client_pages` — the Pages the ad
//     account's Business owns, or has been given partner access to.
//
// The second pair is what tells a genuinely incompatible pair from an agency
// set-up where the Page belongs to another Business but was SHARED with the ad
// account's Business — the measured case: a Page owned by business B listed in
// business A's `client_pages`. A name comparison could never tell those apart
// (both businesses there were called "Pixelfex Art").

function idList(payload: unknown): string[] {
  const rows = (payload as { data?: unknown[] } | null)?.data;
  if (!Array.isArray(rows)) throw new Error("no data array");
  return rows.flatMap((row) => {
    const id = row !== null && typeof row === "object" ? (row as { id?: unknown }).id : null;
    return typeof id === "string" ? [id] : [];
  });
}

/** The Page ids Meta says this ad account can promote. */
export async function listPromotablePageIds(workspaceId: string, adAccountId: string): Promise<MetaApiResult<string[]>> {
  const account = adAccountId.startsWith("act_") ? adAccountId : `act_${adAccountId}`;
  if (!/^act_\d{1,32}$/.test(account)) throw new Error("not a Meta ad account id");
  return callMetaGraph(
    { workspaceId, operation: "read" },
    () => ({ path: `${account}/promote_pages`, method: "GET", params: { fields: "id", limit: "100" } }),
    idList,
  );
}

/** The Page ids a Business owns, or holds as a client (partner access). */
export async function listBusinessPageIds(
  workspaceId: string,
  businessId: string,
  relation: "owned_pages" | "client_pages",
): Promise<MetaApiResult<string[]>> {
  if (!/^\d{1,32}$/.test(businessId)) throw new Error("not a Meta business id");
  return callMetaGraph(
    { workspaceId, operation: "read" },
    () => ({ path: `${businessId}/${relation}`, method: "GET", params: { fields: "id", limit: "100" } }),
    idList,
  );
}

// ── Meta Pixel (dataset) discovery — for Sales only ─────────────────────────
//
// `act_<id>/adspixels` lists the Pixels the chosen ad account can use (owned by
// it or shared to it). Field names from Meta's AdsPixel reference (id, name,
// last_fired_time, is_unavailable). Read with the EXISTING `ads_management`
// grant — no new permission is requested. A permission refusal (the Meta user
// cannot see a Business-owned Pixel) is kept LOCAL: it never marks the Meta
// connection as broken, so Traffic keeps working.
//
// TRANSIENT, like the account and Page lists: only the chosen Pixel's id and
// name are ever stored.

export interface MetaPixel {
  id: string;
  name: string | null;
  /** ISO time Meta last saw an event, or null when it never has / did not say. */
  lastFiredTime: string | null;
  /** Meta's own flag; an unavailable Pixel cannot be used. */
  unavailable: boolean;
}

export function parsePixelList(payload: unknown): MetaPixel[] {
  const rows = (payload as { data?: unknown[] } | null)?.data;
  if (!Array.isArray(rows)) throw new Error("no data array");
  return rows.flatMap((row) => {
    if (row === null || typeof row !== "object") return [];
    const r = row as Record<string, unknown>;
    if (typeof r.id !== "string" || !/^\d{1,32}$/.test(r.id)) return [];
    return [
      {
        id: r.id,
        name: typeof r.name === "string" && r.name.trim().length > 0 ? r.name : null,
        lastFiredTime: typeof r.last_fired_time === "string" ? r.last_fired_time : null,
        unavailable: r.is_unavailable === true,
      },
    ];
  });
}

export async function listAdAccountPixels(
  workspaceId: string,
  adAccountId: string,
): Promise<MetaApiResult<MetaPixel[]>> {
  const account = adAccountId.startsWith("act_") ? adAccountId : `act_${adAccountId}`;
  if (!/^act_\d{1,32}$/.test(account)) throw new Error("not a Meta ad account id");
  return callMetaGraph(
    { workspaceId, operation: "read", localPermissionFailures: true },
    () => ({
      path: `${account}/adspixels`,
      method: "GET",
      params: { fields: "id,name,last_fired_time,is_unavailable", limit: "100" },
    }),
    parsePixelList,
  );
}

// ── Meta Stats: insights and the live status read ─────────────────────────
//
// BOTH ARE READS, and named here like every other Graph operation — the stats
// refresh never builds a request of its own. Neither changes anything on the
// merchant's Meta account.

/** One page of Insights rows. `after` is the cursor for the next page, when Meta says there is one. */
export interface MetaInsightsPage {
  rows: unknown[];
  after: string | null;
}

export interface MetaInsightsRequest {
  workspaceId: string;
  /** The campaign's Meta id. Ad-set and ad rows are read THROUGH it with `level`. */
  metaObjectId: string;
  level: "campaign" | "adset" | "ad";
  /** The exact `fields` list (`META_INSIGHT_FIELDS`). */
  fields: string;
  since: string;
  until: string;
  /** One row per day (`time_increment=1`), or one row for the whole range. */
  daily: boolean;
  after?: string | null;
}

export const META_INSIGHTS_PAGE_LIMIT = 500;

export async function readMetaInsightsPage(
  request: MetaInsightsRequest,
): Promise<MetaApiResult<MetaInsightsPage>> {
  return callMetaGraph(
    { workspaceId: request.workspaceId, operation: "read" },
    () => ({
      path: `${request.metaObjectId}/insights`,
      method: "GET",
      params: {
        level: request.level,
        fields: request.fields,
        time_range: JSON.stringify({ since: request.since, until: request.until }),
        ...(request.daily ? { time_increment: "1" } : {}),
        limit: String(META_INSIGHTS_PAGE_LIMIT),
        ...(request.after ? { after: request.after } : {}),
      },
    }),
    (payload) => {
      const r = payload as { data?: unknown; paging?: { next?: unknown; cursors?: { after?: unknown } } } | null;
      if (!Array.isArray(r?.data)) throw new Error("no data array in insights response");
      const after =
        typeof r?.paging?.next === "string" && typeof r.paging.cursors?.after === "string"
          ? r.paging.cursors.after
          : null;
      return { rows: r.data, after } satisfies MetaInsightsPage;
    },
  );
}

// ── existing campaigns on the connected ad account (TRANSIENT, read-only) ──

export interface MetaAccountCampaign {
  id: string;
  name: string;
  /** What the advertiser set: ACTIVE, PAUSED, ARCHIVED… */
  status: string;
  /** What Meta is actually doing with it. Display only. */
  effectiveStatus: string | null;
  objective: string | null;
  /** Campaign-level budgets, minor units. Null when the budget sits on the ad sets. */
  dailyBudgetMinorUnits: number | null;
  lifetimeBudgetMinorUnits: number | null;
}

export const META_ACCOUNT_CAMPAIGN_LIMIT = 100;

function minorUnits(value: unknown): number | null {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : typeof value === "number" ? value : null;
  return n !== null && Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Pure. Rows without a numeric id are dropped, never invented. */
export function parseAccountCampaigns(rows: unknown): MetaAccountCampaign[] {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => {
    if (row === null || typeof row !== "object") return [];
    const r = row as Record<string, unknown>;
    if (typeof r.id !== "string" || !/^\d{1,32}$/.test(r.id)) return [];
    return [
      {
        id: r.id,
        name: typeof r.name === "string" && r.name.trim() ? r.name : "(unnamed campaign)",
        status: typeof r.status === "string" ? r.status : "UNKNOWN",
        effectiveStatus: typeof r.effective_status === "string" ? r.effective_status : null,
        objective: typeof r.objective === "string" ? r.objective : null,
        dailyBudgetMinorUnits: minorUnits(r.daily_budget),
        lifetimeBudgetMinorUnits: minorUnits(r.lifetime_budget),
      } satisfies MetaAccountCampaign,
    ];
  });
}

/**
 * The campaigns already on the ad account, as Meta reports them now. A READ.
 * Deleted campaigns are filtered out by Meta. Nothing here is stored.
 */
export async function listAdAccountCampaigns(
  workspaceId: string,
  adAccountId: string,
): Promise<MetaApiResult<{ campaigns: MetaAccountCampaign[]; truncated: boolean }>> {
  const accountPath = adAccountId.startsWith("act_") ? adAccountId : `act_${adAccountId}`;
  if (!/^act_\d{1,32}$/.test(accountPath)) throw new Error("ad account id is not numeric");
  return callMetaGraph(
    { workspaceId, operation: "read" },
    () => ({
      path: `${accountPath}/campaigns`,
      method: "GET",
      params: {
        fields: "id,name,status,effective_status,objective,daily_budget,lifetime_budget",
        effective_status: JSON.stringify(["ACTIVE", "PAUSED", "WITH_ISSUES", "IN_PROCESS"]),
        limit: String(META_ACCOUNT_CAMPAIGN_LIMIT),
      },
    }),
    (payload) => {
      const r = payload as { data?: unknown; paging?: { next?: unknown } } | null;
      if (!Array.isArray(r?.data)) throw new Error("no data array in campaigns response");
      return {
        campaigns: parseAccountCampaigns(r.data),
        truncated: typeof r?.paging?.next === "string",
      };
    },
  );
}

/**
 * Campaign-level insights for EVERY campaign on the ad account over one preset
 * window (`last_7d` / `last_14d` / `last_30d`, in the account's own timezone).
 * A READ. Returns the raw rows; `metricsByMetaCampaign` normalises them. Nothing
 * is stored. A campaign with no delivery has no row.
 */
export async function readAccountCampaignInsights(
  workspaceId: string,
  adAccountId: string,
  datePreset: "last_7d" | "last_14d" | "last_30d",
  fields: string,
): Promise<MetaApiResult<{ rows: unknown[]; truncated: boolean }>> {
  const accountPath = adAccountId.startsWith("act_") ? adAccountId : `act_${adAccountId}`;
  if (!/^act_\d{1,32}$/.test(accountPath)) throw new Error("ad account id is not numeric");
  return callMetaGraph(
    { workspaceId, operation: "read" },
    () => ({
      path: `${accountPath}/insights`,
      method: "GET",
      params: { level: "campaign", fields, date_preset: datePreset, limit: String(META_INSIGHTS_PAGE_LIMIT) },
    }),
    (payload) => {
      const r = payload as { data?: unknown; paging?: { next?: unknown } } | null;
      if (!Array.isArray(r?.data)) throw new Error("no data array in insights response");
      return { rows: r.data, truncated: typeof r?.paging?.next === "string" };
    },
  );
}

/**
 * One campaign's insights over a preset window: daily rows at campaign level, or
 * one row per ad set. A READ, raw rows back, nothing stored. The caller has
 * already confirmed the campaign belongs to the connected ad account.
 */
export async function readCampaignInsightsPreset(options: {
  workspaceId: string;
  metaCampaignId: string;
  level: "campaign" | "adset";
  daily: boolean;
  datePreset: "last_7d" | "last_14d" | "last_30d";
  fields: string;
}): Promise<MetaApiResult<{ rows: unknown[]; truncated: boolean }>> {
  if (!/^\d{1,32}$/.test(options.metaCampaignId)) throw new Error("campaign id is not numeric");
  return callMetaGraph(
    { workspaceId: options.workspaceId, operation: "read" },
    () => ({
      path: `${options.metaCampaignId}/insights`,
      method: "GET",
      params: {
        level: options.level,
        fields: options.fields,
        date_preset: options.datePreset,
        ...(options.daily ? { time_increment: "1" } : {}),
        limit: String(META_INSIGHTS_PAGE_LIMIT),
      },
    }),
    (payload) => {
      const r = payload as { data?: unknown; paging?: { next?: unknown } } | null;
      if (!Array.isArray(r?.data)) throw new Error("no data array in insights response");
      return { rows: r.data, truncated: typeof r?.paging?.next === "string" };
    },
  );
}

export interface MetaObjectStatus {
  /** What the advertiser set: ACTIVE, PAUSED, DELETED, ARCHIVED. */
  status: unknown;
  /** What Meta is actually doing with it (e.g. ACTIVE, PAUSED, WITH_ISSUES…). Display only. */
  effectiveStatus: unknown;
  /** The ad account the campaign belongs to — checked against the connected one before any action. */
  accountId?: unknown;
}

/** The campaign's live status, as Meta reports it now. */
export async function readMetaCampaignStatus(
  workspaceId: string,
  metaCampaignId: string,
): Promise<MetaApiResult<MetaObjectStatus>> {
  return callMetaGraph(
    { workspaceId, operation: "read" },
    () => ({
      path: metaCampaignId,
      method: "GET",
      params: { fields: "status,effective_status,account_id" },
    }),
    (payload) => {
      const r = payload as Record<string, unknown> | null;
      if (r === null || typeof r !== "object") throw new Error("no status in response");
      return { status: r.status, effectiveStatus: r.effective_status, accountId: r.account_id } satisfies MetaObjectStatus;
    },
  );
}

// ── Meta Stats: the ad set's live budget, and the manual budget write ─────

export interface MetaAdSetBudget {
  /** Meta's `daily_budget`, in the account's minor units. Null for a lifetime budget. */
  dailyBudgetMinorUnits: number | null;
  accountId: unknown;
  campaignId: unknown;
}

/** The ad set's LIVE daily budget, read immediately before a budget change. */
export async function readMetaAdSetBudget(
  workspaceId: string,
  metaAdSetId: string,
): Promise<MetaApiResult<MetaAdSetBudget>> {
  return callMetaGraph(
    { workspaceId, operation: "read" },
    () => ({ path: metaAdSetId, method: "GET", params: { fields: "daily_budget,account_id,campaign_id" } }),
    (payload) => {
      const r = payload as Record<string, unknown> | null;
      if (r === null || typeof r !== "object") throw new Error("no ad set in response");
      const raw = r.daily_budget;
      const n = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : typeof raw === "number" ? raw : null;
      return {
        dailyBudgetMinorUnits: n !== null && Number.isSafeInteger(n) && n > 0 ? n : null,
        accountId: r.account_id,
        campaignId: r.campaign_id,
      } satisfies MetaAdSetBudget;
    },
  );
}

/** Set an ad set's daily budget. A WRITE. `minorUnits` is already currency-converted (D48). */
export async function setMetaAdSetDailyBudget(options: {
  workspaceId: string;
  metaAdSetId: string;
  minorUnits: number;
}): Promise<MetaApiResult<{ success: boolean }>> {
  return callMetaGraph(
    { workspaceId: options.workspaceId, operation: "write" },
    () => ({ path: options.metaAdSetId, method: "POST", body: { daily_budget: String(options.minorUnits) } }),
    (payload) => ({ success: (payload as { success?: unknown } | null)?.success !== false }),
  );
}

// ── one campaign's header, for the Assistant's context ─────────────────────
//
// A READ, TRANSIENT. Name, status, objective, ad account and any campaign-level
// budget in a single call. The caller checks `accountId` against the connected
// ad account before anything else is read.

export interface MetaCampaignHeader {
  name: string;
  status: string;
  effectiveStatus: string | null;
  objective: string | null;
  accountId: unknown;
  dailyBudgetMinorUnits: number | null;
}

export async function readMetaCampaignHeader(
  workspaceId: string,
  metaCampaignId: string,
): Promise<MetaApiResult<MetaCampaignHeader>> {
  if (!/^\d{1,32}$/.test(metaCampaignId)) throw new Error("campaign id is not numeric");
  return callMetaGraph(
    { workspaceId, operation: "read" },
    () => ({
      path: metaCampaignId,
      method: "GET",
      params: { fields: "name,status,effective_status,objective,account_id,daily_budget" },
    }),
    (payload) => {
      const r = payload as Record<string, unknown> | null;
      if (r === null || typeof r !== "object") throw new Error("no campaign in response");
      return {
        name: typeof r.name === "string" && r.name.trim() ? r.name : "(unnamed campaign)",
        status: typeof r.status === "string" ? r.status : "UNKNOWN",
        effectiveStatus: typeof r.effective_status === "string" ? r.effective_status : null,
        objective: typeof r.objective === "string" ? r.objective : null,
        accountId: r.account_id,
        dailyBudgetMinorUnits: minorUnits(r.daily_budget),
      } satisfies MetaCampaignHeader;
    },
  );
}

// ── a campaign-level budget on a campaign AutoAds AI did not create ───────────
//
// Same two Graph shapes as the ad-set budget above, named separately so the
// level is never inferred. A campaign carries `daily_budget` only when its
// budget is set at campaign level; otherwise it sits on the ad sets.

export interface MetaCampaignBudget {
  dailyBudgetMinorUnits: number | null;
  lifetimeBudgetMinorUnits: number | null;
  accountId: unknown;
}

export async function readMetaCampaignBudget(
  workspaceId: string,
  metaCampaignId: string,
): Promise<MetaApiResult<MetaCampaignBudget>> {
  if (!/^\d{1,32}$/.test(metaCampaignId)) throw new Error("campaign id is not numeric");
  return callMetaGraph(
    { workspaceId, operation: "read" },
    () => ({ path: metaCampaignId, method: "GET", params: { fields: "daily_budget,lifetime_budget,account_id" } }),
    (payload) => {
      const r = payload as Record<string, unknown> | null;
      if (r === null || typeof r !== "object") throw new Error("no campaign in response");
      return {
        dailyBudgetMinorUnits: minorUnits(r.daily_budget),
        lifetimeBudgetMinorUnits: minorUnits(r.lifetime_budget),
        accountId: r.account_id,
      } satisfies MetaCampaignBudget;
    },
  );
}

/** Set a campaign's daily budget. A WRITE. `minorUnits` is already currency-converted (D48). */
export async function setMetaCampaignDailyBudget(options: {
  workspaceId: string;
  metaCampaignId: string;
  minorUnits: number;
}): Promise<MetaApiResult<{ success: boolean }>> {
  if (!/^\d{1,32}$/.test(options.metaCampaignId)) throw new Error("campaign id is not numeric");
  return callMetaGraph(
    { workspaceId: options.workspaceId, operation: "write" },
    () => ({ path: options.metaCampaignId, method: "POST", body: { daily_budget: String(options.minorUnits) } }),
    (payload) => ({ success: (payload as { success?: unknown } | null)?.success !== false }),
  );
}

// ── an ad set's targeting on a campaign AutoAds AI did not create ─────────────
//
// A READ of every ad set under one campaign (TRANSIENT, nothing stored), and a
// WRITE of one ad set's `targeting`. A `targeting` write REPLACES the whole spec —
// interests, custom audiences and exclusions included — so the caller must send the
// full live object with only its own keys changed (see `external-targeting.ts`).

export interface MetaCampaignAdSet {
  id: string;
  name: string;
  status: string;
  effectiveStatus: string | null;
  accountId: unknown;
  campaignId: unknown;
  /** The LIVE targeting object exactly as Meta returned it. Never stored. */
  targeting: Record<string, unknown> | null;
}

export async function readMetaCampaignAdSets(
  workspaceId: string,
  metaCampaignId: string,
): Promise<MetaApiResult<{ adSets: MetaCampaignAdSet[]; truncated: boolean }>> {
  if (!/^\d{1,32}$/.test(metaCampaignId)) throw new Error("campaign id is not numeric");
  const LIMIT = 50;
  return callMetaGraph(
    { workspaceId, operation: "read" },
    () => ({
      path: `${metaCampaignId}/adsets`,
      method: "GET",
      params: { fields: "id,name,status,effective_status,account_id,campaign_id,targeting", limit: String(LIMIT) },
    }),
    (payload) => {
      const data = (payload as { data?: unknown } | null)?.data;
      if (!Array.isArray(data)) throw new Error("no ad sets in response");
      const adSets: MetaCampaignAdSet[] = [];
      for (const item of data) {
        const r = item as Record<string, unknown>;
        if (typeof r?.id !== "string" || !/^\d{1,32}$/.test(r.id)) continue;
        const t = r.targeting;
        adSets.push({
          id: r.id,
          name: typeof r.name === "string" && r.name.trim() ? r.name : "(unnamed ad set)",
          status: typeof r.status === "string" ? r.status : "UNKNOWN",
          effectiveStatus: typeof r.effective_status === "string" ? r.effective_status : null,
          accountId: r.account_id,
          campaignId: r.campaign_id,
          targeting: t !== null && typeof t === "object" && !Array.isArray(t) ? (t as Record<string, unknown>) : null,
        });
      }
      return { adSets, truncated: data.length >= LIMIT };
    },
  );
}

/**
 * Replace one ad set's targeting. A WRITE (or, with `validateOnly`, a read — it
 * changes nothing). `targeting` is the FULL object, merged by the caller.
 */
export async function setMetaAdSetTargeting(options: {
  workspaceId: string;
  metaAdSetId: string;
  targeting: Record<string, unknown>;
  validateOnly?: boolean;
}): Promise<MetaApiResult<{ success: boolean }>> {
  if (!/^\d{1,32}$/.test(options.metaAdSetId)) throw new Error("ad set id is not numeric");
  return callMetaGraph(
    { workspaceId: options.workspaceId, operation: options.validateOnly ? "read" : "write" },
    () => ({
      path: options.metaAdSetId,
      method: "POST",
      body: options.validateOnly
        ? { targeting: options.targeting, execution_options: ["validate_only"] }
        : { targeting: options.targeting },
    }),
    (payload) => ({ success: (payload as { success?: unknown } | null)?.success !== false }),
  );
}

// ── STEP 6c: the campaign write operations, and the reconcile read ─────────
//
// EACH IS A NAMED FUNCTION, never a generic `graphRequest(path, method)` — see
// the header. The read/write classification is decided here, in this file, so
// no caller can meter a campaign creation as a read.
//
// `validateOnly` IS A REAL META CAPABILITY, not an approximation of Google's.
// Meta accepts `execution_options: ["validate_only"]` on ad-object creates and
// validates without creating — the reference project uses it for a readiness
// check. Passing it makes the pre-launch check Meta's own answer about the
// exact payload that will be sent, rather than our guess about a similar one.
// It is metered as a READ, because it changes nothing.

export interface MetaCreateResult {
  id: string;
}

function parseId(payload: unknown): MetaCreateResult {
  const id = (payload as { id?: unknown } | null)?.id;
  if (typeof id !== "string" || id.length === 0) {
    throw new Error("no id in create response");
  }
  return { id };
}

export interface MetaCreateOptions {
  workspaceId: string;
  /** `act_<id>`. */
  adAccountId: string;
  /** The Graph edge, e.g. `campaigns`, `adsets`, `adcreatives`, `ads`. */
  edge: string;
  params: Record<string, unknown>;
  /** True to validate without creating. Metered as a read. */
  validateOnly?: boolean;
}

/**
 * Create (or validate) one Meta ad object.
 *
 * ONE function for all four object types, because the transport concern is
 * identical and the DIFFERENCES are all in the params the pure plan builder
 * produced. The `edge` is not caller-chosen free text in practice — it comes
 * from a `MetaPlanStep`, whose `kind` is a closed set.
 *
 * PARAMETERS GO AS A JSON BODY, not a query string. Nested objects —
 * `targeting`, `object_story_spec` — must stay real JSON, and Meta's own docs
 * require a body for them; flattening them into query parameters is how a
 * targeting spec silently arrives as the string "[object Object]".
 */
export async function createMetaObject(
  options: MetaCreateOptions,
): Promise<MetaApiResult<MetaCreateResult>> {
  const account = options.adAccountId.startsWith("act_")
    ? options.adAccountId
    : `act_${options.adAccountId}`;

  return callMetaGraph(
    {
      workspaceId: options.workspaceId,
      // A validate-only call creates nothing, so it is a read.
      operation: options.validateOnly ? "read" : "write",
    },
    () => ({
      path: `${account}/${options.edge}`,
      method: "POST",
      body: options.validateOnly
        ? { ...options.params, execution_options: ["validate_only"] }
        : options.params,
    }),
    // A validate-only response has no id. The caller checks `validateOnly` and
    // ignores the value, so a missing id is not an error in that mode.
    (payload) => (options.validateOnly ? { id: "" } : parseId(payload)),
  );
}

export interface MetaNamedObject {
  id: string;
  name: string;
}

/**
 * Find an object this project created earlier, BY ITS DETERMINISTIC NAME.
 *
 * THE RECONCILE. Meta's launch is four separate calls with no transaction, so a
 * launch can stop between any two of them — and this is how the next attempt
 * discovers what already exists instead of creating a duplicate. It runs at
 * EVERY step, not once at the start, which is the difference from the Google
 * side where one atomic batch means one reconcile point.
 *
 * `filtering` is Meta's own server-side filter, so the match happens at Meta
 * rather than by pulling every object and scanning locally — which would be
 * both slow and a needless read of the merchant's other campaigns.
 */
export async function findMetaObjectByName(
  options: {
    workspaceId: string;
    adAccountId: string;
    /** `campaigns` | `adsets` | `adcreatives` | `ads`. */
    edge: string;
    /** The field to filter on, e.g. `campaign.name` or `adset.name`. */
    filterField: string;
    name: string;
  },
): Promise<MetaApiResult<MetaNamedObject | null>> {
  const account = options.adAccountId.startsWith("act_")
    ? options.adAccountId
    : `act_${options.adAccountId}`;

  return callMetaGraph(
    { workspaceId: options.workspaceId, operation: "read" },
    () => ({
      path: `${account}/${options.edge}`,
      method: "GET",
      params: {
        // Ids and names only. Status is TRANSIENT (§3.5.2) and we do not store
        // it, so reading it would be a field with nowhere to go.
        fields: "id,name",
        limit: "2",
        filtering: JSON.stringify([
          { field: options.filterField, operator: "EQUAL", value: options.name },
        ]),
      },
    }),
    (payload) => {
      const rows = (payload as { data?: unknown[] } | null)?.data;
      if (!Array.isArray(rows) || rows.length === 0) return null;
      const row = rows[0] as Record<string, unknown>;
      const id = typeof row.id === "string" ? row.id : null;
      if (id === null) return null;
      return { id, name: typeof row.name === "string" ? row.name : options.name };
    },
  );
}

export interface MetaUploadedImage {
  /** Meta's own hash for the uploaded bytes. Configuration, not a secret. */
  hash: string;
}

/**
 * Upload one image to a merchant's ad account, and get its `image_hash`.
 *
 * STEP 6d. A NAMED FUNCTION, not a generic `graphRequest` (D43): this is a
 * WRITE — it creates a durable `AdImage` object on the merchant's account — and
 * inferring that from the HTTP method is exactly the mis-metering D43 refuses.
 * It is metered on `meta_graph_write` like every other mutation.
 *
 * THE BYTES GO AS BASE64 IN THE BODY, and there is no URL anywhere in this
 * path. Meta also accepts a `url`, which would mean making an object in a
 * shared bucket publicly reachable for as long as Meta cared to fetch it —
 * `lib/creative/asset-storage.ts` explains why this project does not do that.
 * Sending bytes keeps every generated asset unreachable to anyone but the
 * workspace's own owner.
 *
 * The response shape is `{ images: { <name>: { hash, url } } }`, keyed by a name
 * Meta echoes back, so the hash is read from the FIRST entry rather than by
 * guessing the key. A missing hash is a `malformed_response`, never an empty
 * string written to a row.
 */
export async function uploadMetaAdImage(options: {
  workspaceId: string;
  /** `act_<id>`. */
  adAccountId: string;
  bytes: Uint8Array;
  /** Our own asset id plus an extension. Never a provider- or user-supplied name. */
  filename: string;
}): Promise<MetaApiResult<MetaUploadedImage>> {
  const account = options.adAccountId.startsWith("act_")
    ? options.adAccountId
    : `act_${options.adAccountId}`;

  return callMetaGraph(
    { workspaceId: options.workspaceId, operation: "write" },
    () => ({
      path: `${account}/adimages`,
      method: "POST",
      body: {
        bytes: Buffer.from(options.bytes).toString("base64"),
        name: options.filename,
      },
    }),
    (payload) => {
      const images = (payload as { images?: unknown } | null)?.images;
      if (images === null || typeof images !== "object") throw new Error("no images object");
      const first = Object.values(images as Record<string, unknown>)[0];
      const hash = (first as { hash?: unknown } | undefined)?.hash;
      if (typeof hash !== "string" || hash.length === 0) throw new Error("no image hash");
      return { hash };
    },
  );
}

/**
 * Pause or resume a Meta object.
 *
 * **NOTHING IN THIS PROJECT CALLS THIS AUTOMATICALLY (D1).** No optimizer, no
 * cron and no stop-loss ever pauses a merchant's campaign — the condition is
 * evaluated and REPORTED, never applied. This exists for an explicit,
 * user-initiated pause, and the caller must write the local status only AFTER
 * this resolves successfully: `setMetaCampaignLocalStatus` takes a required
 * `confirmedAt` for exactly that reason.
 *
 * The reference's own incident is why: a local `paused` write whose platform
 * call never landed, so the database said paused, the merchant was emailed that
 * spend had stopped, and the campaign was still live and still spending.
 */
export async function setMetaObjectStatus(options: {
  workspaceId: string;
  /** The object's own Meta id — campaign, ad set or ad. */
  metaObjectId: string;
  status: "ACTIVE" | "PAUSED";
}): Promise<MetaApiResult<{ success: boolean }>> {
  return callMetaGraph(
    { workspaceId: options.workspaceId, operation: "write" },
    () => ({
      path: options.metaObjectId,
      method: "POST",
      body: { status: options.status },
    }),
    (payload) => ({
      success: (payload as { success?: unknown } | null)?.success !== false,
    }),
  );
}
