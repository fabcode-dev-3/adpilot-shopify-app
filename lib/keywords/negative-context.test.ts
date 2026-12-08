import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  buildNegativeContext,
  negativeEvidence,
  protectedTerms,
  type NegativeContextInput,
} from "./negative-context";
import { buildCampaignVocabulary, filterSelfBlocking } from "./negatives";
import { buildNegativesPrompt } from "./classifier-prompt";
import { parseNegatives } from "./analysis";

// ─────────────────────────────────────────────────────────────────────────────
// CAMPAIGN-SPECIFIC NEGATIVES: WHAT THE MODEL IS TOLD, AND WHAT IT CANNOT DO.
//
// The three failures these tests exist for, in order of expense:
//
//  1. A negative generated from ANOTHER campaign's evidence. Silent, and it
//     blocks traffic the merchant paid to reach.
//  2. An EXCLUDED keyword turned into a negative because it was excluded. The
//     classifier excludes for cost and competition as often as for intent, and
//     blocking those is blocking traffic the merchant may want at a lower bid.
//  3. GENERIC negatives produced to fill a list. The reference's own incident:
//     a hard-coded `free, diy, tutorial, course, template, download` that
//     deleted good traffic for a store selling exactly those things.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function source(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

/** A campaign with real evidence: a Shopify agency selling development work. */
function agency(partial: Partial<NegativeContextInput> = {}): NegativeContextInput {
  return {
    campaignType: "rsa",
    objective: "leads",
    niche: "shopify development services",
    businessSummary: "A Shopify development agency building custom themes and apps.",
    landingPageUrl: "https://shopifyexpert.example.com/",
    productNames: ["Custom Shopify theme build", "Headless storefront migration"],
    keywords: [
      { text: "shopify developer", enabled: true, verdict: "include", adGroupName: "Development" },
      { text: "shopify agency", enabled: true, verdict: "include", adGroupName: "Development" },
      { text: "shopify theme customization", enabled: true, verdict: "include", adGroupName: "Themes" },
      {
        text: "shopify developer jobs",
        enabled: false,
        verdict: "exclude",
        excludeReason: "Job seekers looking for employment, not clients hiring an agency.",
      },
      {
        text: "shopify tutorial free",
        enabled: false,
        verdict: "exclude",
        excludeReason: "People wanting to learn Shopify themselves rather than hire anyone.",
      },
      {
        text: "enterprise shopify plus agency",
        enabled: false,
        verdict: "review",
        excludeReason: "Bid is above the target cost per lead at this budget.",
      },
    ],
    adGroups: [{ name: "Development" }, { name: "Themes" }],
    existingNegatives: [{ text: "free", matchType: "broad" }],
    headlines: ["Custom Shopify Development", "Hire A Shopify Expert"],
    ...partial,
  };
}

// ── 1. the context is one campaign's, and only one campaign's ───────────────

test("THE CONTEXT CARRIES ONLY WHAT WAS PASSED IN — there is no second source", () => {
  const context = buildNegativeContext(agency());

  assert.deepEqual(context.activeKeywords, [
    "shopify developer",
    "shopify agency",
    "shopify theme customization",
  ]);
  assert.deepEqual(
    context.adGroups.map((group) => group.name).sort(),
    ["Development", "Themes"],
  );
  assert.deepEqual(context.existingNegatives, [{ text: "free", matchType: "broad" }]);
});

test("the context builder reaches NOTHING — no database, no fetch, no clock", () => {
  // The structural half of "only this campaign's data": a pure function handed
  // one pipeline's rows cannot reach another's, whatever anyone later adds.
  const contextModule = source("lib/keywords/negative-context.ts");
  assert.doesNotMatch(contextModule, /from "\.\.\/db|repo\/|fetch\(|process\.env|new Date\(/);
});

test("ad-group membership comes from the rows' OWN group, not from a guess", () => {
  const context = buildNegativeContext(agency());
  const development = context.adGroups.find((group) => group.name === "Development");
  assert.deepEqual(development?.keywords, ["shopify developer", "shopify agency"]);
  // A group with no enabled members is still listed, and is honestly empty.
  const empty = buildNegativeContext(
    agency({ adGroups: [{ name: "Development" }, { name: "Unused" }] }),
  ).adGroups.find((group) => group.name === "Unused");
  assert.deepEqual(empty?.keywords, []);
});

test("seed rows are excluded from every list — they are research, not the campaign", () => {
  const context = buildNegativeContext(
    agency({
      keywords: [
        { text: "shopify developer", enabled: true, verdict: "include" },
        { text: "ecommerce", enabled: true, isSeed: true, verdict: "include" },
      ],
    }),
  );
  assert.deepEqual(context.activeKeywords, ["shopify developer"]);
});

// ── 2. excluded keywords are evidence, never promotions ─────────────────────

test("AN EXCLUDED KEYWORD IS NEVER ITSELF A RECOMMENDATION", () => {
  // It travels as `{keyword, reason}` under a heading that says it is evidence,
  // and it is never placed in a suggestion list.
  const context = buildNegativeContext(agency());
  assert.deepEqual(
    context.excluded.map((row) => row.keyword).sort(),
    ["shopify developer jobs", "shopify tutorial free"],
  );

  const prompt = buildNegativesPrompt({
    settings: { objective: "leads" },
    activeKeywords: context.activeKeywords,
    excluded: context.excluded,
    adGroups: context.adGroups.map((group) => group.name),
    max: 20,
  });
  assert.match(prompt, /A keyword being excluded is NOT a reason to make it a negative/);
  assert.match(prompt, /reason from the\s+REASON, not the keyword/);
});

test("an exclusion with NO recorded reason is not passed as evidence at all", () => {
  // A row nobody can reason from invites the model to invent a reason for it.
  const context = buildNegativeContext(
    agency({
      keywords: [
        { text: "shopify developer", enabled: true, verdict: "include" },
        { text: "mystery term", enabled: false, verdict: "exclude", excludeReason: null },
      ],
    }),
  );
  assert.equal(context.excluded.length, 0);
});

test("keywords held back for COST are surfaced as reserved, not as evidence of wrong intent", () => {
  const context = buildNegativeContext(agency());
  assert.ok(context.reservedKeywords.includes("enterprise shopify plus agency"));
  assert.ok(
    !context.excluded.some((row) => row.keyword === "enterprise shopify plus agency"),
  );
});

// ── 3. valid keywords are protected, by refusal ─────────────────────────────

test("A HIGH-INTENT KEYWORD CANNOT BECOME A NEGATIVE, whatever the model says", () => {
  // The firewall, on a reply that suggests the campaign's own keyword. This is
  // a refusal rather than a warning because the damage is silent: a negative
  // outranks a keyword in Google's matching, so the keyword stays enabled and
  // simply never serves.
  const context = buildNegativeContext(agency());
  const vocabulary = buildCampaignVocabulary({
    keywords: context.activeKeywords,
    productTitles: context.productNames,
    category: context.niche,
  });

  const filtered = filterSelfBlocking(
    [
      { text: "shopify developer", matchType: "phrase", reason: "model suggested this" },
      { text: "shopify developer jobs", matchType: "phrase", reason: "job seekers" },
    ],
    vocabulary,
    [],
  );

  assert.deepEqual(filtered.keep.map((row) => row.text), ["shopify developer jobs"]);
  assert.equal(filtered.rejected[0].rejection, "matches_own_keyword");
  assert.ok(filtered.rejected[0].examples.includes("shopify developer"));
});

test("the store's own category is protected too", () => {
  const context = buildNegativeContext(agency());
  const vocabulary = buildCampaignVocabulary({
    keywords: context.activeKeywords,
    productTitles: context.productNames,
    category: context.niche,
  });
  const filtered = filterSelfBlocking(
    [{ text: "shopify development services", matchType: "phrase", reason: "x" }],
    vocabulary,
    [],
  );
  assert.equal(filtered.keep.length, 0);
  assert.equal(filtered.rejected[0].rejection, "matches_category");
});

test("`protectedTerms` covers the active keywords and the niche, and NOT the reserved ones", () => {
  // Reserved keywords are a WARNING on the way in, not a refusal — making them
  // a refusal would stop a merchant excluding an intent they already rejected.
  const terms = protectedTerms(buildNegativeContext(agency()));
  assert.ok(terms.includes("shopify developer"));
  assert.ok(terms.includes("shopify development services"));
  assert.ok(!terms.includes("enterprise shopify plus agency"));
});

// ── 4. duplicates are not recommended again ─────────────────────────────────

test("AN EXISTING NEGATIVE IS NOT SUGGESTED AGAIN", () => {
  const context = buildNegativeContext(agency());
  // Told to the model…
  const prompt = buildNegativesPrompt({
    settings: { objective: "leads" },
    activeKeywords: context.activeKeywords,
    excluded: context.excluded,
    adGroups: [],
    max: 20,
    existingNegatives: context.existingNegatives,
  });
  assert.match(prompt, /ALREADY BLOCKED ON THIS CAMPAIGN/);
  assert.match(prompt, /- free \(broad\)/);

  // …and refused in code if it comes back anyway.
  const filtered = filterSelfBlocking(
    [{ text: "free", matchType: "broad", reason: "x" }],
    buildCampaignVocabulary({ keywords: [], productTitles: [], category: null }),
    [{ text: "free", matchType: "broad" }],
  );
  assert.equal(filtered.keep.length, 0);
  assert.equal(filtered.rejected[0].rejection, "duplicate");
});

// ── 5. insufficient evidence returns nothing ────────────────────────────────

test("A CAMPAIGN WITH NOTHING TO REASON FROM GETS ZERO RECOMMENDATIONS", () => {
  const verdict = negativeEvidence(
    buildNegativeContext({
      campaignType: "rsa",
      objective: "leads",
      keywords: [],
      adGroups: [],
      existingNegatives: [],
    }),
  );

  assert.equal(verdict.sufficient, false);
  assert.deepEqual(verdict.missing.sort(), [
    "no_active_keywords",
    "no_business_context",
    "no_intent_evidence",
  ]);
  // The sentence says WHY and says that nothing was invented to fill the gap.
  assert.match(verdict.message ?? "", /generic terms/);
});

test("each missing piece is reported on its own", () => {
  // No business context: keywords and ad groups, nothing about the store.
  const noBusiness = negativeEvidence(
    buildNegativeContext({
      campaignType: "rsa",
      objective: "leads",
      keywords: [{ text: "a keyword", enabled: true, verdict: "include" }],
      adGroups: [{ name: "One" }, { name: "Two" }],
      existingNegatives: [],
    }),
  );
  assert.deepEqual(noBusiness.missing, ["no_business_context"]);

  // No intent evidence: a store and keywords, but no exclusion reasons and one
  // ad group — nothing that says what this campaign attracts and does not want.
  const noIntent = negativeEvidence(
    buildNegativeContext({
      campaignType: "rsa",
      objective: "leads",
      niche: "wall art",
      keywords: [{ text: "canvas print", enabled: true, verdict: "include" }],
      adGroups: [{ name: "One" }],
      existingNegatives: [],
    }),
  );
  assert.deepEqual(noIntent.missing, ["no_intent_evidence"]);
});

test("a campaign with real evidence passes the gate", () => {
  const verdict = negativeEvidence(buildNegativeContext(agency()));
  assert.equal(verdict.sufficient, true);
  assert.equal(verdict.message, null);
});

test("THE GATE RUNS BEFORE THE MODEL CALL, so an empty campaign spends nothing", () => {
  const route = source(
    "app/api/pipelines/[pipelineId]/negatives/generate/route.ts",
  );
  const gate = route.indexOf("negativeEvidence(context)");
  const call = route.indexOf("suggestNegatives(");
  assert.ok(gate > 0 && call > gate, "the evidence gate must precede the model call");
  assert.match(route, /generated: false/);
});

// ── 6. the prompt refuses to pad ────────────────────────────────────────────

test("the prompt tells the model an EMPTY list is a correct answer", () => {
  const prompt = buildNegativesPrompt({
    settings: { objective: "leads" },
    activeKeywords: ["a"],
    excluded: [],
    adGroups: [],
    max: 20,
    niche: undefined,
  } as Parameters<typeof buildNegativesPrompt>[0]);
  assert.match(prompt, /RETURN FEWER, OR NONE/);
  assert.match(prompt, /Do not pad the list to reach the maximum/);
});

test("the older analysis caller's prompt is UNCHANGED — every new block is optional", () => {
  // Adding context for one caller must not silently change what another asks
  // for. With none of the optional fields passed, only the rules block is added.
  const prompt = buildNegativesPrompt({
    settings: { objective: "leads" },
    activeKeywords: ["shopify developer"],
    excluded: [],
    adGroups: ["Development"],
    max: 20,
  });
  assert.doesNotMatch(prompt, /CAMPAIGN TYPE:/);
  assert.doesNotMatch(prompt, /WHAT THIS BUSINESS DOES/);
  assert.doesNotMatch(prompt, /ALREADY BLOCKED ON THIS CAMPAIGN/);
  assert.doesNotMatch(prompt, /AD GROUPS AND WHAT EACH ONE IS BIDDING ON/);
});

// ── 7. the reply carries its own evidence ───────────────────────────────────

test("a recommendation carries the term it was reasoned from and a confidence", () => {
  const parsed = parseNegatives(
    {
      negatives: [
        {
          keyword: "shopify jobs",
          match_type: "phrase",
          level: "campaign",
          reason: "Job seekers, not clients hiring an agency.",
          related_keyword: "shopify developer jobs",
          confidence: "high",
        },
      ],
    },
    ["Development"],
  );

  assert.equal(parsed.negatives[0].relatedKeyword, "shopify developer jobs");
  assert.equal(parsed.negatives[0].confidence, "high");
});

test("a missing confidence defaults to medium rather than dropping the row", () => {
  const parsed = parseNegatives(
    {
      negatives: [
        { keyword: "free course", match_type: "phrase", level: "campaign", reason: "Learners." },
      ],
    },
    [],
  );
  assert.equal(parsed.negatives[0].confidence, "medium");
  assert.equal(parsed.negatives[0].relatedKeyword, null);
});

test("a suggestion with NO reason is still dropped — it cannot be approved on any basis", () => {
  const parsed = parseNegatives(
    { negatives: [{ keyword: "x", match_type: "phrase", level: "campaign" }] },
    [],
  );
  assert.equal(parsed.negatives.length, 0);
  assert.equal(parsed.unreadable, 1);
});

// ── 8. nothing in this flow touches Google ──────────────────────────────────

test("NO PART OF THIS FEATURE MUTATES GOOGLE ADS", () => {
  // The generate route proposes, the negatives route stores, the panel calls
  // only those two. A criterion reaches Google when the LAUNCH sends it, which
  // is a separate, explicit action the merchant takes later.
  for (const rel of [
    "app/api/pipelines/[pipelineId]/negatives/generate/route.ts",
    "app/api/pipelines/[pipelineId]/negatives/route.ts",
    "components/campaigns/NegativeKeywordsPanel.tsx",
    "lib/keywords/negative-context.ts",
  ]) {
    assert.doesNotMatch(
      source(rel),
      /mutateGoogleAds|launchCampaign|relaunchCampaign|googleAds:mutate/,
      `${rel} must not reach Google Ads`,
    );
  }
});

test("the generate route WRITES NOTHING — approval is a separate request", () => {
  const route = source(
    "app/api/pipelines/[pipelineId]/negatives/generate/route.ts",
  );
  assert.doesNotMatch(route, /addNegatives|updateNegative|removeNegative/);
});

test("the panel reaches only this pipeline's own negative routes", () => {
  const panel = source("components/campaigns/NegativeKeywordsPanel.tsx");
  const urls = [...panel.matchAll(/fetch\(([^)]*)\)/g)].map((match) => match[1]);
  assert.ok(urls.length > 0);
  for (const url of urls) {
    assert.match(url, /base/, `every request goes through the pipeline-scoped base: ${url}`);
  }
  // Phase 7: no workspace segment (S3); the workspace comes from the session token.
  assert.match(panel, /\/api\/pipelines\/\$\{pipelineId\}\/negatives/);
});
