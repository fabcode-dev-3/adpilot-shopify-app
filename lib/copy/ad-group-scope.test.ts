import { test } from "node:test";
import assert from "node:assert/strict";

import { buildCopyContext } from "./context";
import type { CopyContext, CopyContextInput } from "./context";
import {
  scopeContextToAdGroup,
  renderSiblingBlock,
  MAX_SIBLING_GROUPS,
  MAX_SIBLING_LINES_PER_GROUP,
} from "./ad-group-scope";

// ─────────────────────────────────────────────────────────────────────────────
// NARROWING A CAMPAIGN'S CONTEXT TO ONE AD GROUP. **PURE — no I/O, no model.**
//
// Two halves, and the second matters as much as the first: what the scope
// CHANGES, and what it must leave exactly as it found it. A scope that quietly
// narrowed the evidence would produce a writer that can see a fact and a
// checker that cannot, which is the failure the reference recorded.
// ─────────────────────────────────────────────────────────────────────────────

function input(partial: Partial<CopyContextInput> = {}): CopyContextInput {
  return {
    businessKind: "services",
    campaignType: "rsa",
    objective: "leads",
    storeLabel: "example.com",
    keywords: [
      { text: "shopify developer", funnelStage: "BOFU" },
      { text: "shopify theme help", funnelStage: "MOFU" },
      { text: "magento migration", funnelStage: "TOFU" },
    ],
    adGroups: [{ name: "Shopify Development" }, { name: "Migrations" }],
    landingPage: {
      url: "https://example.com/",
      title: "Home",
      text: "We build Shopify stores and migrate shops from Magento.",
    },
    ...partial,
  };
}

function base(partial: Partial<CopyContextInput> = {}): CopyContext {
  return buildCopyContext(input(partial));
}

// ── what it narrows ─────────────────────────────────────────────────────────

test("the group's OWN keywords replace the campaign's, in phrases, count and the block", () => {
  const scoped = scopeContextToAdGroup(base(), {
    groupName: "Migrations",
    keywords: [{ text: "magento migration" }, { text: "magento to shopify" }],
  });

  assert.deepEqual(scoped.keywordPhrases, ["magento migration", "magento to shopify"]);
  assert.equal(scoped.keywordCount, 2);
  assert.ok(scoped.blocks.keywords.includes("magento to shopify"));
  // A keyword belonging to a DIFFERENT group is not shown to this group's writer.
  assert.ok(!scoped.blocks.keywords.includes("shopify theme help"));
});

test("the group is named up front, before the campaign's own business block", () => {
  const context = base();
  const scoped = scopeContextToAdGroup(context, {
    groupName: "Migrations",
    keywords: [{ text: "magento migration" }],
  });

  assert.ok(scoped.blocks.business.startsWith("YOU ARE WRITING ONE AD GROUP'S AD"));
  assert.ok(scoped.blocks.business.includes('"Migrations"'));
  // The campaign's own identity block is kept, not replaced.
  assert.ok(scoped.blocks.business.includes(context.blocks.business));
});

test("a group with its OWN landing page has the campaign's page REPLACED, not added", () => {
  const context = base();
  const scoped = scopeContextToAdGroup(context, {
    groupName: "Migrations",
    keywords: [{ text: "magento migration" }],
    landingPage: {
      url: "https://example.com/migrations",
      title: "Magento migrations",
      text: "We move Magento shops to Shopify without losing rankings.",
    },
  });

  assert.equal(scoped.landingPage?.url, "https://example.com/migrations");
  assert.ok(scoped.blocks.landingPage.includes("THIS AD GROUP'S LANDING PAGE"));
  assert.ok(scoped.blocks.landingPage.includes("https://example.com/migrations"));
  // One destination in the prompt, never two.
  assert.ok(!scoped.blocks.landingPage.includes("https://example.com/\n"));
});

test("a group with NO page of its own keeps the campaign's landing page untouched", () => {
  const context = base();
  const scoped = scopeContextToAdGroup(context, {
    groupName: "Migrations",
    keywords: [{ text: "magento migration" }],
  });

  assert.equal(scoped.blocks.landingPage, context.blocks.landingPage);
  assert.deepEqual(scoped.landingPage, context.landingPage);
});

// ── what it must NOT touch ──────────────────────────────────────────────────

test("THE EVIDENCE IS NOT NARROWED — facts, vocabulary and excluded terms pass through", () => {
  // The trap: narrow the evidence with the keywords and the writer can be shown
  // a page it is then blocked from making claims about. Facts are built from the
  // whole crawl and stay that way.
  const context = base();
  const scoped = scopeContextToAdGroup(context, {
    groupName: "Migrations",
    keywords: [{ text: "magento migration" }],
    landingPage: { url: "https://example.com/migrations", title: null, text: "Migration work." },
  });

  assert.equal(scoped.facts, context.facts);
  assert.equal(scoped.vocabulary, context.vocabulary);
  assert.deepEqual(scoped.excludedTerms, context.excludedTerms);
  assert.equal(scoped.blocks.facts, context.blocks.facts);
  assert.equal(scoped.blocks.excludedTerms, context.blocks.excludedTerms);
  assert.equal(scoped.businessKind, context.businessKind);
  assert.equal(scoped.objective, context.objective);
  assert.equal(scoped.storeLabel, context.storeLabel);
});

test("the base context is not mutated, so one build can be scoped per group in a loop", () => {
  const context = base();
  const beforePhrases = [...context.keywordPhrases];
  const beforeBusiness = context.blocks.business;

  scopeContextToAdGroup(context, { groupName: "A", keywords: [{ text: "only a" }] });
  scopeContextToAdGroup(context, { groupName: "B", keywords: [{ text: "only b" }] });

  assert.deepEqual(context.keywordPhrases, beforePhrases);
  assert.equal(context.blocks.business, beforeBusiness);
});

// ── siblings ────────────────────────────────────────────────────────────────

test("sibling lines are shown, with an instruction not to reuse them", () => {
  const scoped = scopeContextToAdGroup(base(), {
    groupName: "Migrations",
    keywords: [{ text: "magento migration" }],
    siblings: [
      {
        name: "Shopify Development",
        headlines: ["Custom Shopify Builds"],
        descriptions: ["We build fast Shopify stores."],
      },
    ],
  });

  assert.ok(scoped.blocks.business.includes("Custom Shopify Builds"));
  assert.ok(scoped.blocks.business.includes("We build fast Shopify stores."));
  assert.ok(scoped.blocks.business.includes("Do NOT reuse any of those lines"));
});

test("NO siblings means no sibling block at all — a one-group campaign reads as before", () => {
  assert.equal(renderSiblingBlock([]), "");
  // A sibling that exists but has no copy yet is not a sibling worth naming.
  assert.equal(
    renderSiblingBlock([{ name: "Empty", headlines: [], descriptions: [] }]),
    "",
  );

  const context = base();
  const scoped = scopeContextToAdGroup(context, {
    groupName: "Only",
    keywords: [{ text: "one thing" }],
    siblings: [],
  });
  assert.ok(!scoped.blocks.business.includes("WHAT THE OTHER AD GROUPS"));
});

test("the sibling block is BOUNDED, so a twenty-group campaign cannot flood the prompt", () => {
  const siblings = Array.from({ length: 20 }, (_, group) => ({
    name: `Group ${group}`,
    headlines: Array.from({ length: 15 }, (_, line) => `G${group} headline ${line}`),
    descriptions: Array.from({ length: 4 }, (_, line) => `G${group} description ${line}`),
  }));

  const block = renderSiblingBlock(siblings);
  const shownGroups = (block.match(/ already says:/g) ?? []).length;
  const shownLines = (block.match(/^ {4}- /gm) ?? []).length;

  assert.equal(shownGroups, MAX_SIBLING_GROUPS);
  assert.equal(shownLines, MAX_SIBLING_GROUPS * MAX_SIBLING_LINES_PER_GROUP);
  // Bounded means bounded: the last group's lines are absent entirely.
  assert.ok(!block.includes("G19 headline 0"));
});
