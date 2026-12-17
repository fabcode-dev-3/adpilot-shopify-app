import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { buildAdState, adStateProductsFromScopes, imageSourceLabel } from "./ad-state";
import { launchReviewGate } from "./ad-preview";
import type { AdImageScope } from "./ad-images";

const REPO_ROOT = join(import.meta.dirname, "..", "..");

/** Source with comments stripped — a scanner must never match an explanation. */
function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const PAGE = source(
  "app/app/meta-pipelines/[metaPipelineId]/review/page.tsx", // Phase 8: re-pointed (S3)
);
const SUMMARY = source("components/campaigns/review/AdStateSummary.tsx");
const LAUNCH_ROUTE = source(
  "app/api/meta-pipelines/[metaPipelineId]/launch/route.ts", // Phase 8: re-pointed (S3)
);
const STATE = source("lib/meta-ads/ad-state.ts");

// ─────────────────────────────────────────────────────────────────────────────
// THE REVIEW STEP SHOWS WHAT IS BEING APPROVED, AND IS THE GATE.
//
// Two things were missing and each has its own half of this file:
//
//   1. the screen rendered a verdict and NOTHING ELSE, so a merchant was asked
//      to approve wording they could not see the context of;
//   2. the launch route made NO review check at all — the preview screen
//      refused a stale review and a `POST` walked straight past it.
// ─────────────────────────────────────────────────────────────────────────────

function state(overrides: Partial<Parameters<typeof buildAdState>[0]> = {}) {
  return buildAdState({
    campaignName: "Autumn art",
    objective: "OUTCOME_TRAFFIC",
    budget: "₹1,500",
    hasBudget: true,
    landingPageUrl: "https://shop.example.com/",
    markets: ["India"],
    ageMin: 18,
    ageMax: 65,
    genders: "all",
    advantageAudience: false,
    placements: "Automatic (Advantage+)",
    startTime: null,
    endTime: null,
    adSetConfigured: true,
    format: "single_image",
    primaryText: "Hand-finished canvas art.",
    headline: "Buddha in Meditation",
    description: "Made to order",
    callToAction: "SHOP_NOW",
    products: [],
    ...overrides,
  });
}

function rowsOf(built: ReturnType<typeof buildAdState>): Map<string, { value: string; missing?: boolean }> {
  const map = new Map<string, { value: string; missing?: boolean }>();
  for (const section of built.sections) {
    for (const row of section.rows) map.set(row.label, { value: row.value, missing: row.missing });
  }
  return map;
}

// ── 1. the complete current ad state ────────────────────────────────────────

test("EVERY PART OF THE AD THE BRIEF NAMES IS ON THE SCREEN", () => {
  const rows = rowsOf(state());
  for (const label of [
    "Name",
    "Objective",
    "Daily budget",
    "Sends people to",
    "Markets",
    "Ages",
    "Gender",
    "Placements",
    "Schedule",
    "Format",
    "Primary text",
    "Headline",
    "Description",
    "Button",
  ]) {
    assert.ok(rows.has(label), `the review does not show: ${label}`);
  }
});

test("THE OBJECTIVE AND THE BUTTON ARE READABLE, not the stored constant", () => {
  const rows = rowsOf(state());
  assert.equal(rows.get("Objective")?.value, "Outcome traffic");
  assert.equal(rows.get("Button")?.value, "Shop now");
});

test("EACH SECTION LINKS TO THE STEP THAT OWNS IT", () => {
  const built = state();
  assert.deepEqual(
    built.sections.map((section) => section.editHref),
    // The campaign page is the base itself, so its segment is empty.
    ["", "ad-set", "ad"],
  );
});

// ── 2. absence is absence, never a zero and never a default ─────────────────

test("NO MARKET IS REPORTED AS MISSING — it is a refusal, not a tidy blank", () => {
  const rows = rowsOf(state({ markets: [] }));
  assert.equal(rows.get("Markets")?.missing, true);
  assert.equal(rows.get("Markets")?.value, "Not set");
});

test("NO BUDGET IS MISSING, NOT `0`", () => {
  // "Unset is never zero": a campaign with no budget stored has not been given
  // a budget of nothing, and rendering one would read as a real setting.
  const rows = rowsOf(state({ hasBudget: false, budget: "0" }));
  assert.equal(rows.get("Daily budget")?.missing, true);
  assert.doesNotMatch(rows.get("Daily budget")?.value ?? "", /0/);
});

test("EMPTY COPY IS MISSING, and written copy is not", () => {
  assert.equal(rowsOf(state({ headline: "   " })).get("Headline")?.missing, true);
  assert.equal(rowsOf(state()).get("Headline")?.missing, false);
});

test("AN AD SET NOBODY SAVED SAYS THE DEFAULTS ARE OURS", () => {
  const built = state({ adSetConfigured: false });
  const audience = built.sections.find((section) => section.id === "audience");
  assert.match(
    audience?.rows.find((row) => row.label === "Ages")?.note ?? "",
    /AutoAds AI defaults/,
  );
});

// ── 3. the format decides which fields are even asked for ───────────────────

test("A CAROUSEL IS NOT ASKED FOR AN AD-LEVEL HEADLINE", () => {
  // Each card carries its own, so reporting the ad-level one as missing would
  // name a problem this format does not have.
  const rows = rowsOf(state({ format: "carousel", headline: "", description: "" }));
  assert.equal(rows.has("Headline"), false);
  assert.equal(rows.has("Description"), false);
  assert.match(rows.get("Format")?.value ?? "", /Carousel/);
});

// ── 4. the schedule, in fixed UTC ───────────────────────────────────────────

test("THE FLIGHT DATES RENDER IN FIXED UTC — never a locale", () => {
  const rows = rowsOf(
    state({
      startTime: new Date("2026-10-01T09:30:00.000Z"),
      endTime: new Date("2026-10-31T23:00:00.000Z"),
    }),
  );
  assert.equal(rows.get("Schedule")?.value, "2026-10-01 09:30 UTC → 2026-10-31 23:00 UTC");
  assert.doesNotMatch(STATE, /toLocaleString|toLocaleDateString/);
});

test("NO SCHEDULE SAYS WHAT WILL HAPPEN, rather than showing a blank", () => {
  assert.match(rowsOf(state()).get("Schedule")?.value ?? "", /Starts when you launch it/);
});

// ── 5. the products, and the picture each would actually run ────────────────

function scope(overrides: Partial<AdImageScope> = {}): AdImageScope {
  return {
    productRef: "prod-1",
    productTitle: "Buddha Cosmic Samadhi Art",
    productImages: ["https://cdn.shopify.com/a.jpg"],
    chosenProductImage: "https://cdn.shopify.com/a.jpg",
    images: [],
    ...overrides,
  };
}

test("AN APPROVED IMAGE WINS, and its source is named", () => {
  const products = adStateProductsFromScopes({
    scopes: [
      scope({
        images: [
          {
            id: "img-1",
            source: "generated",
            approved: true,
            createdAt: "2026-09-23T00:00:00.000Z",
            ratios: [
              {
                placement: "feed_square",
                assetId: "asset-1",
                status: "ready",
                contentPath: "/api/workspaces/w/creative-assets/asset-1/content",
                failureCode: null,
              },
            ],
          },
        ],
      }),
    ],
    cards: [],
    headline: "H",
    description: "D",
    linkFor: () => "https://shop.example.com/p",
  });

  assert.equal(products[0].source, "generated");
  assert.equal(products[0].imageUrl, "/api/workspaces/w/creative-assets/asset-1/content");
  // THE AUTHENTICATED ROUTE, never a bucket URL and never a signed one.
  assert.doesNotMatch(products[0].imageUrl ?? "", /amazonaws|s3\./);
});

test("WITH NOTHING APPROVED, THE PRODUCT'S OWN PHOTO IS USED AND LABELLED", () => {
  const products = adStateProductsFromScopes({
    scopes: [scope()],
    cards: [],
    headline: "H",
    description: "D",
    linkFor: () => null,
  });
  assert.equal(products[0].source, "product_photo");
  assert.equal(products[0].imageUrl, "https://cdn.shopify.com/a.jpg");
});

test("A SCOPE WITH NO PICTURE SAYS SO — nothing is faked", () => {
  const products = adStateProductsFromScopes({
    scopes: [scope({ productImages: [], chosenProductImage: null })],
    cards: [],
    headline: "H",
    description: "D",
    linkFor: () => null,
  });
  assert.equal(products[0].source, "none");
  assert.equal(products[0].imageUrl, null);
  assert.equal(imageSourceLabel("none"), "No image");
});

test("THE EXACT STORE TITLE IS SHOWN, and a deleted product is named by position", () => {
  const products = adStateProductsFromScopes({
    scopes: [scope(), scope({ productRef: "gone", productTitle: null })],
    cards: [],
    headline: "H",
    description: "D",
    linkFor: () => null,
  });
  assert.equal(products[0].title, "Buddha Cosmic Samadhi Art");
  assert.equal(products[1].title, "Card 2");
});

test("EACH CARD SHOWS ITS OWN WORDS, falling back to the ad's", () => {
  const products = adStateProductsFromScopes({
    scopes: [scope(), scope({ productRef: "prod-2", productTitle: "Second" })],
    cards: [{ shopifyProductRef: "prod-1", headline: "Card one", description: "Its own" }],
    headline: "Ad headline",
    description: "Ad description",
    linkFor: () => null,
  });
  assert.equal(products[0].headline, "Card one");
  assert.equal(products[1].headline, "Ad headline");
});

// ── 6. THE LAUNCH GATE — the half a screen could not enforce ────────────────

test("AN UNREVIEWED AD CANNOT LAUNCH", () => {
  const gate = launchReviewGate({ reviewFreshness: "unreviewed", reviewStatus: "unknown" });
  assert.equal(gate.ok, false);
  assert.equal(gate.ok === false && gate.code, "review_missing");
});

test("A STALE REVIEW CANNOT LAUNCH — a verdict about vanished text is not a verdict", () => {
  const gate = launchReviewGate({ reviewFreshness: "stale", reviewStatus: "passed" });
  assert.equal(gate.ok, false);
  assert.equal(gate.ok === false && gate.code, "review_stale");
});

test("A BLOCKING VERDICT CANNOT LAUNCH", () => {
  const gate = launchReviewGate({ reviewFreshness: "current", reviewStatus: "needs_revision" });
  assert.equal(gate.ok, false);
  assert.equal(gate.ok === false && gate.code, "review_blocking");
});

test("WARNINGS AND A REVIEWER'S NOTES DO NOT BLOCK", () => {
  // The review's own rule: only the deterministic half produces blocking
  // findings, so an advisory outcome is advice a human may override.
  for (const status of ["passed", "manual_review", "unknown"]) {
    assert.equal(
      launchReviewGate({ reviewFreshness: "current", reviewStatus: status }).ok,
      true,
      `${status} should not block a launch`,
    );
  }
});

test("NO REFUSAL CLAIMS META SAID ANYTHING", () => {
  for (const input of [
    { reviewFreshness: "unreviewed", reviewStatus: "unknown" },
    { reviewFreshness: "stale", reviewStatus: "passed" },
    { reviewFreshness: "current", reviewStatus: "needs_revision" },
  ]) {
    const gate = launchReviewGate(input);
    const reason = gate.ok === false ? gate.reason : "";
    assert.doesNotMatch(reason, /Meta (rejected|refused|approved|declined)/i);
    // And each one says plainly that nothing was created.
    assert.match(reason, /Nothing has been created on Meta/);
  }
});

// ── 7. the wiring ───────────────────────────────────────────────────────────

/**
 * One handler's body.
 *
 * ORDERING IS ASSERTED WITHIN A HANDLER, never across the file: an `indexOf`
 * over the whole module finds the IMPORT first, which made the first version of
 * these two tests compare a call against an import line. That is the same trap
 * this project has recorded repeatedly — a scanner matching something other
 * than the code it means — and the fix is to match the CALL inside the function
 * that makes it.
 */
function handler(name: "GET" | "POST"): string {
  const start = LAUNCH_ROUTE.indexOf(`export async function ${name}(`);
  assert.ok(start > 0, `no ${name} handler found`);
  const next = LAUNCH_ROUTE.indexOf("export async function ", start + 1);
  return LAUNCH_ROUTE.slice(start, next === -1 ? undefined : next);
}

test("THE LAUNCH ROUTE ENFORCES THE GATE — on the POST, before the enqueue", () => {
  const post = handler("POST");
  // The review gate lives in the ONE authoritative readiness the route calls;
  // what matters here is that it runs, and runs first.
  assert.match(source("lib/meta-ads/launch-readiness.ts"), /launchReviewGate\(\{/);
  const gate = post.indexOf("checkMetaLaunchReadiness(");
  const enqueue = post.indexOf('enqueueWorkspaceJob("meta_campaign.launch"');
  assert.ok(gate > 0, "the POST does not check the review at all");
  assert.ok(enqueue > gate, "the review must be checked before the job is queued");
  // A refused launch must leave the pipeline exactly as it was.
  assert.ok(
    post.indexOf("advanceMetaPipelineStage(") > gate,
    "a refused launch must not advance the stage",
  );
});

test("THE PRE-LAUNCH CHECK REFUSES BEFORE IT SPENDS A METERED GRAPH CALL", () => {
  const get = handler("GET");
  const gate = get.indexOf("checkMetaLaunchReadiness(");
  const check = get.indexOf("checkMetaLaunch({");
  assert.ok(gate > 0, "the GET does not check the review at all");
  assert.ok(check > gate, "an unreviewed ad must not cost a validate-only read");
});

test("THE LAUNCH TRANSPORT IS UNTOUCHED — the gate refuses, it does not rewrite", () => {
  // The job, its key and the payload are exactly as they were: this step adds a
  // refusal in front of the launch, never a change to what a launch sends.
  assert.match(LAUNCH_ROUTE, /enqueueWorkspaceJob\("meta_campaign\.launch"/);
  assert.match(LAUNCH_ROUTE, /jobKey: metaPipelineId/);
});

test("THE REVIEW PAGE RENDERS THE STATE, and still uses the EXISTING policy panel", () => {
  assert.match(PAGE, /<AdStateSummary/);
  assert.match(PAGE, /<AdPolicyPanel/);
  // ONE ENGINE. The page must not grow a second checker beside the route's.
  assert.doesNotMatch(PAGE, /reviewMetaCreative|checkGrounding|callAnthropic/);
});

test("THE SUMMARY IS UNDER THE VERDICT", () => {
  // Summary and findings first — they are what the merchant came for; the state
  // is what they check them against.
  assert.ok(
    PAGE.indexOf("<AdPolicyPanel") < PAGE.indexOf("<AdStateSummary"),
    "the verdict must come before the state it describes",
  );
});

test("THE PICTURES GO THROUGH THE AUTHENTICATED CONTENT ROUTE", () => {
  assert.match(PAGE, /creative-assets\/\$\{?assetId\}?\/content/);
  assert.doesNotMatch(PAGE, /s3\.|amazonaws|getSignedUrl/);
});

test("EVERY PRODUCT IS READ WORKSPACE-SCOPED", () => {
  assert.match(PAGE, /findShopifyProductForWorkspace\(workspaceId, ref\)/);
});

test("THE STATE MODULE AND THE SCREEN BOTH DECIDE NOTHING", () => {
  // Pure: no clock, no database, no transport. A second module computing
  // readiness is how the screen and the launch come to disagree.
  for (const forbidden of [/\bfetch\(/, /process\.env/, /new Date\(\)/, /db\/repo/]) {
    assert.doesNotMatch(STATE, forbidden, `ad-state.ts must not contain ${forbidden}`);
  }
  // The screen renders the server's answer and never re-derives a gate.
  assert.doesNotMatch(SUMMARY, /previewGate|launchReviewGate|launchRequirements/);
  assert.doesNotMatch(SUMMARY, /"use client"/);
});
