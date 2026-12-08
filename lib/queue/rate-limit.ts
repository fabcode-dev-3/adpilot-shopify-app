import { rateLimitKey } from "./keys";

// ─────────────────────────────────────────────────────────────────────────────
// PER-WORKSPACE RATE LIMITS ON SHARED THIRD-PARTY KEYS (spec §3.6.5).
//
// The keys are app-level; the consumption is per-Workspace. Single-tenant this
// could not matter, and both reference projects still hit the shape of it —
// "a dashboard load must not be able to throttle a user mid-launch". Here the
// same failure crosses tenants: one Workspace running a big crawl exhausts
// Firecrawl for every other Workspace, and none of them did anything.
//
// FIXED WINDOW, NOT A TOKEN BUCKET, and this is a deliberate trade. A fixed
// window admits up to 2× the limit across a window boundary; a token bucket
// does not, but needs a read-modify-write of two fields (tokens, lastRefill)
// which is only atomic with a Lua script — and a Lua script is a second
// artifact to keep in step with this table, evaluated in a place none of these
// tests can reach. `INCR` + `PEXPIRE` is atomic in one round trip with no
// script at all, and 2× a limit chosen for cost protection is still bounded
// cost protection. Written down so the trade is arguable rather than assumed.
//
// FAILS CLOSED. If the store cannot answer, the call is REFUSED with a stated
// reason. The alternative — allowing the call because we could not check — is
// how an outage becomes an unmetered spend on somebody else's key. It costs
// little here because the queue needs the same Redis: if Redis is unreachable
// there are no jobs to rate-limit anyway.
//
// THE STORE IS A PORT. `RedisRateLimitStore` talks to Redis;
// `MemoryRateLimitStore` is what every test in this project uses. That is not
// only convenience: the per-workspace ISOLATION property — A exhausting its
// limit leaves B untouched — is a property of the key construction and the
// counter, and it is worth asserting without an external service in the way.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The rate-limited resources, one per user-triggerable third-party call named
 * in §3.6.5. A closed set: a new integration adds a member here WITH a limit,
 * rather than making a call nobody metered.
 */
export const RATE_LIMITED_RESOURCE_VALUES = [
  "firecrawl_crawl",
  "firecrawl_scrape",
  "dataforseo_expansion",
  "anthropic_call",
  "replicate_generation",
  "merchant_feed_read",
  // Merchant Center DETECTION: one Merchant API `accounts.list` page, read only
  // when the `content` grant exists, to name the accounts linked to the
  // selected Ads customer. Separate from the feed read — a picker opened a few
  // times must not consume the allowance a Shopping build needs for its feed.
  "merchant_account_read",
  "google_ads_read",
  // ── Step 6b. Meta is not in §3.6.5's sentence, which predates the Meta
  // path — but the RULE it states is "every user-triggerable third-party
  // call", and a Graph call is one. Left unmetered, a Meta campaign build
  // would be the one path in the product that could exhaust a shared app's
  // allowance for every other Workspace, which is the exact failure §2.1
  // describes.
  "meta_graph_read",
  "meta_graph_write",
  // ── Phase 2. A catalogue walk is the one Shopify call this app makes, and it
  // is N requests rather than one — an unmetered sync of a 5,000-product store
  // would consume a shared app's Admin API allowance for every other Workspace,
  // which is the failure §2.1 describes.
  "shopify_admin_read",
] as const;

export type RateLimitedResource = (typeof RATE_LIMITED_RESOURCE_VALUES)[number];

export interface RateLimitRule {
  /** Permitted calls per window, per Workspace. */
  limit: number;
  windowMs: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * PER WORKSPACE, not global. Every number below is a configured product
 * decision recorded so it can be argued with — the same discipline §3.5.4
 * applies to retention windows. None is a measured provider limit, and none is
 * presented as one.
 *
 * They are sized to "a busy Workspace working normally", not to "the maximum
 * the provider allows", because the point is to stop one tenant consuming the
 * shared allowance rather than to reach it.
 */
export const RATE_LIMITS: Readonly<Record<RateLimitedResource, RateLimitRule>> = {
  // A full site crawl is the most expensive thing a Workspace can ask for, and
  // §3.6.5's caching discipline means a re-crawl is rarely the right answer.
  firecrawl_crawl: { limit: 3, windowMs: HOUR },
  // Single-page scrapes back landing-page evidence reads; more of them, cheaper.
  firecrawl_scrape: { limit: 60, windowMs: HOUR },
  dataforseo_expansion: { limit: 20, windowMs: HOUR },
  // Generous, because the structural firewalls mean a lot of small calls; the
  // COST ceiling is the real control on Claude spend, not this.
  anthropic_call: { limit: 120, windowMs: HOUR },
  replicate_generation: { limit: 30, windowMs: HOUR },
  merchant_feed_read: { limit: 12, windowMs: HOUR },
  merchant_account_read: { limit: 30, windowMs: HOUR },
  // Per MINUTE: reads are cheap in money and expensive in the app-level
  // developer-token allowance (register item V1), which is the shared resource
  // that actually runs out.
  google_ads_read: { limit: 60, windowMs: MINUTE },
  // Per MINUTE, like the Google reads and for the same reason: Meta's limits
  // are per-app and per-ad-account, so the scarce resource is shared across
  // every Workspace rather than owned by one.
  meta_graph_read: { limit: 60, windowMs: MINUTE },
  // WRITES ARE METERED SEPARATELY AND MORE TIGHTLY. A read is cheap and
  // idempotent; a write changes a merchant's ad account and counts against
  // Meta's own much stricter ad-creation throttles (error codes 4/17/80004).
  // One counter for both would let a burst of reads consume the allowance a
  // campaign launch needs.
  meta_graph_write: { limit: 20, windowMs: MINUTE },
  // Shopify's own Admin API budget is per-shop and refills continuously, so the
  // scarce resource here is OUR app's standing with that shop rather than
  // something shared across tenants. 120/minute is comfortably below what a
  // single shop allows and still walks a large catalogue quickly.
  shopify_admin_read: { limit: 120, windowMs: MINUTE },
};

export interface RateLimitStore {
  /**
   * Increment the counter at `key` and return its new value, setting the key to
   * expire in `ttlMs` if this call created it.
   *
   * MUST BE ATOMIC. A `get` then `set` lets two concurrent callers both read
   * `limit - 1` and both proceed — the same race the OAuth nonce claim avoids
   * with `findOneAndDelete`.
   */
  increment(key: string, ttlMs: number): Promise<number>;
}

export type RateLimitVerdict =
  | { allowed: true; resource: RateLimitedResource; used: number; remaining: number }
  | {
      allowed: false;
      resource: RateLimitedResource;
      reason: "limit_reached" | "store_unavailable";
      retryAfterMs: number;
      message: string;
    };

/**
 * Consume one unit of a Workspace's allowance for a resource.
 *
 * Consumes on check, rather than offering a separate `consume()`. A
 * check-then-consume pair is two round trips with a race between them, and the
 * caller that forgets the second one gets an unmetered call — which is the
 * failure mode that matters, so the API does not make it available.
 */
export async function consumeRateLimit(
  store: RateLimitStore,
  input: { workspaceId: string; resource: RateLimitedResource; now?: number },
): Promise<RateLimitVerdict> {
  const rule = RATE_LIMITS[input.resource];
  const now = input.now ?? Date.now();
  const windowStart = Math.floor(now / rule.windowMs) * rule.windowMs;
  const msUntilNextWindow = windowStart + rule.windowMs - now;

  // THE KEY IS BUILT OUTSIDE THE `try`, AND THAT IS A FIX RATHER THAN A STYLE
  // CHOICE. The first version built it inside, so a `KeyScopeError` — an
  // invalid workspace id, i.e. a TENANCY BUG in the caller — was caught by the
  // catch below and reported as `store_unavailable`. A programming error
  // presented as a transient outage is the worst possible packaging for it:
  // the caller retries, the retry fails the same way, and nobody looks at the
  // workspace id. A refusal to build a workspace-scoped key must propagate.
  const key = rateLimitKey(input.workspaceId, input.resource, windowStart);

  let used: number;
  try {
    used = await store.increment(
      key,
      // A little past the window so a counter cannot be reaped a millisecond
      // early and hand a Workspace a fresh allowance inside its own window.
      rule.windowMs + 1_000,
    );
  } catch {
    // The error is NOT propagated and NOT logged with its cause here: a Redis
    // client error can carry the connection string, which carries the password.
    // The caller gets a code; the connection layer owns its own diagnostics.
    return {
      allowed: false,
      resource: input.resource,
      reason: "store_unavailable",
      retryAfterMs: 30_000,
      message:
        "This workspace's usage allowance could not be checked, so the request was " +
        "refused rather than run unmetered. Try again shortly.",
    };
  }

  if (used > rule.limit) {
    return {
      allowed: false,
      resource: input.resource,
      reason: "limit_reached",
      retryAfterMs: msUntilNextWindow,
      message: describeLimit(input.resource, rule, msUntilNextWindow),
    };
  }

  return {
    allowed: true,
    resource: input.resource,
    used,
    remaining: rule.limit - used,
  };
}

/**
 * The user-facing sentence.
 *
 * It names the resource, the limit and when the allowance returns, because
 * §3.6.5 requires "a stated action on breach" and a refusal with no reason is
 * the disabled-control-with-no-explanation pattern this project rejects
 * everywhere else. It says "this workspace", so a merchant with two Workspaces
 * knows which one is affected.
 */
function describeLimit(
  resource: RateLimitedResource,
  rule: RateLimitRule,
  retryAfterMs: number,
): string {
  const windowLabel = rule.windowMs === MINUTE ? "minute" : rule.windowMs === HOUR ? "hour" : `${Math.round(rule.windowMs / MINUTE)} minutes`;
  const wait = retryAfterMs < MINUTE
    ? `${Math.max(1, Math.ceil(retryAfterMs / 1000))} seconds`
    : `${Math.ceil(retryAfterMs / MINUTE)} minutes`;
  return (
    `This workspace has used its ${RESOURCE_LABELS[resource]} allowance for this ${windowLabel} ` +
    `(${rule.limit} per ${windowLabel}). It resets in about ${wait}. Nothing was changed and ` +
    "no partial result was produced."
  );
}

const RESOURCE_LABELS: Readonly<Record<RateLimitedResource, string>> = {
  firecrawl_crawl: "site-crawl",
  firecrawl_scrape: "page-read",
  dataforseo_expansion: "keyword-research",
  anthropic_call: "AI",
  replicate_generation: "image-generation",
  merchant_feed_read: "product-feed",
  merchant_account_read: "Merchant Center account",
  google_ads_read: "Google Ads read",
  meta_graph_read: "Meta read",
  meta_graph_write: "Meta change",
  shopify_admin_read: "Shopify product read",
};

// ── stores ──────────────────────────────────────────────────────────────────

/**
 * In-memory, per-process. Used by tests, and correct nowhere else — two Next
 * server instances would each have their own counter, so the effective limit
 * would be the rule times the instance count.
 */
export class MemoryRateLimitStore implements RateLimitStore {
  private readonly counters = new Map<string, { value: number; expiresAt: number }>();

  constructor(private readonly clock: () => number = Date.now) {}

  async increment(key: string, ttlMs: number): Promise<number> {
    const now = this.clock();
    const existing = this.counters.get(key);

    if (!existing || existing.expiresAt <= now) {
      this.counters.set(key, { value: 1, expiresAt: now + ttlMs });
      return 1;
    }

    existing.value += 1;
    return existing.value;
  }

  /** Test seam only. */
  size(): number {
    return this.counters.size;
  }
}

/** A store that always throws, so the fail-closed path is testable. */
export class UnavailableRateLimitStore implements RateLimitStore {
  async increment(): Promise<number> {
    throw new Error("store unavailable");
  }
}
