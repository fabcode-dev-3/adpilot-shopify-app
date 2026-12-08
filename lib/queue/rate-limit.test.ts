import { test } from "node:test";
import assert from "node:assert/strict";

import {
  consumeRateLimit,
  MemoryRateLimitStore,
  UnavailableRateLimitStore,
  RATE_LIMITS,
  RATE_LIMITED_RESOURCE_VALUES,
  type RateLimitedResource,
} from "./rate-limit";

const WS_A = "44444444-4444-4444-8444-444444444441";
const WS_B = "44444444-4444-4444-8444-444444444442";
const T0 = Date.UTC(2026, 8, 7, 12, 0, 0);

// ── the §3.6.5 resource list ────────────────────────────────────────────────

test("EVERY resource §3.6.5 names is metered, and every metered resource has a limit", () => {
  // Spec §3.6.5: "Per-Workspace rate limits on every user-triggerable
  // third-party call: Firecrawl crawls and scrapes, DataForSEO expansions,
  // Anthropic calls, Replicate generations, Merchant API feed reads, Google Ads
  // API reads."
  //
  // ASSERTED AS A SUBSET, NOT AS EQUALITY, AND THAT CHANGED IN STEP 6b. The
  // first version froze the list at exactly those seven, and it then failed
  // when the Meta transport added `meta_graph_read`/`meta_graph_write` — a
  // metered call the spec's sentence predates. Freezing the list would push
  // future integrations toward NOT metering, which inverts the rule the test
  // exists to protect. So: every resource §3.6.5 names must be present, and
  // every resource present must have a rule (below). Adding a metered
  // integration is free; adding an UNmetered one is what fails.
  for (const named of [
    "anthropic_call",
    "dataforseo_expansion",
    "firecrawl_crawl",
    "firecrawl_scrape",
    "google_ads_read",
    "merchant_feed_read",
    "replicate_generation",
  ] as const) {
    assert.ok(
      (RATE_LIMITED_RESOURCE_VALUES as readonly string[]).includes(named),
      `§3.6.5 names "${named}" and it is not metered`,
    );
  }

  // Meta, added in Step 6b, with reads and writes metered SEPARATELY — a write
  // changes a merchant's ad account and counts against much stricter throttles.
  for (const named of ["meta_graph_read", "meta_graph_write"] as const) {
    assert.ok(
      (RATE_LIMITED_RESOURCE_VALUES as readonly string[]).includes(named),
      `"${named}" is not metered`,
    );
  }

  assert.equal(
    new Set(RATE_LIMITED_RESOURCE_VALUES).size,
    RATE_LIMITED_RESOURCE_VALUES.length,
    "a resource is listed twice",
  );

  for (const resource of RATE_LIMITED_RESOURCE_VALUES) {
    const rule = RATE_LIMITS[resource];
    assert.ok(rule, `${resource} has no rule`);
    assert.ok(rule.limit > 0, `${resource} has a nonsensical limit`);
    assert.ok(rule.windowMs > 0, `${resource} has a nonsensical window`);
  }
});

// ── the limit holds ─────────────────────────────────────────────────────────

test("the limit is enforced exactly, and the message explains it", async () => {
  const store = new MemoryRateLimitStore(() => T0);
  const resource: RateLimitedResource = "firecrawl_crawl";
  const { limit } = RATE_LIMITS[resource];

  for (let i = 1; i <= limit; i += 1) {
    const verdict = await consumeRateLimit(store, { workspaceId: WS_A, resource, now: T0 });
    assert.equal(verdict.allowed, true, `call ${i} of ${limit} should be allowed`);
    assert.equal(verdict.allowed === true && verdict.remaining, limit - i);
  }

  const refused = await consumeRateLimit(store, { workspaceId: WS_A, resource, now: T0 });
  assert.equal(refused.allowed, false);
  assert.equal(refused.allowed === false && refused.reason, "limit_reached");
  // §3.6.5 requires "a stated action on breach". A refusal with no reason is
  // the disabled-control-with-no-explanation pattern this project rejects.
  assert.ok(refused.allowed === false && refused.message.length > 40);
  assert.match(refused.allowed === false ? refused.message : "", /this workspace/i);
  assert.match(refused.allowed === false ? refused.message : "", /no partial result/i);
  assert.ok(refused.allowed === false && refused.retryAfterMs > 0);
});

// ── TENANCY: the whole point ────────────────────────────────────────────────

test("ONE WORKSPACE EXHAUSTING ITS ALLOWANCE LEAVES ANOTHER UNTOUCHED", async () => {
  // §2.1's failure, multi-tenant: "one Workspace can exhaust the shared
  // allowance for every other" — and none of the others did anything.
  const store = new MemoryRateLimitStore(() => T0);
  const resource: RateLimitedResource = "anthropic_call";
  const { limit } = RATE_LIMITS[resource];

  for (let i = 0; i < limit + 20; i += 1) {
    await consumeRateLimit(store, { workspaceId: WS_A, resource, now: T0 });
  }

  const exhausted = await consumeRateLimit(store, { workspaceId: WS_A, resource, now: T0 });
  assert.equal(exhausted.allowed, false, "workspace A should be out of allowance");

  const other = await consumeRateLimit(store, { workspaceId: WS_B, resource, now: T0 });
  assert.equal(other.allowed, true, "workspace B must have its FULL allowance");
  assert.equal(other.allowed === true && other.remaining, limit - 1);
});

test("resources are metered independently within one workspace", async () => {
  const store = new MemoryRateLimitStore(() => T0);
  const { limit } = RATE_LIMITS.firecrawl_crawl;

  for (let i = 0; i < limit; i += 1) {
    await consumeRateLimit(store, { workspaceId: WS_A, resource: "firecrawl_crawl", now: T0 });
  }
  const crawl = await consumeRateLimit(store, {
    workspaceId: WS_A,
    resource: "firecrawl_crawl",
    now: T0,
  });
  assert.equal(crawl.allowed, false);

  const scrape = await consumeRateLimit(store, {
    workspaceId: WS_A,
    resource: "firecrawl_scrape",
    now: T0,
  });
  assert.equal(scrape.allowed, true, "exhausting crawls must not block page reads");
});

// ── the window ──────────────────────────────────────────────────────────────

test("the allowance returns when the window rolls over", async () => {
  const rule = RATE_LIMITS.firecrawl_crawl;
  let clock = T0;
  const store = new MemoryRateLimitStore(() => clock);

  for (let i = 0; i < rule.limit; i += 1) {
    await consumeRateLimit(store, { workspaceId: WS_A, resource: "firecrawl_crawl", now: clock });
  }
  const refused = await consumeRateLimit(store, {
    workspaceId: WS_A,
    resource: "firecrawl_crawl",
    now: clock,
  });
  assert.equal(refused.allowed, false);

  // Into the next window. The counter's key changes AND its TTL has elapsed.
  clock = T0 + rule.windowMs + 2_000;
  const fresh = await consumeRateLimit(store, {
    workspaceId: WS_A,
    resource: "firecrawl_crawl",
    now: clock,
  });
  assert.equal(fresh.allowed, true);
  assert.equal(fresh.allowed === true && fresh.used, 1);
});

test("retryAfterMs points at the end of the CURRENT window, not a fixed delay", async () => {
  const rule = RATE_LIMITS.google_ads_read;
  const store = new MemoryRateLimitStore(() => T0);

  // Mid-window: 20 seconds into a 60-second window.
  const midWindow = Math.floor(T0 / rule.windowMs) * rule.windowMs + 20_000;
  for (let i = 0; i < rule.limit + 1; i += 1) {
    await consumeRateLimit(store, {
      workspaceId: WS_A,
      resource: "google_ads_read",
      now: midWindow,
    });
  }
  const refused = await consumeRateLimit(store, {
    workspaceId: WS_A,
    resource: "google_ads_read",
    now: midWindow,
  });
  assert.equal(refused.allowed, false);
  assert.equal(
    refused.allowed === false && refused.retryAfterMs,
    rule.windowMs - 20_000,
    "the retry should point at the window boundary",
  );
});

// ── fail closed ─────────────────────────────────────────────────────────────

test("AN UNAVAILABLE STORE REFUSES — it does not allow the call unmetered", async () => {
  // Allowing the call because we could not check is how an outage becomes an
  // unmetered spend on somebody else's key.
  const verdict = await consumeRateLimit(new UnavailableRateLimitStore(), {
    workspaceId: WS_A,
    resource: "anthropic_call",
    now: T0,
  });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.allowed === false && verdict.reason, "store_unavailable");
  assert.match(
    verdict.allowed === false ? verdict.message : "",
    /refused rather than run unmetered/i,
  );
});

test("the store's error never reaches the verdict", async () => {
  // An ioredis error can carry the address, and the address carries the
  // password. The caller gets a code; the connection layer owns diagnostics.
  class LeakyStore {
    async increment(): Promise<number> {
      throw new Error("connect ECONNREFUSED rediss://default:SECRETPASSWORD@host:6379");
    }
  }
  const verdict = await consumeRateLimit(new LeakyStore(), {
    workspaceId: WS_A,
    resource: "anthropic_call",
    now: T0,
  });
  assert.equal(verdict.allowed, false);
  const blob = JSON.stringify(verdict);
  assert.equal(blob.includes("SECRETPASSWORD"), false, "the verdict leaked the store's error");
  assert.equal(blob.includes("rediss://"), false);
});

// ── keys ────────────────────────────────────────────────────────────────────

test("a rate limit cannot be consumed without a valid workspace id", async () => {
  const store = new MemoryRateLimitStore(() => T0);
  await assert.rejects(() =>
    consumeRateLimit(store, {
      workspaceId: "global",
      resource: "anthropic_call",
      now: T0,
    }),
  );
});

test("counters are stored under DISTINCT keys per workspace and resource", async () => {
  const store = new MemoryRateLimitStore(() => T0);
  await consumeRateLimit(store, { workspaceId: WS_A, resource: "anthropic_call", now: T0 });
  await consumeRateLimit(store, { workspaceId: WS_B, resource: "anthropic_call", now: T0 });
  await consumeRateLimit(store, { workspaceId: WS_A, resource: "firecrawl_crawl", now: T0 });
  assert.equal(store.size(), 3, "three distinct counters expected");
});

test("consume-on-check: there is no separate consume() to forget", async () => {
  // A check-then-consume pair is two round trips with a race between them, and
  // the caller that forgets the second one gets an unmetered call. The API does
  // not offer it.
  const store = new MemoryRateLimitStore(() => T0);
  const first = await consumeRateLimit(store, {
    workspaceId: WS_A,
    resource: "firecrawl_crawl",
    now: T0,
  });
  assert.equal(first.allowed === true && first.used, 1, "the check itself consumed a unit");
});
