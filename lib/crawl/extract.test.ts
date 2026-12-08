import { test } from "node:test";
import assert from "node:assert/strict";

import {
  asDiscoveredLinkType,
  classifyDiscoveredUrl,
  compactSnapshot,
  hostnameOf,
  isRootPath,
  isStoreHomepage,
  looksLikeProductUrl,
  mapWithConcurrency,
  markdownPagesKept,
  matchProductUrlBySlug,
  mergeExtractedProducts,
  parseProductJson,
  pickBrandingSource,
  plausibleOfferingLinks,
  resolveBranding,
  resolveBrandTone,
  resolveProductUrl,
  resolveStoreName,
  slugTokens,
  toCrawlSnapshot,
  PRODUCT_LINK_MIN_COVERAGE,
  SITE_LINK_MIN_COVERAGE,
  type RawBranding,
  type RawMetadata,
} from "./extract";
import {
  MAX_CRAWL_MARKDOWN_CHARS,
  MAX_CRAWL_PAGES_FOR_TRUST,
} from "./page-urls";
import type { CrawlSnapshot } from "./types";

// ─────────────────────────────────────────────────────────────────────────────
// THE PART OF THE CRAWL WHERE A WRONG ANSWER IS INVISIBLE.
//
// A failed crawl is loud. A crawl that succeeds and resolves fifty product URLs
// to one booking page, or stores a category page's brand tone as the business's,
// looks exactly like a correct one until somebody clicks a link or reads a
// generated ad. Every test here is one of those silent failures, and most of
// them are ones the reference actually shipped and then measured.
// ─────────────────────────────────────────────────────────────────────────────

// ── URL classification ───────────────────────────────────────────────────────

test("a discovered URL is classified from its PATH, with no model involved", () => {
  assert.equal(classifyDiscoveredUrl("https://s.com/products/teak-table"), "product");
  assert.equal(classifyDiscoveredUrl("https://s.com/product/teak-table"), "product");
  assert.equal(classifyDiscoveredUrl("https://s.com/collections/dining"), "collection");
  assert.equal(classifyDiscoveredUrl("https://s.com/category/dining"), "collection");
  assert.equal(classifyDiscoveredUrl("https://s.com/blog/how-to-oil-teak"), "blog");
  assert.equal(classifyDiscoveredUrl("https://s.com/faq"), "faq");
  assert.equal(classifyDiscoveredUrl("https://s.com/contact-us"), "contact");
  assert.equal(classifyDiscoveredUrl("https://s.com/about"), "about");
  // Order matters: a specific pattern is checked before the generic fallback.
  assert.equal(classifyDiscoveredUrl("https://s.com/services"), "navigation");
  assert.equal(classifyDiscoveredUrl("https://s.com/"), "navigation");
  assert.equal(classifyDiscoveredUrl("https://s.com/a/b/c"), "other");
  assert.equal(classifyDiscoveredUrl("not a url"), "other", "a malformed URL never throws");
});

test("an unrecognised stored page type degrades to the LEAST-PRIVILEGED bucket", () => {
  // `pageType` goes through a Mixed path, so storage can hand back any string.
  // "other" is the same value the classifier uses for a path it cannot place, so
  // an unknown kind is never asserted into a category it may not belong to.
  assert.equal(asDiscoveredLinkType("product"), "product");
  assert.equal(asDiscoveredLinkType("landing_page"), "other");
  assert.equal(asDiscoveredLinkType(""), "other");
});

test("looksLikeProductUrl keys on the /product(s)/ segment only", () => {
  assert.equal(looksLikeProductUrl("https://s.com/products/x"), true);
  assert.equal(looksLikeProductUrl("https://s.com/PRODUCT/x"), true);
  // A services site has no such segment — which is exactly why the site-wide
  // matching tier below has to exist.
  assert.equal(looksLikeProductUrl("https://s.com/seo-services"), false);
});

// ── the slug matcher ─────────────────────────────────────────────────────────

test("slugTokens drops tokens too short to carry meaning", () => {
  assert.deepEqual([...slugTokens("Teak Dining Table — 6 Seater")], [
    "teak",
    "dining",
    "table",
    "seater",
  ]);
  assert.deepEqual([...slugTokens("/a/of/x")], []);
});

test("THE TIGHTEST PAGE WINS, not the first one that contains every word", () => {
  // MEASURED by the reference: coverage alone returned
  // `/carpet-cleaning-seo-services-book-more-jobs` for "SEO SERVICES", and
  // `/top-shopify-development-companies` — a listicle of competitors — for
  // "SHOPIFY". Without the surplus-word tie-break the canonical short page and a
  // long one score identically, and which is returned comes down to link order.
  const links = [
    "https://s.com/carpet-cleaning-seo-services-book-more-jobs",
    "https://s.com/seo-services",
  ];
  assert.equal(
    matchProductUrlBySlug("SEO SERVICES", links, SITE_LINK_MIN_COVERAGE),
    "https://s.com/seo-services",
  );
  // …and it does not depend on the order the links arrive in.
  assert.equal(
    matchProductUrlBySlug("SEO SERVICES", [...links].reverse(), SITE_LINK_MIN_COVERAGE),
    "https://s.com/seo-services",
  );
});

test("a shallower path breaks a tie on equal surplus, deterministically", () => {
  const links = ["https://s.com/shop/dining/teak-table", "https://s.com/teak-table"];
  assert.equal(
    matchProductUrlBySlug("teak table", links, SITE_LINK_MIN_COVERAGE),
    "https://s.com/teak-table",
  );
});

test("nothing clearing the bar returns NULL rather than a weak match", () => {
  assert.equal(
    matchProductUrlBySlug("teak dining table", ["https://s.com/about-us"], SITE_LINK_MIN_COVERAGE),
    null,
  );
  assert.equal(matchProductUrlBySlug("", ["https://s.com/x"]), null);
  assert.equal(matchProductUrlBySlug("teak", ["not a url"]), null);
});

test("the product-link bar is LOWER than the site-wide bar, and that is the design", () => {
  // Half the name is enough against a pool where every member is already a
  // product page; against every link on the site the name must be fully
  // accounted for, because that pool is an order of magnitude wider and full of
  // blog posts.
  assert.ok(PRODUCT_LINK_MIN_COVERAGE < SITE_LINK_MIN_COVERAGE);
  const halfCovered = ["https://s.com/products/teak-table"];
  assert.equal(
    matchProductUrlBySlug("teak table oiled finish", halfCovered, PRODUCT_LINK_MIN_COVERAGE),
    "https://s.com/products/teak-table",
  );
  assert.equal(
    matchProductUrlBySlug("teak table oiled finish", halfCovered, SITE_LINK_MIN_COVERAGE),
    null,
  );
});

// ── the plausible-offering filter ────────────────────────────────────────────

test("a non-page, a non-marketing page, the home page and another host are all excluded", () => {
  const links = [
    "https://s.com/sitemap.xml",
    "https://s.com/feed/",
    "https://s.com/privacy-policy",
    "https://s.com/thank-you",
    "https://s.com/cart",
    "https://s.com/",
    "https://other.com/teak-table",
    "https://s.com/teak-table",
    // The same page twice, differing only by a trailing slash.
    "https://s.com/teak-table/",
  ];
  assert.deepEqual(plausibleOfferingLinks(links, "s.com"), ["https://s.com/teak-table"]);
});

test("with no site host given, a cross-domain link is kept — the filter states its scope", () => {
  const kept = plausibleOfferingLinks(["https://other.com/teak-table"], null);
  assert.deepEqual(kept, ["https://other.com/teak-table"]);
});

// ── URL resolution, tier by tier ─────────────────────────────────────────────

test("tier 1: an item read off its OWN detail page needs no guessing", () => {
  const url = resolveProductUrl(
    { name: "Teak Table", url: "https://s.com/book-a-appointment" },
    "https://s.com/products/teak-table",
    [],
  );
  assert.equal(url, "https://s.com/products/teak-table");
});

test("tier 2: a collection page's own product links, at the lower bar", () => {
  const url = resolveProductUrl(
    { name: "Teak Dining Table" },
    "https://s.com/collections/dining",
    ["https://s.com/products/teak-dining-table", "https://s.com/products/oak-stool"],
  );
  assert.equal(url, "https://s.com/products/teak-dining-table");
});

test("tier 3 is why a SERVICES site works at all", () => {
  // MEASURED: on the reference's live agency site, tiers 1 and 2 both key on
  // `/products/` and therefore failed for all 50 offerings — every one fell
  // through to the model's guess, which was `/book-a-appointment` on 40 of them.
  // Fifty ad groups pointing at one booking page is the landing-page-relevance
  // problem Google scores as BELOW_AVERAGE.
  const pageLinks = ["https://s.com/book-a-appointment"];
  const siteLinks = [
    "https://s.com/book-a-appointment",
    "https://s.com/seo-services",
    "https://s.com/wordpress-development",
    "https://s.com/blog/why-seo-matters",
  ];
  assert.equal(
    resolveProductUrl({ name: "SEO Services" }, "https://s.com/", pageLinks, siteLinks),
    "https://s.com/seo-services",
  );
  assert.equal(
    resolveProductUrl(
      { name: "WordPress Development" },
      "https://s.com/",
      pageLinks,
      siteLinks,
    ),
    "https://s.com/wordpress-development",
  );
});

test("tier 4: the PAGE the item was read from — never the model's own guess", () => {
  // The model was not inventing URLs; it was picking a real but WRONG link off
  // the page, identically for most items, which is indistinguishable from a
  // correct answer until somebody clicks it.
  const url = resolveProductUrl(
    { name: "Bespoke Consulting", url: "https://s.com/book-a-appointment" },
    "https://s.com/services",
    ["https://s.com/book-a-appointment"],
    ["https://s.com/book-a-appointment"],
  );
  assert.equal(url, "https://s.com/services");
  assert.notEqual(url, "https://s.com/book-a-appointment");
});

test("resolution never returns a BLOG POST for an offering", () => {
  const siteLinks = [
    "https://s.com/blog/the-best-teak-dining-table-guide",
    "https://s.com/teak-dining-table",
  ];
  assert.equal(
    resolveProductUrl({ name: "Teak Dining Table" }, "https://s.com/", [], siteLinks),
    "https://s.com/teak-dining-table",
  );
});

// ── the merge ────────────────────────────────────────────────────────────────

test("the merge is FIRST-SEEN-WINS in PAGE ORDER, and caps the result", () => {
  // Order is load-bearing, not a nicety: dedupe is by lowercased name and each
  // item's URL resolves against its OWN page, so a merge in completion order
  // would make the surviving copy of a duplicate — and therefore its URL —
  // depend on which network call returned first.
  const pages = [
    { url: "https://s.com/collections/dining", links: ["https://s.com/products/teak-table"] },
    { url: "https://s.com/collections/sale", links: ["https://s.com/products/sale-teak"] },
  ];
  const perPage = [
    [{ name: "Teak Table", price: 999, description: " nice ", imageUrl: "" }],
    [{ name: "TEAK TABLE", price: 499 }, { name: "Oak Stool" }],
  ];

  const merged = mergeExtractedProducts(pages, perPage, 50);
  assert.equal(merged.length, 2, "the duplicate name is dropped");
  assert.equal(merged[0].name, "Teak Table");
  assert.equal(merged[0].price, 999, "the FIRST page's copy survives");
  assert.equal(merged[0].url, "https://s.com/products/teak-table");
  assert.equal(merged[0].description, "nice");
  assert.equal(merged[0].imageUrl, null, "an empty string is NOT SOURCED");
  assert.equal(merged[1].name, "Oak Stool");
  assert.equal(merged[1].price, null, "a missing price is null, never 0");
});

test("the merge sees EVERY link the crawl found, not one page's slice", () => {
  // MEASURED: a live home page carried 26 on-domain links against 144 across the
  // crawl, and pages like `/wordpress-development` are linked from a section
  // page rather than the nav. Matching per page found 6 of 18 sampled offerings;
  // site-wide found 29 of 50.
  const pages = [
    { url: "https://s.com/", links: ["https://s.com/book-now"] },
    { url: "https://s.com/what-we-do", links: ["https://s.com/seo-services"] },
  ];
  const merged = mergeExtractedProducts(pages, [[{ name: "SEO Services" }], []], 50);
  assert.equal(merged[0].url, "https://s.com/seo-services");
});

test("the merge drops nameless items and honours the cap", () => {
  const pages = [{ url: "https://s.com/", links: [] }];
  const items = [
    { name: "  " },
    { name: "A" },
    { name: "B" },
    { name: "C" },
  ] as Array<{ name: string }>;
  const merged = mergeExtractedProducts(pages, [items], 2);
  assert.deepEqual(
    merged.map((p) => p.name),
    ["A", "B"],
  );
});

// ── branding ─────────────────────────────────────────────────────────────────

const HOME_BRANDING: RawBranding = {
  brandName: "PixelFex",
  images: { logo: "https://s.com/logo.svg", favicon: "https://s.com/fav.ico", ogImage: "https://s.com/og.png" },
  personality: { tone: "modern", targetAudience: "art enthusiasts and home decorators" },
};

test("branding comes from THE HOME PAGE AND NOTHING ELSE", () => {
  // MEASURED live on one crawl: the `/collections/religious` page reported
  // tone "professional" with an audience of "consumers interested in
  // religious-themed products" and that collection's own OG image, while the
  // home page reported "modern", "art enthusiasts and home decorators", and the
  // store's own image. A crawl returns pages in NON-DETERMINISTIC order, so
  // taking the first page that carries branding would store a description of a
  // CATEGORY and would change from one crawl to the next.
  const pages = [
    { url: "https://s.com/collections/religious", branding: { brandName: "Religious" } },
    { url: "https://www.s.com/", branding: HOME_BRANDING },
  ];
  const source = pickBrandingSource(pages, "https://s.com");
  assert.equal(source?.url, "https://www.s.com/");
});

test("a crawl that FOLLOWED A REDIRECT still finds its home page", () => {
  // MEASURED on a real stuck row: a crawl rooted at `pixelfex-2.myshopify.com`
  // returned every document on `www.pixelfex.com`, because the myshopify domain
  // 301s to the primary one. The home page WAS in the set and DID carry
  // branding; a strict hostname comparison simply could not see it.
  const pages = [
    { url: "https://www.pixelfex.com/collections/art", branding: { brandName: "Art" } },
    { url: "https://www.pixelfex.com/", branding: HOME_BRANDING },
  ];
  const source = pickBrandingSource(pages, "https://pixelfex-2.myshopify.com");
  assert.equal(source?.url, "https://www.pixelfex.com/");
});

test("AMBIGUITY IS REFUSED, NOT GUESSED — root pages on two hosts yield null", () => {
  // The crawl spans domains, so there is no single "the business". Returning
  // either would substitute one site's identity for another's.
  const pages = [
    { url: "https://a.com/", branding: HOME_BRANDING },
    { url: "https://b.com/", branding: { brandName: "B" } },
  ];
  assert.equal(pickBrandingSource(pages, "https://c.com"), null);
});

test("no home page and no root page means NOT SOURCED, never a category page", () => {
  const pages = [
    { url: "https://s.com/collections/religious", branding: { brandName: "Religious" } },
  ];
  assert.equal(pickBrandingSource(pages, "https://s.com"), null);
});

test("a home page with NO branding is not a branding source", () => {
  const pages = [{ url: "https://s.com/", branding: null }];
  assert.equal(pickBrandingSource(pages, "https://s.com"), null);
});

test("the store name ladder prefers the API's answer, then a deliberate field", () => {
  const metadata: RawMetadata = {
    ogSiteName: "PixelFex Store",
    title: "PixelFex – Premium Wall Art, Canvas Prints",
  };
  assert.equal(resolveStoreName(HOME_BRANDING, metadata, "https://s.com"), "PixelFex");
  assert.equal(resolveStoreName(null, metadata, "https://s.com"), "PixelFex Store");
  // The page title is last-but-one on purpose: it is usually a marketing
  // sentence, so it is a name only when nothing better exists.
  assert.equal(
    resolveStoreName(null, { title: metadata.title }, "https://s.com"),
    "PixelFex – Premium Wall Art, Canvas Prints",
  );
  assert.equal(resolveStoreName(null, null, "https://www.s.com"), "s.com");
  assert.equal(resolveStoreName(null, null, "not a url"), null);
});

test("the logo chain is logo → favicon → OG image → null, and each field stays honest", () => {
  const full = resolveBranding(HOME_BRANDING, null, "https://s.com");
  assert.equal(full.logoUrl, "https://s.com/logo.svg");
  assert.equal(full.faviconUrl, "https://s.com/fav.ico");
  assert.equal(full.ogImageUrl, "https://s.com/og.png");

  // A favicon beats nothing for a LOGO slot — but `faviconUrl` still records
  // what it actually is, so a caller that specifically wants a favicon is not
  // handed a logo.
  const noLogo = resolveBranding(
    { images: { favicon: "https://s.com/fav.ico" } },
    null,
    "https://s.com",
  );
  assert.equal(noLogo.logoUrl, "https://s.com/fav.ico");
  assert.equal(noLogo.faviconUrl, "https://s.com/fav.ico");
  assert.equal(noLogo.ogImageUrl, null);

  const nothing = resolveBranding(null, null, "https://s.com");
  assert.equal(nothing.logoUrl, null, "NOT SOURCED — never a placeholder image");
});

test("the top-level `logo` is tried as well as `images.logo`", () => {
  // Both are populated and identical on the store probed, and neither is
  // documented as authoritative.
  const resolved = resolveBranding({ logo: "https://s.com/top.svg" }, null, "https://s.com");
  assert.equal(resolved.logoUrl, "https://s.com/top.svg");
});

test("brandVoice is read from its DECLARED field and never substituted", () => {
  // `branding.tone` came back undefined on the store probed, and `personality`
  // answers a different question. Substituting one for the other would report a
  // brand voice nothing measured.
  const resolved = resolveBranding(HOME_BRANDING, null, "https://s.com");
  assert.equal(resolved.brandVoice, null);
  assert.equal(resolved.targetAudience, "art enthusiasts and home decorators");

  const withVoice = resolveBranding(
    { tone: { voice: "warm and direct" } },
    null,
    "https://s.com",
  );
  assert.equal(withVoice.brandVoice, "warm and direct");
});

test("brand tone comes from `personality.tone`, validated against the closed union", () => {
  assert.equal(resolveBrandTone(HOME_BRANDING), "modern");
  assert.equal(resolveBrandTone({ personality: { tone: "quirky" } }), null);
  // NOT from `branding.tone` despite the name — that object carries no tone.
  assert.equal(resolveBrandTone({ tone: { voice: "playful" } }), null);
  assert.equal(resolveBrandTone(null), null);
});

test("metadata fills in what branding did not source", () => {
  const resolved = resolveBranding(
    { brandName: "PixelFex" },
    { favicon: "https://s.com/fav.ico", ogImage: "https://s.com/og.png" },
    "https://s.com",
  );
  assert.equal(resolved.faviconUrl, "https://s.com/fav.ico");
  assert.equal(resolved.ogImageUrl, "https://s.com/og.png");
  assert.equal(resolved.logoUrl, "https://s.com/fav.ico");
});

// ── hostname / root-path helpers ─────────────────────────────────────────────

test("hostnameOf strips www and never throws", () => {
  assert.equal(hostnameOf("https://www.s.com/x"), "s.com");
  assert.equal(hostnameOf("https://s.com"), "s.com");
  assert.equal(hostnameOf("not a url"), null);
  assert.equal(hostnameOf(null), null);
  assert.equal(hostnameOf("  "), null);
});

test("isRootPath / isStoreHomepage compare on host and a root path", () => {
  assert.equal(isRootPath("https://s.com"), true);
  assert.equal(isRootPath("https://s.com/"), true);
  assert.equal(isRootPath("https://s.com//"), true);
  assert.equal(isRootPath("https://s.com/about"), false);
  assert.equal(isRootPath(null), false);

  // A crawl of `https://s.com` comes back reporting `https://www.s.com/`, so a
  // string compare would never match.
  assert.equal(isStoreHomepage("https://www.s.com/", "https://s.com"), true);
  assert.equal(isStoreHomepage("https://www.s.com/about", "https://s.com"), false);
  assert.equal(isStoreHomepage("https://other.com/", "https://s.com"), false);
  assert.equal(isStoreHomepage(null, "https://s.com"), false);
});

// ── compaction ───────────────────────────────────────────────────────────────

function snapshotOf(pageCount: number): CrawlSnapshot {
  return {
    sourceUrl: "https://s.com",
    urlType: "site",
    crawledAt: "2026-09-09T00:00:00.000Z",
    pages: Array.from({ length: pageCount }, (_, i) => ({
      url: `https://s.com/p${i}`,
      title: `Page ${i}`,
      description: `Description ${i}`,
      markdown: "x".repeat(MAX_CRAWL_MARKDOWN_CHARS + 500),
      links: [`https://s.com/p${i}/a`],
    })),
    extractedProducts: [
      { name: "Teak Table", url: "https://s.com/products/teak", price: 999, description: null, imageUrl: null },
    ],
    discoveredUrls: [{ url: "https://s.com/about", title: null, pageType: "about" }],
    branding: null,
  };
}

test("compaction keeps EVERY page's url/title/description, and only the first pages' markdown", () => {
  // Every page URL is a landing-page and sitelink candidate, so truncating the
  // tail would silently shrink that set. The markdown bound is the only thing
  // that grows without limit, and only the first pages are ever read.
  const compact = compactSnapshot(snapshotOf(20));
  assert.equal(compact.pages.length, 20);
  assert.equal(markdownPagesKept(compact), MAX_CRAWL_PAGES_FOR_TRUST);
  assert.equal(compact.pages[0].markdown?.length, MAX_CRAWL_MARKDOWN_CHARS);
  assert.equal(compact.pages[MAX_CRAWL_PAGES_FOR_TRUST].markdown, undefined);
  for (const page of compact.pages) {
    assert.ok(page.url && page.title !== null && page.description !== null);
  }
});

test("compaction DROPS pages[].links entirely — nothing reads them after the crawl", () => {
  const compact = compactSnapshot(snapshotOf(2));
  assert.equal("links" in compact.pages[0], false);
});

test("compaction and widening round-trip everything a consumer reads", () => {
  const compact = compactSnapshot(snapshotOf(8));
  const wide = toCrawlSnapshot(compact);

  assert.equal(wide.sourceUrl, "https://s.com");
  assert.equal(wide.pages.length, 8);
  // A page past the markdown budget widens to `null`, which a markdown reader
  // already skips on — never to `""`, which would read as an empty page.
  assert.equal(wide.pages[7].markdown, null);
  // `links` is left ABSENT rather than faked as `[]`, so a reader sees "not
  // stored" instead of "none found".
  assert.equal(wide.pages[0].links, undefined);
  assert.equal(wide.discoveredUrls?.[0].pageType, "about");
  assert.equal(wide.extractedProducts[0].name, "Teak Table");
});

test("widening narrows an unrecognised stored pageType to \"other\"", () => {
  const wide = toCrawlSnapshot({
    sourceUrl: "https://s.com",
    urlType: "site",
    crawledAt: "2026-09-09T00:00:00.000Z",
    pages: [],
    extractedProducts: [],
    discoveredUrls: [{ url: "https://s.com/x", title: null, pageType: "landing_page" }],
  });
  assert.equal(wide.discoveredUrls?.[0].pageType, "other");
});

// ── bounded concurrency ──────────────────────────────────────────────────────

test("mapWithConcurrency returns results in INPUT order, whatever the completion order", () => {
  // Order is the load-bearing part — see the merge test above for why.
  const items = [30, 5, 20, 1, 10];
  return mapWithConcurrency(items, 2, async (ms, i) => {
    await new Promise((r) => setTimeout(r, ms));
    return `${i}:${ms}`;
  }).then((results) => {
    assert.deepEqual(results, ["0:30", "1:5", "2:20", "3:1", "4:10"]);
  });
});

test("mapWithConcurrency respects the limit and handles degenerate inputs", async () => {
  let inFlight = 0;
  let peak = 0;
  await mapWithConcurrency(Array.from({ length: 12 }, (_, i) => i), 5, async () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 2));
    inFlight -= 1;
    return null;
  });
  assert.ok(peak <= 5, `peak concurrency was ${peak}`);

  assert.deepEqual(await mapWithConcurrency([], 5, async () => 1), []);
  assert.deepEqual(await mapWithConcurrency([1], 0, async (n) => n * 2), [2]);
});

// ── tolerant JSON ────────────────────────────────────────────────────────────

test("a TRUNCATED product array is salvaged back to its last COMPLETE object", () => {
  // MEASURED: a live catalogue page came back at exactly the token cap, i.e.
  // truncated. A strict `/\[[\s\S]*\]/` finds no match on an unclosed array, so
  // the parser returned [] and EVERY product on that page was dropped with no
  // error anywhere.
  const truncated = '[{"name":"A","price":1},{"name":"B","price":2},{"name":"C","pri';
  const parsed = parseProductJson(truncated);
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[1], { name: "B", price: 2 });
});

test("the salvage never GUESSES at the object it was mid-way through", () => {
  const truncated = '[{"name":"A"},{"name":"Partial';
  assert.deepEqual(parseProductJson(truncated), [{ name: "A" }]);
});

test("a well-formed array wins over the salvage, prose and fences included", () => {
  assert.deepEqual(parseProductJson('Here you go:\n[{"name":"A"}]\nHope that helps.'), [
    { name: "A" },
  ]);
  assert.deepEqual(parseProductJson("[]"), []);
});

test("an unparseable reply is [] — never a partial object", () => {
  assert.deepEqual(parseProductJson("I could not find any products."), []);
  assert.deepEqual(parseProductJson(""), []);
  assert.deepEqual(parseProductJson('{"name":"A"}'), [], "an object is not an array");
});
