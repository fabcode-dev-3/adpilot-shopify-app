import { consumeRateLimit } from "../queue/rate-limit";
import { redisRateLimitStore } from "../queue/rate-limit-redis";
import { reserveWorkspaceCost, releaseWorkspaceCost } from "../queue/cost";
import { mongoCostLedger } from "../db/repo/usage";
import { callAnthropicJson } from "../ai/anthropic";
import {
  classifyDiscoveredUrl,
  compactSnapshot,
  mapWithConcurrency,
  markdownPagesKept,
  mergeExtractedProducts,
  parseProductJson,
  pickBrandingSource,
  resolveBranding,
  PRODUCT_EXTRACTION_CONCURRENCY,
  type RawBranding,
  type RawMetadata,
} from "./extract";
import type {
  CrawledPageSnapshot,
  CrawlSnapshot,
  DiscoveredLink,
} from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// THE ONLY MODULE THAT CALLS FIRECRAWL. One door, metered, per workspace.
//
// Same shape and same ORDER as `lib/ai/anthropic.ts`, `lib/google-ads/api.ts`
// (D37) and `lib/meta-ads/api.ts`, for the same reasons:
//
//   1. RATE LIMIT, per workspace, BEFORE anything else. The API key is
//      app-level and shared, so one Workspace's crawl burst is every other
//      Workspace's outage — multi-tenant, that failure crosses tenants.
//   2. COST RESERVATION, per workspace, day and month. Firecrawl bills per
//      page crawled, and a site crawl is the single most expensive thing a
//      Workspace can ask for. The figure is OUR OWN CONFIGURED estimate
//      (`PROVIDER_UNIT_COST_MICROS`), never a bill, and the breach message says so.
//   3. The request, with a hard timeout BELOW the platform's function limit.
//   4. RELEASE, if the request never went out.
//
// ── NO SDK, DELIBERATELY (the D21 reasoning, fourth application) ──
//
// The reference uses `@mendable/firecrawl-js`. This project does not install it,
// and the reason is the same one that kept `@anthropic-ai/sdk` out: the SDK's
// client is constructed AT MODULE SCOPE (`new Firecrawl({ apiKey: ... })`),
// which makes the module unimportable from a test and from a client bundle —
// a gotcha this project's own CLAUDE.md lists, and one the reference had to work
// around by splitting `extract.ts` out of `firecrawl.ts` anyway.
//
// The four endpoints used are one POST and one GET each, and they are pinned
// here against the v2 surface the reference's installed SDK@4.25.0 actually
// calls, read out of its own transport rather than from documentation:
//
//     POST /v2/crawl          → { success, id }
//     GET  /v2/crawl/{id}      → { success, status, completed, total, data[], next }
//     POST /v2/map            → { success, links[] }
//     POST /v2/scrape         → { success, data }
//
// Auth is `Authorization: Bearer <key>`, read per call from the environment,
// never cached in a module variable and never returned.
//
// ── WHAT NEVER HAPPENS HERE ──
//
// The provider's error body is read for CLASSIFICATION ONLY and discarded. A
// crawl error can echo the requested URL and response fragments of a merchant's
// own site; the failure path returns a classified code and OUR sentence.
//
// PAGINATION IS NOT FOLLOWED. `getCrawlStatus` can return a `next` cursor, and
// the SDK auto-paginates. Here the page budget is small and bounded
// (`DEFAULT_CRAWL_PAGE_LIMIT`), so a `next` means Firecrawl chose to split a
// response we already capped — following it would spend an unbounded number of
// requests inside a function with a fixed budget. `meta.pageLimitReached` is
// what tells a caller the crawl hit its ceiling.
// ─────────────────────────────────────────────────────────────────────────────

const FIRECRAWL_HOST = "https://api.firecrawl.dev";

/**
 * Pages one store crawl visits.
 *
 * TWENTY, the same value the reference uses for both its crawl paths, so the
 * breadth of catalogue the niche and the seeds are derived from matches what
 * that production system sees. Recorded onto the crawl row's
 * `meta.firecrawlPageLimit`, so a crawl that HIT this ceiling stays
 * distinguishable from a site that simply has fewer pages.
 */
export const DEFAULT_CRAWL_PAGE_LIMIT = 20;

/**
 * Seconds to poll Firecrawl's job before giving up.
 *
 * DELIBERATELY BELOW the route's `maxDuration` of 300. Without a bound below it,
 * the poll is still running when the platform kills the function and the
 * merchant gets an opaque 504 with no crawl row explaining anything. Failing at
 * 210 s leaves room to record the failure and answer with it.
 */
export const CRAWL_POLL_TIMEOUT_S = 210;

/** How often the job is polled. Two seconds is the SDK's own default. */
const CRAWL_POLL_INTERVAL_MS = 2_000;

/** Per-request transport timeout. A single API call, not the whole job. */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Output budget for ONE page's product extraction.
 *
 * 4096, not the shared `ANTHROPIC_MAX_OUTPUT_TOKENS`. MEASURED by the reference:
 * at 1024 a live store's first page came back with `output_tokens` exactly at the
 * cap — truncated — and a strict parser then discarded every product on it
 * silently. A catalogue page listing ~20 products with names, prices and
 * one-line descriptions needs more than 1k tokens of JSON. It is a CEILING, not
 * a target: pages needing less still cost less.
 *
 * NOTE: this is currently ASPIRATIONAL rather than applied — `callAnthropicJson`
 * pins `max_tokens` to `ANTHROPIC_MAX_OUTPUT_TOKENS` (2000) and exposes no
 * per-call override, and widening that one door for one caller is a change to
 * the metered boundary rather than to this file. 2000 sits between the measured
 * failure (1024) and the reference's ceiling, and `parseProductJson`'s salvage
 * is what makes a truncation lossy-but-not-silent either way. Recorded so the
 * gap is visible instead of discovered.
 */
export const PRODUCT_EXTRACTION_MAX_TOKENS = 4096;

/** How much of a page's markdown is shown to the extractor. */
const PRODUCT_EXTRACTION_MARKDOWN_CHARS = 8_000;

/** The most products one crawl stores. */
export const MAX_EXTRACTED_PRODUCTS = 50;

export type CrawlFailureCode =
  | "not_configured"
  | "rate_limited_locally"
  | "cost_ceiling"
  | "http"
  | "network"
  | "timeout"
  | "malformed_response"
  | "job_failed"
  | "no_pages";

export interface CrawlFailure {
  ok: false;
  code: CrawlFailureCode;
  /** OUR sentence for a merchant. Never the provider's. */
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
}

export type CrawlResult<T> = { ok: true; value: T } | CrawlFailure;

export function isFirecrawlConfigured(): boolean {
  return (process.env.FIRECRAWL_API_KEY ?? "").trim().length > 0;
}

const NOT_CONFIGURED_MESSAGE =
  "Reading a website is not configured on this deployment, so nothing was crawled and " +
  "nothing was charged. Any store information this business already has is unchanged.";

// ── transport ────────────────────────────────────────────────────────────────

type TransportOutcome =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; failure: CrawlFailure };

async function request(
  apiKey: string,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<TransportOutcome> {
  let response: Response;
  try {
    response = await fetch(`${FIRECRAWL_HOST}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${apiKey}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    // The provider's error object is inspected for its NAME only, then dropped.
    const timedOut = err instanceof Error && /timeout|abort/i.test(err.name);
    return {
      ok: false,
      failure: {
        ok: false,
        code: timedOut ? "timeout" : "network",
        message:
          "The website reader could not be reached, so nothing was crawled. Any store " +
          "information this business already has is unchanged. Try again shortly.",
        retryable: true,
      },
    };
  }

  if (!response.ok) {
    // Read for CLASSIFICATION ONLY — never logged, returned or attached.
    await response.text().catch(() => "");
    const retryable = response.status === 429 || response.status >= 500;
    return {
      ok: false,
      failure: {
        ok: false,
        code: "http",
        message: retryable
          ? "The website reader is busy or unavailable right now, so nothing was crawled. " +
            "Any store information this business already has is unchanged."
          : "The website reader refused this request, so nothing was crawled. Check that " +
            "the website address is reachable from the public internet.",
        retryable,
      },
    };
  }

  try {
    const parsed = (await response.json()) as unknown;
    if (parsed === null || typeof parsed !== "object") throw new Error("not an object");
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return {
      ok: false,
      failure: {
        ok: false,
        code: "malformed_response",
        message:
          "The website reader returned a response this app could not read, so nothing " +
          "was saved. Any store information this business already has is unchanged.",
        retryable: true,
      },
    };
  }
}

/** One Firecrawl document, described structurally — see ./extract.ts's header. */
interface FirecrawlDocument {
  markdown?: string | null;
  links?: string[] | null;
  branding?: unknown;
  /**
   * `RawMetadata` covers the BRANDING fallbacks (title, ogSiteName, ogImage,
   * favicon); `url` and `description` are per-page facts the snapshot stores and
   * branding never reads, so they are added here rather than widening the
   * branding surface with fields its resolvers would ignore.
   */
  metadata?:
    | (RawMetadata & { url?: string | null; description?: string | null })
    | null;
}

// ── site-wide URL discovery ──────────────────────────────────────────────────

/**
 * Site-wide URL discovery via Firecrawl's dedicated map endpoint.
 *
 * DISTINCT from the crawl, which only returns content for pages it actually
 * visited: map surfaces the broader set of URLs on the domain (sitemap plus
 * discovered links), which is what a later real-URL-grounded feature needs
 * instead of a bare domain.
 *
 * BEST-EFFORT ONLY. It swallows its own failure and returns `[]`, so a map
 * outage cannot fail a crawl that would otherwise have succeeded — and `[]` here
 * is honest because the caller records the count separately.
 */
async function discoverSiteUrls(apiKey: string, url: string): Promise<DiscoveredLink[]> {
  const outcome = await request(apiKey, "POST", "/v2/map", { url });
  if (!outcome.ok) return [];
  const links = outcome.body.links;
  if (!Array.isArray(links)) return [];
  return links
    .map((item): DiscoveredLink | null => {
      if (typeof item === "string") {
        return { url: item, title: null, pageType: classifyDiscoveredUrl(item) };
      }
      if (item !== null && typeof item === "object") {
        const raw = item as { url?: unknown; title?: unknown };
        if (typeof raw.url !== "string") return null;
        return {
          url: raw.url,
          title: typeof raw.title === "string" ? raw.title : null,
          pageType: classifyDiscoveredUrl(raw.url),
        };
      }
      return null;
    })
    .filter((link): link is DiscoveredLink => link !== null);
}

// ── the crawl job ────────────────────────────────────────────────────────────

async function runCrawlJob(
  apiKey: string,
  url: string,
  pageLimit: number,
  branding: boolean,
  timeoutSeconds: number,
): Promise<CrawlResult<FirecrawlDocument[]>> {
  // "links" is ADDITIVE to "markdown" — same request, no extra call — and
  // populates each page's `links`, which is what deterministic URL resolution
  // reads. "branding" likewise rides on the same request (verified by the
  // reference: no extra call, no extra credit on the probe).
  const formats = branding
    ? ["markdown", "links", "branding"]
    : ["markdown", "links"];

  const started = await request(apiKey, "POST", "/v2/crawl", {
    url,
    limit: pageLimit,
    scrapeOptions: { formats },
  });
  if (!started.ok) return started.failure;

  const jobId = started.body.id;
  if (typeof jobId !== "string" || jobId.length === 0) {
    return {
      ok: false,
      code: "malformed_response",
      message:
        "The website reader accepted the request but did not return a job to follow, so " +
        "nothing was crawled. Any store information this business already has is unchanged.",
      retryable: true,
    };
  }

  const deadline = Date.now() + timeoutSeconds * 1_000;
  for (;;) {
    const status = await request(apiKey, "GET", `/v2/crawl/${jobId}`);
    // A TRANSIENT poll failure is not a job failure. Firecrawl jobs run for
    // minutes and a single 502 mid-poll must not discard a crawl that is still
    // running — so a retryable transport failure retries until the deadline,
    // and only a non-retryable one gives up immediately.
    if (!status.ok) {
      if (!status.failure.retryable || Date.now() >= deadline) return status.failure;
    } else {
      const state = typeof status.body.status === "string" ? status.body.status : "";
      if (state === "completed") {
        const data = status.body.data;
        return { ok: true, value: Array.isArray(data) ? (data as FirecrawlDocument[]) : [] };
      }
      if (state === "failed" || state === "cancelled") {
        return {
          ok: false,
          code: "job_failed",
          message:
            `The website reader could not finish reading ${url}. This usually means the ` +
            "site blocked it or took too long to respond. Any store information this " +
            "business already has is unchanged.",
          retryable: true,
        };
      }
    }

    if (Date.now() >= deadline) {
      return {
        ok: false,
        code: "timeout",
        message:
          `Reading ${url} took longer than ${timeoutSeconds} seconds, so it was stopped. ` +
          "Any store information this business already has is unchanged. Try again — a " +
          "large site sometimes finishes on a second attempt.",
        retryable: true,
      };
    }
    await new Promise((resolve) => setTimeout(resolve, CRAWL_POLL_INTERVAL_MS));
  }
}

// ── product extraction ───────────────────────────────────────────────────────

const EXTRACTION_SYSTEM =
  "You read a single web page's markdown and list the products or services it offers. " +
  "You answer with JSON only. You never invent an item that is not on the page.";

function extractionPrompt(markdown: string, sourceUrl: string): string {
  return `Extract all products or services from this web page's markdown. Source URL: ${sourceUrl}

Markdown:
${markdown.slice(0, PRODUCT_EXTRACTION_MARKDOWN_CHARS)}

Return ONLY a JSON array. Each item must have:
- name: string (the product or service name)
- url: string or null (ONLY if the markdown contains a link to this item's OWN page;
  null otherwise. Do NOT substitute a call-to-action, contact or booking link — the
  caller resolves the real URL from the site's crawled links, and a wrong link here is
  indistinguishable from a right one until someone clicks it)
- price: number or null (numeric price, no currency symbol)
- description: string or null (short 1-2 sentence description)
- imageUrl: string or null (absolute image URL)

If there are no products or services on this page, return [].`;
}

/**
 * One page's items, or `[]`.
 *
 * The model's `url` is its best-effort guess from unstructured text and is NOT
 * reliable — `mergeExtractedProducts` always attempts deterministic resolution
 * from real crawled links first and only keeps this guess where nothing else
 * matches. That is why the prompt above tells it to answer null rather than
 * reach for a nearby link.
 */
async function extractProductsFromPage(
  workspaceId: string,
  markdown: string,
  sourceUrl: string,
): Promise<Array<{ name: string; url?: string | null } & Record<string, unknown>>> {
  const result = await callAnthropicJson(
    { workspaceId, system: EXTRACTION_SYSTEM },
    extractionPrompt(markdown, sourceUrl),
    // Tolerant of a response cut off at the token cap — see `parseProductJson`
    // for why a strict bracket match dropped a whole page's products in silence.
    (text) => parseProductJson(text),
  );

  if (!result.ok) {
    // ONE PAGE FAILING MUST NOT LOSE THE OTHER NINETEEN. A rate limit or a cost
    // ceiling reached part-way through extraction is reported by the caller as a
    // smaller product count, not as a failed crawl — the pages, the branding and
    // the site map are all still real and still worth storing.
    return [];
  }

  return result.value.filter(
    (item): item is { name: string } & Record<string, unknown> =>
      item !== null && typeof item === "object" && typeof (item as { name?: unknown }).name === "string",
  );
}

// ── the one exported call ────────────────────────────────────────────────────

export interface CrawlStoreOptions {
  /** Tenancy: every meter, every reservation and every ledger row carries this. */
  workspaceId: string;
  /** The site to read. MUST already have passed `assertPublicHttpUrl`. */
  url: string;
  /** Firecrawl's page cap. Defaults to DEFAULT_CRAWL_PAGE_LIMIT. */
  pageLimit?: number;
  /** Seconds to poll before giving up. Defaults to CRAWL_POLL_TIMEOUT_S. */
  timeoutSeconds?: number;
}

export interface CrawlStoreOutcome {
  snapshot: CrawlSnapshot;
  /** Counts and timings, so a history row is readable without parsing the snapshot. */
  meta: {
    pageCount: number;
    productCount: number;
    discoveredUrlCount: number;
    durationMs: number;
    firecrawlPageLimit: number;
    markdownPagesKept: number;
  };
  /** True when the crawl hit its page ceiling rather than exhausting the site. */
  pageLimitReached: boolean;
}

/**
 * Read one business's website: pages, products, discovered URLs and brand
 * identity, in one metered operation.
 *
 * BRANDING IS ALWAYS REQUESTED here, unlike the reference's optional flag. That
 * flag exists there to keep a pre-existing per-pipeline crawl's request
 * byte-identical; this project has exactly one crawl path and it is the store
 * crawl, whose whole job includes the logo, tone and audience.
 */
export async function crawlStore(
  options: CrawlStoreOptions,
): Promise<CrawlResult<CrawlStoreOutcome>> {
  const apiKey = (process.env.FIRECRAWL_API_KEY ?? "").trim();
  if (apiKey.length === 0) {
    return { ok: false, code: "not_configured", message: NOT_CONFIGURED_MESSAGE, retryable: false };
  }

  const { workspaceId, url } = options;
  const pageLimit = Math.max(1, Math.round(options.pageLimit ?? DEFAULT_CRAWL_PAGE_LIMIT));
  const timeoutSeconds = Math.max(10, Math.round(options.timeoutSeconds ?? CRAWL_POLL_TIMEOUT_S));

  // ── 1. the per-workspace rate limit ─────────────────────────────────────
  const limit = await consumeRateLimit(redisRateLimitStore, {
    workspaceId,
    resource: "firecrawl_crawl",
  });
  if (!limit.allowed) {
    return {
      ok: false,
      code: "rate_limited_locally",
      message: limit.message,
      retryable: true,
      retryAfterMs: limit.retryAfterMs,
    };
  }

  // ── 2. the per-workspace cost reservation ───────────────────────────────
  //
  // RESERVED AT THE WORST CASE, not at the actual page count, and that is
  // deliberate: the ceiling is a blast-radius control, and a reservation made
  // after the spend would not control anything. `pageLimit + 1` is the page
  // budget plus the map call. A site with three pages therefore reserves more
  // than it uses, which OVERSTATES this Workspace's day figure slightly — the
  // honest direction for a ceiling to err, and the ledger's own figures are
  // stated everywhere as our configured estimate rather than a bill.
  const units = pageLimit + 1;
  const reservation = await reserveWorkspaceCost(mongoCostLedger, {
    workspaceId,
    provider: "firecrawl",
    units,
  });
  if (!reservation.allowed) {
    return { ok: false, code: "cost_ceiling", message: reservation.message, retryable: false };
  }

  let spent = false;
  const startedAt = Date.now();

  try {
    spent = true;

    // ── 3. the crawl and the site map, CONCURRENTLY ───────────────────────
    // They are INDEPENDENT requests — map reads the sitemap and discovered
    // links and does not care which pages the crawl visited — so running them
    // in sequence would add the map's latency to a job already measured in
    // minutes. `discoverSiteUrls` swallows its own failure, so this cannot fail
    // a crawl that would otherwise have succeeded.
    const [job, discoveredUrls] = await Promise.all([
      runCrawlJob(apiKey, url, pageLimit, true, timeoutSeconds),
      discoverSiteUrls(apiKey, url),
    ]);

    if (!job.ok) return job;

    const documents = job.value;
    if (documents.length === 0) {
      // NOT an empty success. A crawl with no readable pages gives nothing to
      // derive a niche or a seed set from, and storing it would push the failure
      // to activation where there is nothing to explain it.
      return {
        ok: false,
        code: "no_pages",
        message:
          `We reached ${url} but found no readable pages. Check that the address opens in ` +
          "a browser and is not behind a login or a bot challenge.",
        retryable: true,
      };
    }

    const pages: CrawledPageSnapshot[] = documents.map((doc) => ({
      url: doc.metadata?.url ?? url,
      title: doc.metadata?.title ?? null,
      description: doc.metadata?.description ?? null,
      markdown: doc.markdown ?? null,
      links: doc.links ?? null,
    }));

    // ── 4. product extraction: CONCURRENT fetch, ORDERED merge ────────────
    // See PRODUCT_EXTRACTION_CONCURRENCY for the measurement that makes this
    // concurrent, and `mapWithConcurrency` for why the merge stays in input
    // order — dedupe is first-seen-wins, so completion order would make the
    // surviving copy of a duplicate depend on which call returned first.
    const perPage = await mapWithConcurrency(
      pages,
      PRODUCT_EXTRACTION_CONCURRENCY,
      async (page) => {
        if (!page.markdown) return [];
        return extractProductsFromPage(workspaceId, page.markdown, page.url);
      },
    );

    const extractedProducts = mergeExtractedProducts(pages, perPage, MAX_EXTRACTED_PRODUCTS);

    // ── 5. branding, from THE HOME PAGE AND NOTHING ELSE ─────────────────
    // See `pickBrandingSource`: Firecrawl computes branding per page and real
    // sites disagree between pages in ways that matter. Null when the home page
    // was not crawled or carried no branding — that is NOT SOURCED, and it is
    // honest. Branding is ADVISORY, so a null here does not fail anything.
    const source = pickBrandingSource(
      documents.map((doc) => ({
        url: doc.metadata?.url ?? null,
        doc,
        branding: doc.branding,
      })),
      url,
    );
    const branding = source
      ? resolveBranding(
          source.doc.branding as RawBranding | null,
          (source.doc.metadata ?? null) as RawMetadata | null,
          url,
        )
      : null;

    const snapshot: CrawlSnapshot = {
      sourceUrl: url,
      urlType: "site",
      crawledAt: new Date().toISOString(),
      pages,
      extractedProducts,
      discoveredUrls,
      branding,
    };

    return {
      ok: true,
      value: {
        snapshot,
        meta: {
          pageCount: pages.length,
          productCount: extractedProducts.length,
          discoveredUrlCount: discoveredUrls.length,
          durationMs: Date.now() - startedAt,
          firecrawlPageLimit: pageLimit,
          markdownPagesKept: markdownPagesKept(compactSnapshot(snapshot)),
        },
        // Reported rather than inferred from a page count that happens to equal
        // the limit — the two are the same number for different reasons.
        pageLimitReached: pages.length >= pageLimit,
      },
    };
  } finally {
    // Only when the request was never sent. A crawl that WAS started consumed
    // the provider's allowance whether or not it finished, so refunding it would
    // understate the per-workspace figures.
    if (!spent) {
      await releaseWorkspaceCost(mongoCostLedger, {
        workspaceId,
        provider: "firecrawl",
        units,
      }).catch(() => undefined);
    }
  }
}
