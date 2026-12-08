import { test } from "node:test";
import assert from "node:assert/strict";

import { findLandingPageInCrawl } from "./load-context";
import type { CrawledPageSnapshot } from "../crawl/types";

const PAGES: CrawledPageSnapshot[] = [
  {
    url: "https://example.com/services/",
    title: "Shopify Plus Developers",
    description: null,
    markdown: "We have completed 250+ builds for Shopify Plus merchants.",
    links: ["https://example.com/services/pricing"],
  },
  { url: "https://example.com/about", title: "About", description: null, markdown: "About us." },
];

test("the landing page is matched on page identity, not on the raw string", () => {
  const found = findLandingPageInCrawl("https://example.com/services", PAGES);
  assert.equal(found?.url, "https://example.com/services/");
  assert.ok(found?.text.includes("250+ builds"));
});

test("its own links come through as sitelink candidates", () => {
  assert.deepEqual(findLandingPageInCrawl("https://example.com/services", PAGES)?.links, [
    "https://example.com/services/pricing",
  ]);
});

test("the title joins the evidence, so a figure in a title is supportable", () => {
  assert.ok(findLandingPageInCrawl("https://example.com/services", PAGES)?.text.startsWith("Shopify Plus Developers"));
});

test("a landing page the crawl never read is ABSENT, never substituted", () => {
  assert.equal(findLandingPageInCrawl("https://example.com/never-crawled", PAGES), null);
});

test("no configured landing page is not a lookup at all", () => {
  assert.equal(findLandingPageInCrawl(null, PAGES), null);
  assert.equal(findLandingPageInCrawl("  ", PAGES), null);
});

test("a crawled page with neither text nor title is not evidence", () => {
  assert.equal(
    findLandingPageInCrawl("https://example.com/empty", [
      { url: "https://example.com/empty", title: null, description: null, markdown: "" },
    ]),
    null,
  );
});

test("page evidence is capped so one long page cannot fill the prompt", () => {
  const found = findLandingPageInCrawl("https://example.com/long", [
    { url: "https://example.com/long", title: "T", description: null, markdown: "x".repeat(10_000) },
  ]);
  assert.ok((found?.text.length ?? 0) <= 4_000);
});
