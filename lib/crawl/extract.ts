// ─────────────────────────────────────────────────────────────────────────────
// Pure extraction and compaction for the crawl — no I/O, no clock, no provider.
//
// WHY THIS IS SEPARATE FROM ./firecrawl.ts
//
// That module reads `process.env`, calls `fetch`, and reaches the per-workspace
// rate limiter and cost ledger. The logic worth asserting on — the branding
// fallback chains, the URL classifier, the slug matcher, the snapshot compaction
// — is pure string and object work, and it is the part where a wrong answer is
// invisible rather than loud. Same split the reference made, and the same split
// this project already makes for `lib/creative/grounding.ts` beside its
// generator.
//
// EVERY FIELD SOURCE BELOW WAS MEASURED BY THE REFERENCE, NOT READ OFF A .d.ts
//
// `google-adsPilot` probed this live against @mendable/firecrawl-js@4.25.0 and a
// real storefront on 2026-08-25, and recorded three things the type declarations
// did not say. They are reproduced here because they are the REASON for the
// fallback chains below, and a chain whose reason is lost gets "simplified":
//
//   1. `branding.logo` AND `branding.images.logo` are BOTH populated, with the
//      same value. Neither is documented as authoritative, so both are tried.
//   2. `branding.tone` — declared as `{ voice?, emojiUsage? }`, and expected to
//      supply brandVoice — came back UNDEFINED. What is actually populated is
//      `branding.personality` (`{ tone, energy, targetAudience }`). So brandTone
//      and targetAudience have a real source and brandVoice, on that store, does
//      not. `brandVoice` is still read from its declared field, and is NEVER
//      substituted from `personality`, which answers a different question.
//   3. `branding.brandName` exists and is not in the published type at all. It
//      is the best store-name source available, ahead of `ogSiteName`.
//
// NOTE ON IMPORTS: every value import here is RELATIVE, not "@/". `npm test`
// runs `node --test` through jiti, which does not resolve the path alias for
// VALUE imports — a "@/" here makes every test in this directory fail to load.
// ─────────────────────────────────────────────────────────────────────────────

import {
  MAX_CRAWL_MARKDOWN_CHARS,
  MAX_CRAWL_PAGES_FOR_TRUST,
  NON_MARKETING_PATH,
  NON_PAGE_URL,
} from "./page-urls";
import { cleanOptional, normalizeBrandTone } from "../store/crawl-state";
import type { StoreExtract } from "../store/crawl-state";
import type { BrandTone } from "../domain/vocabulary";
import type {
  CompactCrawlSnapshot,
  CrawlSnapshot,
  DiscoveredLinkType,
} from "./types";

// ── URL classification ───────────────────────────────────────────────────────

/**
 * Path-pattern heuristics for classifying a discovered URL. NO model call — this
 * is plain string matching against the URL path. Order matters: specific patterns
 * are checked before the generic "navigation" fallback.
 */
const PAGE_TYPE_PATTERNS: Array<{ type: DiscoveredLinkType; pattern: RegExp }> = [
  { type: "product", pattern: /\/products?\// },
  { type: "collection", pattern: /\/(collections?|categor(?:y|ies))\//i },
  { type: "blog", pattern: /\/(blogs?|articles?|news)\//i },
  { type: "faq", pattern: /\/(faq|faqs|help|support)/i },
  { type: "contact", pattern: /\/contact/i },
  { type: "about", pattern: /\/about/i },
];

export function classifyDiscoveredUrl(url: string): DiscoveredLinkType {
  for (const { type, pattern } of PAGE_TYPE_PATTERNS) {
    if (pattern.test(url)) return type;
  }
  try {
    const segments = new URL(url).pathname.split("/").filter(Boolean);
    if (segments.length <= 1) return "navigation";
  } catch {
    // malformed URL — fall through to "other"
  }
  return "other";
}

/** Matches a path that looks like an individual product page. */
const PRODUCT_URL_PATTERN = /\/products?\//i;

export function looksLikeProductUrl(url: string): boolean {
  return PRODUCT_URL_PATTERN.test(url);
}

export function slugTokens(value: string): Set<string> {
  return new Set(
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      // Drop tiny/noise tokens (ids, "a", "of", ...).
      .filter((token) => token.length > 2),
  );
}

/** Hostname without a leading www, or null. */
export function hostnameOf(url: string | null | undefined): string | null {
  const raw = cleanOptional(url);
  if (!raw) return null;
  try {
    return new URL(raw).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

/**
 * Coverage bar for matching against links already known to be PRODUCT pages.
 * Half the name's significant words is enough there, because the candidate pool
 * is small and every member is already the right kind of page.
 */
export const PRODUCT_LINK_MIN_COVERAGE = 0.5;

/**
 * Coverage bar for matching against every link on the site. The pool is an order
 * of magnitude wider and full of blog posts, so the name must be fully accounted
 * for.
 *
 * MEASURED by the reference on a live services site: at this bar 29 of 50
 * offerings resolved to their own page and none resolved to a blog post.
 * Lowering it to 0.67 changed nothing — there is no band of near-misses to win
 * back, only noise to let in.
 */
export const SITE_LINK_MIN_COVERAGE = 1;

/** Links that could plausibly be an offering's own page, on the advertiser's own host. */
export function plausibleOfferingLinks(
  links: readonly string[],
  siteHost: string | null,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const link of links) {
    if (NON_PAGE_URL.test(link) || NON_MARKETING_PATH.test(link)) continue;
    let parsed: URL;
    try {
      parsed = new URL(link);
    } catch {
      continue;
    }
    // A link off the advertiser's own domain is somebody else's page.
    if (siteHost && hostnameOf(link) !== siteHost) continue;
    if (parsed.pathname.split("/").filter(Boolean).length === 0) continue; // the home page
    const key = `${parsed.hostname}${parsed.pathname.replace(/\/+$/, "")}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(link);
  }
  return out;
}

/**
 * Deterministically resolves an offering's real URL by matching its name against
 * the path slugs of real, already-crawled links — no model involved.
 *
 * TWO SCORES, NOT ONE, and the second is what makes this usable on a wide pool.
 * `coverage` (how much of the NAME the slug accounts for) decides eligibility;
 * `extra` (how many words the slug carries that the name does not) breaks the
 * tie, so the TIGHTEST page wins. Without that, a long slug containing every
 * word of the name scores exactly as well as the canonical short page, and which
 * one is returned comes down to link order. MEASURED by the reference on a live
 * site: coverage alone returned `/carpet-cleaning-seo-services-book-more-jobs`
 * for "SEO SERVICES" and `/top-shopify-development-companies` — a listicle of
 * competitors — for "SHOPIFY". With the tie-break the same two resolve to
 * `/seo-services` and `/shopify-development-india`.
 *
 * Returns null when nothing clears `minCoverage`, so the caller falls through
 * rather than accepting a weak match.
 */
export function matchProductUrlBySlug(
  productName: string,
  candidateLinks: readonly string[],
  minCoverage: number = PRODUCT_LINK_MIN_COVERAGE,
): string | null {
  const nameTokens = slugTokens(productName);
  if (nameTokens.size === 0) return null;

  let best: { url: string; coverage: number; extra: number; depth: number } | null = null;
  for (const link of candidateLinks) {
    let pathname: string;
    try {
      pathname = new URL(link).pathname;
    } catch {
      continue;
    }
    const linkTokens = slugTokens(pathname);
    if (linkTokens.size === 0) continue;
    const overlap = [...nameTokens].filter((t) => linkTokens.has(t)).length;
    const coverage = overlap / nameTokens.size;
    if (coverage < minCoverage) continue;
    const extra = linkTokens.size - overlap;
    const depth = pathname.split("/").filter(Boolean).length;
    const better =
      !best ||
      coverage > best.coverage + 1e-9 ||
      (Math.abs(coverage - best.coverage) < 1e-9 &&
        // Fewest surplus words first, then the shallower path, then link order —
        // deterministic, so two crawls of the same site cannot disagree.
        (extra < best.extra || (extra === best.extra && depth < best.depth)));
    if (better) best = { url: link, coverage, extra, depth };
  }

  return best ? best.url : null;
}

/**
 * Resolves the real URL for an extracted product or service, preferring
 * deterministic signals over the model's guess, in order:
 *
 *   1. If the page itself IS a single item's detail page, that page's own URL is
 *      the item's URL by definition — no guessing needed.
 *   2. Match the name against on-page links that look like PRODUCT pages (a
 *      collection page linking out to individual products). Small, high-precision.
 *   3. Match the name against every plausible offering link ACROSS THE WHOLE
 *      CRAWL, at a stricter coverage bar.
 *   4. The page the item was read from — a real, crawled URL.
 *
 * WHY TIER 3 EXISTS, MEASURED. Tiers 1 and 2 both key on `/products/` in the
 * path, which is a Shopify/e-commerce convention. A services site has no such
 * segment — its offerings live at top-level slugs like `/seo-services` — so on
 * the reference's live agency site BOTH tiers failed for all 50 offerings and
 * every one fell through to the model's guess: `/book-a-appointment` on 40 of
 * them, because that is the call-to-action link the model saw on the page. Fifty
 * ad groups pointing at one booking page is the landing-page-relevance problem
 * Google scores as BELOW_AVERAGE.
 *
 * WHY THE POOL IS THE WHOLE CRAWL AND NOT THE PAGE. Measured: the live home page
 * carried 26 on-domain links against 144 across the crawl, and pages like
 * `/wordpress-development` are linked from a section page rather than the nav.
 * Matching per page found 6 of 18 sampled offerings; site-wide found 29 of 50.
 *
 * WHY THE MODEL'S OWN `url` IS NOT A FALLBACK. It was not inventing URLs — it
 * was picking a real but wrong link off the page, identically for most items,
 * which is indistinguishable from a correct answer until somebody clicks it.
 * `pageUrl` is a real page that demonstrably describes the item, since the item
 * was read out of it.
 */
export function resolveProductUrl(
  product: { name: string; url?: string | null },
  pageUrl: string,
  pageLinks: readonly string[],
  siteLinks: readonly string[] = [],
): string {
  if (looksLikeProductUrl(pageUrl)) return pageUrl;

  const productMatch = matchProductUrlBySlug(
    product.name,
    pageLinks.filter(looksLikeProductUrl),
    PRODUCT_LINK_MIN_COVERAGE,
  );
  if (productMatch) return productMatch;

  const siteMatch = matchProductUrlBySlug(
    product.name,
    plausibleOfferingLinks(
      siteLinks.length > 0 ? siteLinks : pageLinks,
      hostnameOf(pageUrl),
    ),
    SITE_LINK_MIN_COVERAGE,
  );
  if (siteMatch) return siteMatch;

  return pageUrl;
}

// ── Branding ─────────────────────────────────────────────────────────────────

/**
 * The branding surface, described structurally against what the API MEASURABLY
 * returns rather than against a published type.
 *
 * Declared here rather than imported from an SDK because this project has no
 * Firecrawl SDK (see ./firecrawl.ts for why), and because every field being
 * optional is the honest description of a response where `tone` came back
 * undefined on a live store.
 */
export interface RawBranding {
  logo?: string | null;
  brandName?: string | null;
  images?: {
    logo?: string | null;
    favicon?: string | null;
    ogImage?: string | null;
  } | null;
  /** Declared by the API; UNDEFINED on the store probed. Read defensively. */
  tone?: { voice?: string | null } | null;
  personality?: {
    tone?: string | null;
    energy?: string | null;
    targetAudience?: string | null;
  } | null;
}

/** The metadata fields used as branding fallbacks. */
export interface RawMetadata {
  title?: string | null;
  ogSiteName?: string | null;
  ogImage?: string | null;
  favicon?: string | null;
}

/**
 * The store's display name.
 *
 * `brandName` first because it is the API's own considered answer and measured
 * cleanly; `ogSiteName` next because a merchant sets it deliberately; the page
 * `<title>` after that, and only then the hostname. The title is last-but-one on
 * purpose — it is usually a marketing sentence ("PixelFex – Premium Wall Art,
 * Canvas Prints"), so it is a name only when nothing better exists.
 */
export function resolveStoreName(
  branding: RawBranding | null | undefined,
  metadata: RawMetadata | null | undefined,
  storeUrl: string,
): string | null {
  return (
    cleanOptional(branding?.brandName) ??
    cleanOptional(metadata?.ogSiteName) ??
    cleanOptional(metadata?.title) ??
    hostnameOf(storeUrl)
  );
}

/** Whether a URL points at a host's root — no path, whatever the host. */
export function isRootPath(pageUrl: string | null | undefined): boolean {
  const clean = cleanOptional(pageUrl);
  if (!clean) return false;
  try {
    return new URL(clean).pathname.replace(/\/+$/, "") === "";
  } catch {
    return false;
  }
}

/**
 * Whether a crawled page IS the store's own front page.
 *
 * Compared on hostname (www stripped) and a root pathname, because Firecrawl
 * reports the page it actually landed on: a crawl of `https://pixelfex.com`
 * comes back with `metadata.url` of `https://www.pixelfex.com/`, so a string
 * compare would never match.
 */
export function isStoreHomepage(
  pageUrl: string | null | undefined,
  storeUrl: string,
): boolean {
  const pageHost = hostnameOf(pageUrl);
  const storeHost = hostnameOf(storeUrl);
  if (!pageHost || !storeHost || pageHost !== storeHost) return false;
  return isRootPath(pageUrl);
}

/**
 * Picks the page whose branding describes the STORE.
 *
 * ONLY THE HOME PAGE, and that is the whole point of the function. Firecrawl
 * computes `branding` per page, and on a real storefront the pages disagree in
 * ways that matter: measured live on the same crawl, the `/collections/religious`
 * page reported `personality.tone: "professional"` with `targetAudience:
 * "consumers interested in religious-themed products"` and an `ogImage` of that
 * collection's artwork, while the home page reported `"modern"`, "art
 * enthusiasts and home decorators", and the store's own OG image. A crawl returns
 * pages in non-deterministic order, so taking the first one that carries branding
 * would store a brand tone and a store image that describe a CATEGORY — and would
 * change from one crawl to the next.
 *
 * Returns null when the home page is not in the crawl set or carried no
 * branding. That is NOT SOURCED, and the caller stores nulls rather than
 * substituting a category page's answer for the store's.
 */
export function pickBrandingSource<T extends { url?: string | null; branding?: unknown }>(
  pages: readonly T[],
  storeUrl: string,
): T | null {
  const home = pages.find((p) => isStoreHomepage(p.url, storeUrl) && p.branding);
  if (home) return home;

  // ── The crawl followed a redirect ──────────────────────────────────────────
  //
  // MEASURED by the reference on a real stuck row: a crawl rooted at
  // `pixelfex-2.myshopify.com` returned every document on `www.pixelfex.com`,
  // because the myshopify domain 301s to the store's primary domain. The home
  // page WAS in the set and DID carry branding — the strict hostname comparison
  // above simply could not see it, so branding was stored as null.
  //
  // So the home page is also looked for at the crawl's OWN effective root. A
  // document at root path belongs to whatever domain Firecrawl resolved to, and
  // Firecrawl stays inside that domain, so it is the store's home page.
  //
  // AMBIGUITY IS REFUSED, NOT GUESSED. If root-path documents appear on more than
  // one host the crawl spans domains and there is no single "the store", so this
  // returns null and the caller stores nulls — the same NOT SOURCED answer as
  // before. That is what keeps the guarantee this function exists for: a
  // category page's branding is never substituted for the store's.
  const roots = pages.filter((p) => isRootPath(p.url) && p.branding);
  if (roots.length === 0) return null;

  const hosts = new Set(roots.map((p) => hostnameOf(p.url)));
  return hosts.size === 1 ? roots[0] : null;
}

/**
 * Brand tone from `personality.tone`, validated against the closed union.
 *
 * NOT from `branding.tone` despite the name: that object is `{ voice,
 * emojiUsage }` and carries no tone value at all. Anything outside the union
 * becomes null rather than being stored raw — see `normalizeBrandTone`.
 */
export function resolveBrandTone(
  branding: RawBranding | null | undefined,
): BrandTone | null {
  return normalizeBrandTone(branding?.personality?.tone);
}

/**
 * Store identity, with every field degrading to null.
 *
 * NULL MEANS NOT SOURCED, never "this store has none" — the same contract this
 * project's whole "derive from real data or return null" rule carries. A missing
 * logo must render as nothing rather than as a placeholder image.
 *
 * The logo chain is logo → favicon → OG image → null, because all three are real
 * images of the brand and a favicon beats nothing. The separate `faviconUrl` and
 * `ogImageUrl` fields still record what they actually are, so a caller that
 * specifically wants a favicon is not handed a logo.
 */
export function resolveBranding(
  branding: RawBranding | null | undefined,
  metadata: RawMetadata | null | undefined,
  storeUrl: string,
): StoreExtract {
  const faviconUrl =
    cleanOptional(branding?.images?.favicon) ?? cleanOptional(metadata?.favicon);
  const ogImageUrl =
    cleanOptional(branding?.images?.ogImage) ?? cleanOptional(metadata?.ogImage);

  // `images.logo` and the top-level `logo` are both populated and identical on
  // the store probed; neither is documented as authoritative, so both are tried.
  const ownLogo =
    cleanOptional(branding?.images?.logo) ?? cleanOptional(branding?.logo);

  return {
    storeName: resolveStoreName(branding, metadata, storeUrl),
    logoUrl: ownLogo ?? faviconUrl ?? ogImageUrl ?? null,
    faviconUrl: faviconUrl ?? null,
    ogImageUrl: ogImageUrl ?? null,
    brandTone: resolveBrandTone(branding),
    // The API's declared field, which came back undefined on the store probed.
    // Read anyway — a different site may populate it — but NEVER substituted
    // from `personality`, which answers a different question.
    brandVoice: cleanOptional(branding?.tone?.voice),
    targetAudience: cleanOptional(branding?.personality?.targetAudience),
  };
}

// ── Snapshot compaction ──────────────────────────────────────────────────────

/**
 * Reduces a crawl snapshot to what a consumer actually reads.
 *
 * The two markdown bounds are IMPORTED from ./page-urls.ts rather than
 * redeclared, so the number this compacts to and the number a future trust
 * reader slices with cannot drift.
 *
 * What is dropped, and why it is safe:
 *   • markdown past the first MAX_CRAWL_PAGES_FOR_TRUST pages — nothing reads it.
 *   • `pages[].links` entirely — written by ./firecrawl.ts and read only
 *     in-memory during extraction in that same file. No post-crawl consumer.
 *
 * What is kept for EVERY page: url, title, description. Every page URL is a
 * sitelink and landing-page candidate, so truncating the tail would silently
 * shrink that set.
 */
export function compactSnapshot(snapshot: CrawlSnapshot): CompactCrawlSnapshot {
  return {
    sourceUrl: snapshot.sourceUrl,
    urlType: snapshot.urlType,
    crawledAt: snapshot.crawledAt,
    pages: snapshot.pages.map((page, index) => ({
      url: page.url,
      title: page.title ?? null,
      description: page.description ?? null,
      ...(index < MAX_CRAWL_PAGES_FOR_TRUST && page.markdown
        ? { markdown: page.markdown.slice(0, MAX_CRAWL_MARKDOWN_CHARS) }
        : {}),
    })),
    extractedProducts: snapshot.extractedProducts.map((p) => ({
      name: p.name,
      url: p.url,
      price: p.price ?? null,
      description: p.description ?? null,
      imageUrl: p.imageUrl ?? null,
    })),
    discoveredUrls: (snapshot.discoveredUrls ?? []).map((d) => ({
      url: d.url,
      title: d.title ?? null,
      pageType: d.pageType,
    })),
  };
}

/** How many of a compacted snapshot's pages still carry markdown. */
export function markdownPagesKept(compact: CompactCrawlSnapshot): number {
  return compact.pages.filter((p) => cleanOptional(p.markdown) !== null).length;
}

/**
 * The discovered-link kinds the classifier can produce. Kept in sync with
 * `DiscoveredLinkType` by a test — the type erases, so a value list is the only
 * thing a runtime narrowing can check against.
 */
const DISCOVERED_LINK_TYPES: readonly DiscoveredLinkType[] = [
  "product",
  "collection",
  "navigation",
  "about",
  "contact",
  "faq",
  "blog",
  "other",
];

export function asDiscoveredLinkType(value: string): DiscoveredLinkType {
  return (DISCOVERED_LINK_TYPES as readonly string[]).includes(value)
    ? (value as DiscoveredLinkType)
    : "other";
}

/**
 * Widens a stored compact snapshot back into the full `CrawlSnapshot` shape.
 *
 * THE ONE READER every later consumer of stored crawl data should go through, so
 * "what does a stored snapshot look like" is answered once. Three real
 * differences to reconcile, not cosmetic ones:
 *
 *   • `pages[].markdown` is OPTIONAL on the compact form (only the first six
 *     pages keep it) and required-nullable on the wide one. Filled with null,
 *     which is what a markdown reader already skips on.
 *   • `pages[].links` does not exist on the compact form at all. Left ABSENT
 *     rather than faked as `[]`, so a reader sees "not stored" instead of "none
 *     found".
 *   • `discoveredUrls[].pageType` is a plain string in storage (it went through
 *     a Mixed path) and a closed union in the type. Narrowed here, with anything
 *     unrecognised becoming "other" — the same value the classifier uses for a
 *     path it cannot place, so an unknown kind degrades to the least-privileged
 *     bucket rather than being asserted into a category it may not belong to.
 */
export function toCrawlSnapshot(compact: CompactCrawlSnapshot): CrawlSnapshot {
  return {
    sourceUrl: compact.sourceUrl,
    urlType: compact.urlType,
    crawledAt: compact.crawledAt,
    pages: compact.pages.map((p) => ({
      url: p.url,
      title: p.title ?? null,
      description: p.description ?? null,
      markdown: p.markdown ?? null,
    })),
    extractedProducts: compact.extractedProducts.map((p) => ({
      name: p.name,
      url: p.url,
      price: p.price ?? null,
      description: p.description ?? null,
      imageUrl: p.imageUrl ?? null,
    })),
    discoveredUrls: compact.discoveredUrls.map((d) => ({
      url: d.url,
      title: d.title ?? null,
      pageType: asDiscoveredLinkType(d.pageType),
    })),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Product-extraction plumbing: bounded concurrency and tolerant JSON parsing.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * How many pages are extracted at once.
 *
 * MEASURED by the reference, 2026-08-25, against a live account and a real
 * 20-page storefront: Firecrawl returned 21 documents and each per-page
 * extraction took ~6 s, so a SEQUENTIAL loop spent ~126 s on extraction alone,
 * on top of the crawl's own measured 130 s. Total ~260 s against a 300 s
 * function ceiling — over the limit as soon as either half runs slower than
 * measured, and in dev simply a four-minute request with no output.
 *
 * Five at a time takes the same 21 pages to ~5 waves, i.e. ~30 s. It is low
 * enough to stay well inside the per-workspace Anthropic rate limit and to keep
 * the failure of one page independent of the others.
 */
export const PRODUCT_EXTRACTION_CONCURRENCY = 5;

/**
 * Runs `worker` over `items` with at most `limit` in flight, returning results
 * in INPUT ORDER.
 *
 * Order is the load-bearing part, not a nicety. The caller dedupes products by
 * lowercased name with first-seen-wins and resolves each product's URL against
 * the page it came from, so a merge in completion order would make the surviving
 * copy of a duplicate — and therefore its URL — depend on which network call
 * happened to return first. Writing into a pre-sized array by index keeps the
 * merged result identical to what a sequential loop produces.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const width = Math.max(1, Math.min(limit, items.length));

  async function run(): Promise<void> {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: width }, run));
  return results;
}

/**
 * Parses the model's product array out of a raw completion, salvaging a response
 * that was cut off mid-array.
 *
 * WHY THE SALVAGE EXISTS. The extraction call is capped at a token budget, and a
 * catalogue page can exceed it: measured live, the first page of a real store
 * came back at exactly the cap, i.e. truncated. A parser looking for
 * `/\[[\s\S]*\]/` finds no match on a truncated array, so it returned `[]` and
 * EVERY product on that page was dropped with no error anywhere. Raising the cap
 * makes that rarer; it cannot make it impossible, because no cap bounds a
 * catalogue.
 *
 * So a response with no closing bracket is trimmed back to its last COMPLETE
 * object and closed. That keeps the products the model did finish writing and
 * discards only the one it was mid-way through — never a guess at the rest.
 */
export function parseProductJson(raw: string): unknown[] {
  const start = raw.indexOf("[");
  if (start === -1) return [];

  const closed = raw.slice(start).match(/\[[\s\S]*\]/)?.[0];
  const candidates = closed ? [closed] : [];

  // Truncated: keep everything up to the last object that was actually finished.
  const lastObjectEnd = raw.lastIndexOf("}");
  if (lastObjectEnd > start) {
    candidates.push(`${raw.slice(start, lastObjectEnd + 1)}]`);
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Try the next shape.
    }
  }
  return [];
}

/**
 * Merges per-page extraction results into one deduped product list, resolving
 * each product's real URL.
 *
 * PURE, and separated from the transport for exactly that reason: this is where
 * dedupe order and URL resolution are decided, and both are properties worth a
 * test that does not need a network.
 */
export function mergeExtractedProducts(
  pages: ReadonlyArray<{ url: string; links?: string[] | null }>,
  perPage: ReadonlyArray<ReadonlyArray<{ name: string; url?: string | null } & Record<string, unknown>>>,
  cap: number,
): CrawlSnapshot["extractedProducts"] {
  // Every link the crawl saw, deduped. A section page links to offerings the home
  // page does not — measured: 26 on-domain links on a live home page against 144
  // across the crawl — so URL resolution is given the whole set, not one slice.
  const siteLinks = [...new Set(pages.flatMap((p) => p.links ?? []))];

  const products: CrawlSnapshot["extractedProducts"] = [];
  const seen = new Set<string>();

  for (const [index, extracted] of perPage.entries()) {
    const page = pages[index];
    if (!page) continue;
    for (const p of extracted) {
      if (typeof p?.name !== "string" || !p.name.trim()) continue;
      const key = p.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      products.push({
        name: p.name,
        url: resolveProductUrl(p, page.url, page.links ?? [], siteLinks),
        price: typeof p.price === "number" ? p.price : null,
        description: cleanOptional(p.description),
        imageUrl: cleanOptional(p.imageUrl),
      });
    }
  }

  return products.slice(0, cap);
}
