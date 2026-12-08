import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildSitelinkCandidates,
  samePageKey,
  sameHost,
  sameSite,
  slugDepth,
  MAX_SITELINK_CANDIDATES,
} from "./sitelink-candidates";
import type { CrawlSnapshot } from "../crawl/types";

const BASE = "https://example.com";

function snapshot(partial: Partial<CrawlSnapshot>): CrawlSnapshot {
  return {
    sourceUrl: BASE,
    urlType: "site",
    crawledAt: new Date().toISOString(),
    pages: [],
    extractedProducts: [],
    ...partial,
  };
}

test("the homepage is always a candidate, even with no crawl data", () => {
  const out = buildSitelinkCandidates({ baseUrl: BASE });
  assert.equal(out.length, 1);
  assert.equal(out[0].url, BASE);
});

test("a URL on another domain is never offered", () => {
  const out = buildSitelinkCandidates({
    baseUrl: BASE,
    snapshot: snapshot({
      discoveredUrls: [
        { url: "https://u10m0q-g9.myshopify.com/collections/rings", title: "Rings", pageType: "collection" },
        { url: "https://example.com/collections/rings", title: "Rings", pageType: "collection" },
      ],
    }),
  });
  assert.ok(!out.some((c) => c.url.includes("myshopify")));
  assert.ok(out.some((c) => c.url === "https://example.com/collections/rings"));
});

test("a subdomain of the store counts as the same advertiser", () => {
  assert.equal(sameSite("https://shopifyexpert.example.com/x", BASE), true);
  assert.equal(sameSite("https://example.org/x", BASE), false);
});

test("sitemaps, feeds and files are not destinations", () => {
  const out = buildSitelinkCandidates({
    baseUrl: BASE,
    snapshot: snapshot({
      discoveredUrls: [
        { url: "https://example.com/page-sitemap.xml", title: null, pageType: "navigation" },
        { url: "https://example.com/feed/", title: null, pageType: "navigation" },
        { url: "https://example.com/services", title: "Services", pageType: "navigation" },
      ],
    }),
  });
  assert.deepEqual(
    out.map((c) => c.url),
    [BASE, "https://example.com/services"],
  );
});

test("legal and utility pages are never a marketing destination", () => {
  const out = buildSitelinkCandidates({
    baseUrl: BASE,
    snapshot: snapshot({
      discoveredUrls: [
        { url: "https://example.com/privacy-policy", title: null, pageType: "navigation" },
        { url: "https://example.com/thank-you", title: null, pageType: "navigation" },
        { url: "https://example.com/checkout", title: null, pageType: "navigation" },
        { url: "https://example.com/about", title: "About", pageType: "about" },
      ],
    }),
  });
  assert.deepEqual(
    out.map((c) => c.url),
    [BASE, "https://example.com/about"],
  );
});

test("one page under two URL forms is offered once", () => {
  assert.equal(samePageKey("https://example.com/seo/"), samePageKey("https://EXAMPLE.com/seo"));
  const out = buildSitelinkCandidates({
    baseUrl: BASE,
    snapshot: snapshot({
      discoveredUrls: [
        { url: "https://example.com/seo", title: "SEO", pageType: "navigation" },
        { url: "https://example.com/seo/", title: "SEO", pageType: "navigation" },
      ],
    }),
  });
  assert.equal(out.filter((c) => c.url.includes("/seo")).length, 1);
});

test("shallow section pages outrank long article slugs", () => {
  assert.ok(slugDepth("https://example.com/seo-services") < slugDepth("https://example.com/how-can-i-customize-my-theme-a-guide"));
  const out = buildSitelinkCandidates({
    baseUrl: BASE,
    snapshot: snapshot({
      discoveredUrls: [
        { url: "https://example.com/top-shopify-development-companies-2026", title: null, pageType: "blog" },
        { url: "https://example.com/seo", title: "SEO", pageType: "navigation" },
      ],
    }),
  });
  assert.equal(out[1].url, "https://example.com/seo");
});

test("an unparseable URL sorts last rather than first", () => {
  assert.equal(slugDepth("not a url"), Number.MAX_SAFE_INTEGER);
});

// ── the landing-page funnel restriction ─────────────────────────────────────

test("a campaign with a landing page is offered only that funnel", () => {
  const out = buildSitelinkCandidates({
    baseUrl: BASE,
    landingPage: {
      url: "https://shopifyexpert.example.com/",
      title: "Shopify Plus Developers",
      links: ["https://shopifyexpert.example.com/pricing-and-packages", "https://shopifyexpert.example.com/work"],
    },
    snapshot: snapshot({
      discoveredUrls: [{ url: "https://example.com/seo-services", title: "SEO", pageType: "navigation" }],
    }),
  });
  assert.ok(out.every((c) => c.url.includes("shopifyexpert.example.com")));
  assert.ok(!out.some((c) => c.url.includes("/seo-services")));
});

test("links back to the main store do not leak into a landing-page funnel", () => {
  const out = buildSitelinkCandidates({
    baseUrl: BASE,
    landingPage: {
      url: "https://shopifyexpert.example.com/",
      title: null,
      links: ["https://example.com/web-design"],
    },
  });
  assert.equal(out.length, 1);
  assert.equal(sameHost("https://example.com/web-design", "https://shopifyexpert.example.com/"), false);
});

test("a one-page landing site yields exactly one candidate rather than wandering", () => {
  const out = buildSitelinkCandidates({
    baseUrl: BASE,
    landingPage: { url: "https://example.com/lp", title: "LP", links: [] },
  });
  assert.deepEqual(out, [{ url: "https://example.com/lp", title: "LP" }]);
});

test("a configured landing page still restricts the funnel when the scrape failed", () => {
  const out = buildSitelinkCandidates({
    baseUrl: BASE,
    landingPageUrl: "https://example.com/lp",
    landingPage: null,
    snapshot: snapshot({
      discoveredUrls: [{ url: "https://example.com/blog-post", title: null, pageType: "blog" }],
    }),
  });
  assert.deepEqual(
    out.map((c) => c.url),
    ["https://example.com/lp"],
  );
});

test("the candidate list is capped", () => {
  const out = buildSitelinkCandidates({
    baseUrl: BASE,
    snapshot: snapshot({
      discoveredUrls: Array.from({ length: 100 }, (_, i) => ({
        url: `https://example.com/p${i}`,
        title: null,
        pageType: "navigation" as const,
      })),
    }),
  });
  assert.equal(out.length, MAX_SITELINK_CANDIDATES);
});
