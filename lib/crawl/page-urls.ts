// ─────────────────────────────────────────────────────────────────────────────
// What counts as a page, what counts as a marketing destination, and how much
// of a page's markdown is worth storing. PURE — regexes and numbers.
//
// WHY THESE FOUR THINGS SHARE A FILE, AND WHY IT IS NOT `lib/copy/`
//
// In the reference the two URL patterns live in `lib/copy/validate-url.ts` and
// the two markdown bounds in `lib/copy/trust-sources.ts`, because the copy layer
// is their other consumer: the sitelink candidate builder must agree with the
// crawl about "is this a page", and the trust-source reader must agree with
// snapshot compaction about how much markdown is kept — otherwise compaction
// silently truncates evidence the reader expected.
//
// THIS PROJECT HAS NO COPY LAYER YET (`lib/copy/` holds only `rsa.ts`), and a
// constant defined in a module for a consumer that does not exist is how a
// project acquires settings nobody can explain. So they live beside their only
// current consumer, and the rule is written down instead of implied:
//
//   WHEN THE COPY / SITELINK LAYER ARRIVES IT MUST IMPORT FROM HERE.
//   A second copy of either regex, or of either bound, is the "one
//   implementation per rule" violation CLAUDE.md names — and the specific
//   failure is worse than a duplicated constant: a sitelink builder with its own
//   idea of a non-marketing path will happily send a click to a thank-you page,
//   and a trust reader expecting more markdown than compaction kept will read
//   evidence that was never stored.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Files that are never a page a visitor should be sent to — a sitemap renders
 * raw XML. Shared by URL resolution now and by sitelink candidacy later, so the
 * two cannot disagree about what counts as a page.
 */
export const NON_PAGE_URL = /\.(xml|json|rss|txt|pdf|zip|csv)(?:$|\?)|\/feed\/?$|\/wp-json\//i;

/**
 * Real pages that are never a marketing destination.
 *
 * Ordering candidates by slug depth correctly promotes shallow canonical pages —
 * and a site's legal, utility and leftover pages are shallow too. The reference's
 * live crawl put `/test`, `/thank-you`, `/privacy-policy`, `/terms-conditions`
 * and `/sample-page` inside the top 25 alongside the real service pages.
 *
 * Deliberately short and high-confidence. It is NOT a general "is this page
 * useful" judgement — every entry is a page type that exists to serve a
 * completed action, a legal requirement, or nothing at all.
 */
export const NON_MARKETING_PATH =
  /\/(privacy[-_]?policy|terms([-_](and[-_])?conditions?|[-_]of[-_](use|service))?|refund[-_]policy|cookie[-_]policy|disclaimer|thank[-_]?you|sample[-_]page|test|cart|checkout|my[-_]account|account|login|register|wp[-_]admin|wp[-_]login)\/?$/i;

/**
 * How many crawled pages keep their markdown in the stored snapshot.
 *
 * SIX, the reference's `MAX_CRAWL_PAGES_FOR_TRUST`. Its consumer scans exactly
 * this many pages for policy and trust text, so keeping more would store bytes
 * nothing reads and keeping fewer would truncate evidence a reader expects.
 */
export const MAX_CRAWL_PAGES_FOR_TRUST = 6;

/**
 * Per-page markdown budget.
 *
 * Policy and trust blocks live in a page's header, footer or a dedicated
 * section, so a bounded slice is enough; storing a whole site's markdown would
 * spend a lot of a 16 MB document ceiling to hold the same handful of sentences.
 */
export const MAX_CRAWL_MARKDOWN_CHARS = 12_000;
