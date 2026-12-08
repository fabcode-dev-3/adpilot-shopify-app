import type { CrawlSnapshot } from "../crawl/types";

// ─────────────────────────────────────────────────────────────────────────────
// WHICH OF THE ADVERTISER'S OWN URLS MAY BE OFFERED AS A SITELINK. **PURE.**
//
// ── THE MECHANISM, NOT THE INSTRUCTION ──
//
// The model is handed a NUMBERED list of URLs this Workspace's crawl actually
// found, and answers with an index. It never sees a URL field it could type
// into, so it structurally cannot invent, rewrite or truncate a destination. A
// prompt rule saying "do not invent URLs" is an instruction; this is a
// mechanism, and the whole lesson of the reference project is that the
// instructed version is not enough on its own.
//
// When crawl data is thin the list is short — even just the landing page. That
// is what produces "fewer sitelinks instead of fake ones" downstream: there is
// simply nothing invalid to fall back to.
//
// ── A CAMPAIGN WITH A LANDING PAGE GETS ONLY THAT FUNNEL ──
//
// Every ad in the campaign opens the landing page, so a sitelink beside them has
// to keep the visitor inside that pitch. In the reference, offering the landing
// page merely FIRST was not enough: the store's other pages followed it into the
// list, and a campaign landing on a Shopify-services page shipped sitelinks to
// the agency's SEO and web-design pages — walking the click straight out of the
// pitch it had just paid for.
//
// ── ORDERING IS BY SLUG DEPTH, AND IT IS A RANKING, NOT A FILTER ──
//
// A section or service page has a short canonical path ("/seo-services"); an
// article has a sentence for a slug. A blog-slug regex was tried in the
// reference and abandoned — an ever-growing pattern list losing to an
// ever-growing blog. Depth is the signal that does not need maintaining, and a
// site whose every page has a long slug still gets its full list, just ordered
// differently.
// ─────────────────────────────────────────────────────────────────────────────

/** How many destinations the model is offered. Beyond this is tokens, not choice. */
export const MAX_SITELINK_CANDIDATES = 25;

/** Not a page at all — a feed, a sitemap, a file. A click here gets raw XML. */
export const NON_PAGE_URL = /\.(xml|json|rss|txt|pdf|zip|csv)(?:$|\?)|\/feed\/?$|\/wp-json\//i;

/**
 * Real pages that are never a marketing destination.
 *
 * Ordering by slug depth correctly promotes shallow canonical pages — and a
 * site's legal, utility and leftover pages are shallow too. Deliberately short
 * and high-confidence: every entry exists to serve a completed action, a legal
 * obligation or a logged-in session, so a click on "Shopify Development" must
 * never land on one.
 */
export const NON_MARKETING_PATH =
  /\/(privacy[-_]?policy|terms([-_](and[-_])?conditions?|[-_]of[-_](use|service))?|refund[-_]policy|cookie[-_]policy|disclaimer|thank[-_]?you|sample[-_]page|test|cart|checkout|my[-_]account|account|login|register|wp[-_]admin|wp[-_]login)\/?$/i;

const CANDIDATE_PAGE_TYPES = new Set([
  "product",
  "collection",
  "navigation",
  "about",
  "contact",
  "faq",
  "blog",
]);

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, "");
}

/**
 * A URL's page IDENTITY — host + path + query, trailing slash and case removed.
 *
 * Keyed on this rather than the raw string because a live crawl offered 167 URLs
 * that were only 147 distinct pages: twenty appeared under both their
 * trailing-slash and no-slash form. Offering both wastes candidate slots and
 * lets one page pass as two destinations.
 */
export function samePageKey(url: string | null | undefined): string {
  const raw = (url ?? "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    return `${normalizeHost(parsed.hostname)}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}`.toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

/** Same host, ignoring `www.` and case. Stricter than a registrable-domain rule. */
export function sameHost(a: string, b: string): boolean {
  try {
    return normalizeHost(new URL(a.trim()).hostname) === normalizeHost(new URL(b.trim()).hostname);
  } catch {
    return false;
  }
}

/**
 * Whether a candidate is on the advertiser's own site.
 *
 * SUBDOMAINS COUNT AS THE SAME SITE. A campaign landing on
 * `shopifyexpert.example.com` while the Workspace's store is `example.com` is
 * one advertiser, and Google accepts it. A different registrable domain is not.
 */
export function sameSite(url: string, baseUrl: string): boolean {
  try {
    const host = normalizeHost(new URL(url.trim()).hostname);
    const base = normalizeHost(new URL(baseUrl.trim()).hostname);
    if (host === base) return true;
    return host.endsWith(`.${base}`) || base.endsWith(`.${host}`);
  } catch {
    return false;
  }
}

/**
 * How many path segments or slug words a URL carries. Lower is shallower.
 * Unparseable sorts LAST rather than first.
 */
export function slugDepth(url: string): number {
  try {
    const path = new URL(url).pathname.replace(/^\/|\/$/g, "");
    return path ? path.split(/[-/]/).filter(Boolean).length : 0;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

export interface SitelinkCandidate {
  url: string;
  title: string | null;
}

export interface CandidateInput {
  /** The Workspace's store URL. Nothing off this site is ever offered. */
  baseUrl: string;
  snapshot?: CrawlSnapshot | null;
  /** The campaign's landing page, when one is configured. */
  landingPageUrl?: string | null;
  /** Its own title and outbound links, when the page could be read. */
  landingPage?: { url: string; title: string | null; links: readonly string[] } | null;
}

/**
 * The real, already-crawled URLs the model may choose from.
 *
 * Nothing here is fetched, assembled from a title, or guessed.
 */
export function buildSitelinkCandidates(input: CandidateInput): SitelinkCandidate[] {
  const seen = new Set<string>();
  const candidates: SitelinkCandidate[] = [];

  const add = (url: string | null | undefined, title: string | null) => {
    const trimmed = (url ?? "").trim();
    if (!trimmed) return;
    if (NON_PAGE_URL.test(trimmed) || NON_MARKETING_PATH.test(trimmed)) return;
    // Google requires a sitelink on the advertiser's own domain and rejects it
    // otherwise, so a foreign URL is never even OFFERED. A stored off-domain
    // sitelink would also make every later save of the asset set fail, which
    // presents to a merchant as "editing my copy doesn't work".
    if (!sameSite(trimmed, input.baseUrl)) return;
    const key = samePageKey(trimmed);
    if (!key || seen.has(key)) return;
    seen.add(key);
    candidates.push({ url: trimmed, title });
  };

  const landingUrl = input.landingPage?.url ?? (input.landingPageUrl ?? "").trim();
  if (landingUrl) {
    add(landingUrl, input.landingPage?.title ?? null);
    const links = [...(input.landingPage?.links ?? [])].sort(
      (a, b) => slugDepth(a) - slugDepth(b) || a.length - b.length,
    );
    for (const link of links) {
      // Same HOST as the landing page, not merely the same site: the site rule
      // treats a subdomain as the same advertiser, which is what lets the
      // landing page be accepted at all — and would let a link back to the main
      // store through here, defeating the restriction this branch exists for.
      if (sameHost(link, landingUrl)) add(link, null);
    }
    // ONLY that funnel. When the landing page has no linkable sections this
    // returns a single candidate and every sitelink points at it, which is the
    // correct answer for a one-page site rather than a reason to wander.
    return candidates.slice(0, MAX_SITELINK_CANDIDATES);
  }

  // No landing page configured: the store's own front door is always a real,
  // safe destination even with no crawl data at all.
  add(input.baseUrl, null);

  const discovered = [...(input.snapshot?.discoveredUrls ?? [])]
    .filter((link) => CANDIDATE_PAGE_TYPES.has(link.pageType))
    .sort((a, b) => slugDepth(a.url) - slugDepth(b.url) || a.url.length - b.url.length);
  for (const link of discovered) add(link.url, link.title);

  for (const page of input.snapshot?.pages ?? []) add(page.url, page.title);
  for (const product of input.snapshot?.extractedProducts ?? []) add(product.url, product.name);

  return candidates.slice(0, MAX_SITELINK_CANDIDATES);
}
