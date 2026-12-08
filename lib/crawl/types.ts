// ─────────────────────────────────────────────────────────────────────────────
// The crawl's data shapes. TYPES ONLY — no imports with a runtime cost, so this
// module is safe to import from a "use client" component and from a test.
//
// Ported from `google-adsPilot/lib/crawl/types.ts`. Two things that file carries
// are deliberately absent here:
//
//   · `CRAWLABLE_STATUSES` / `isCrawlableStatus` — those gate the reference's
//     PER-PIPELINE crawl, which this project does not have. Store knowledge is
//     read once per Workspace and reused, which is the whole point of the
//     StoreProfile/StoreCrawl split; a per-pipeline crawl would be a second
//     answer to "what does this business sell".
//
//   · `CrawlSnapshot.branding` is typed as the resolved `StoreExtract` here as
//     well, and for the same reason: Firecrawl's raw `branding` object is ~4 KB
//     of colours, fonts, spacing and component styles per page, none of which
//     anything reads.
// ─────────────────────────────────────────────────────────────────────────────

import type { StoreExtract } from "../store/crawl-state";

export interface ExtractedProduct {
  name: string;
  url: string;
  price: number | null;
  description: string | null;
  imageUrl: string | null;
}

export interface CrawledPageSnapshot {
  url: string;
  title: string | null;
  description: string | null;
  markdown: string | null;
  /**
   * Raw on-page links Firecrawl found while scraping this page (only populated
   * when the "links" format is requested). Optional/nullable so snapshots stored
   * before this field existed still satisfy the type without a migration.
   */
  links?: string[] | null;
}

/**
 * Best-effort classification of a discovered URL, derived from its PATH — not
 * from a model — so a later feature (sitelinks, landing-page choice) can pick a
 * real, relevant URL instead of inventing a path.
 */
export type DiscoveredLinkType =
  | "product"
  | "collection"
  | "navigation"
  | "about"
  | "contact"
  | "faq"
  | "blog"
  | "other";

/**
 * A URL discovered via Firecrawl's site-wide map endpoint, distinct from `pages`
 * (which only covers pages Firecrawl actually scraped content for).
 */
export interface DiscoveredLink {
  url: string;
  title: string | null;
  pageType: DiscoveredLinkType;
}

export interface CrawlSnapshot {
  sourceUrl: string;
  urlType: "site" | "product";
  crawledAt: string;
  pages: CrawledPageSnapshot[];
  extractedProducts: ExtractedProduct[];
  /** Site-wide URLs discovered via Firecrawl's map endpoint. */
  discoveredUrls?: DiscoveredLink[];
  /**
   * Store identity read off Firecrawl's `branding` format — logo, favicon, OG
   * image, brand tone, target audience.
   *
   * ADDITIVE AND OPTIONAL. `undefined` means NOT SOURCED, and the format is only
   * requested by the store crawl, so a caller that did not ask for it gets
   * `undefined` rather than a null that would read as "this store has none".
   */
  branding?: StoreExtract | null;
}

/**
 * The persisted form of a crawl snapshot — what a StoreCrawl row holds.
 *
 * Deliberately NOT the full `CrawlSnapshot`. Storing every historical crawl's
 * complete page markdown grows without bound against MongoDB's 16 MB
 * per-document ceiling, so this keeps exactly what the readers consume and drops
 * the rest — see `compactSnapshot` in ./extract.ts for which reader justifies
 * each retained field, and why `pages[].links` is dropped entirely.
 */
export interface CompactCrawlSnapshot {
  sourceUrl: string;
  urlType: "site" | "product";
  crawledAt: string;
  pages: Array<{
    url: string;
    title: string | null;
    description: string | null;
    /** Present only on the first MAX_CRAWL_PAGES_FOR_TRUST pages. */
    markdown?: string | null;
  }>;
  extractedProducts: Array<{
    name: string;
    url: string;
    price: number | null;
    description: string | null;
    imageUrl: string | null;
  }>;
  discoveredUrls: Array<{
    url: string;
    title: string | null;
    pageType: string;
  }>;
}
